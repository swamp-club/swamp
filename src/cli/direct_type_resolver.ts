// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { refuseRunOnlyArgs } from "../domain/models/definition_approval.ts";
import type { DefinitionId } from "../domain/definitions/definition.ts";
import { resolveModelType } from "../domain/extensions/extension_auto_resolver.ts";
import { findDefinitionByIdOrNameRecovering } from "../domain/models/model_lookup.ts";
import type { ModelDefinition } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { DirectTypeResolver } from "../domain/workflows/execution_service.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import {
  broughtBackText,
  refusedBeforeText,
  resolveOrCreateDefinition,
} from "../libswamp/models/direct_execution.ts";
import { errorPaths, markErrorPaths } from "../domain/errors.ts";
import { orphanedOwnersFinder } from "../libswamp/models/orphaned_owners.ts";
import { unreadableDefinitionsLookup } from "../libswamp/unreadable_definitions.ts";
import { getAutoResolver } from "./auto_resolver_context.ts";

/**
 * @ is the CLI syntax marker, but repo-local extensions register types
 * without it
 */
export async function resolveDirectExecutionType(
  typeArg: string,
): Promise<{ modelDef: ModelDefinition } | undefined> {
  const modelDef = await resolveModelType(
    ModelType.create(typeArg),
    getAutoResolver(),
  );
  if (modelDef) return { modelDef };
  if (!typeArg.startsWith("@")) return undefined;
  const stripped = await resolveModelType(
    ModelType.create(typeArg.slice(1)),
    getAutoResolver(),
  );
  return stripped ? { modelDef: stripped } : undefined;
}

// workflow run and workflow resume share this so a resumed step creates its
// definition from the same arguments, globalArgs included, as a fresh run
export function createDirectTypeResolver(
  repoDir: string,
  repoContext:
    & Pick<
      RepositoryContext,
      | "definitionRepo"
      | "autoDefinitionsDir"
      | "markDirty"
      | "recoverAutoDefinition"
    >
    & Partial<
      Pick<
        RepositoryContext,
        "dataQueryService" | "commitLog" | "refusedCreates"
      >
    >,
): DirectTypeResolver {
  return async (
    typeArg,
    defName,
    methodName,
    inputs,
    globalArgs,
    authoredExpressions,
    sensitiveValues,
    provenance,
    creation,
  ) => {
    const resolved = await resolveDirectExecutionType(typeArg);
    if (!resolved) {
      throw new Error(
        `Unknown behavior type: ${ModelType.create(typeArg).normalized}`,
      );
    }
    const { modelDef } = resolved;
    const resolvedType = modelDef.type;
    // a definition this checkout lacks may be on the datastore; asked once,
    // the re-check under the create lock reads only the local copy
    let recover = repoContext.recoverAutoDefinition;
    let unchecked = false;
    const lookupDefinition = (name: string) => {
      const once = recover;
      recover = undefined;
      return findDefinitionByIdOrNameRecovering(
        repoContext.definitionRepo,
        name,
        once,
        resolvedType,
        () => {
          unchecked = true;
        },
        // reads the definition index a workflow run attaches; without one,
        // the walk
        (n) => repoContext.definitionRepo.findByNameGlobalFromIndex(n),
      );
    };
    const autoDefRepo = new YamlDefinitionRepository(
      repoDir,
      undefined,
      repoContext.autoDefinitionsDir,
      false,
      repoContext.markDirty,
    );
    autoDefRepo.observeSaves((path) =>
      repoContext.definitionRepo.noteSaved(path)
    );
    const result = await resolveOrCreateDefinition(
      {
        lookupDefinition,
        getModelDef: (type) => resolveModelType(type, getAutoResolver()),
        saveDefinition: (type, def, creates) =>
          creates
            ? autoDefRepo.saveCreated(type, def)
            : autoDefRepo.save(type, def),
        getDefinitionPath: (type, id, authored) =>
          (authored ? repoContext.definitionRepo : autoDefRepo).getPath(
            type,
            id as DefinitionId,
          ),
        authorizeRunOnlyArgs: refuseRunOnlyArgs,
        isAutoDefinition: (definition, type) =>
          repoContext.definitionRepo.isAutoDefinition(definition, type),
        orphansReconnectable: repoContext.commitLog === undefined,
        datastoreUnchecked: () => unchecked,
        unreadableDefinitions: unreadableDefinitionsLookup(
          repoContext.definitionRepo,
          repoDir,
        ),
        refusedCreates: repoContext.refusedCreates,
        runRefusal: (id) => repoContext.definitionRepo.runRefusal(id),
        findOrphanedOwners: orphanedOwnersFinder(
          repoContext.definitionRepo,
          repoContext.dataQueryService,
        ),
      },
      typeArg,
      defName,
      methodName,
      inputs,
      resolvedType,
      modelDef,
      globalArgs,
      repoContext.autoDefinitionsDir,
      authoredExpressions,
      sensitiveValues,
      provenance,
      creation,
    );
    if (!result.ok) {
      throw markErrorPaths(
        new Error(result.error.message),
        errorPaths(result.error.cause),
      );
    }
    return {
      definition: result.definition,
      modelType: result.modelType,
      created: result.created,
      unheldTags: result.unheldTags,
      runOnlyArguments: result.runOnlyArguments,
      notice: result.broughtBack
        ? broughtBackText(result.definition.name, result.broughtBack)
        : result.refusedBefore
        ? refusedBeforeText(result.definition.name, result.definition.id)
        : undefined,
      routedMethodInputs: result.routedInputs.methodArguments,
      authoredExpressions: result.authoredExpressions,
    };
  };
}
