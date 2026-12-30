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

import { refuseRunOnlyArgs } from "../../domain/models/definition_approval.ts";
import { createDefinitionId } from "../../domain/definitions/definition.ts";
import { join } from "@std/path";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import type { ModelMethodRunDeps } from "../models/run.ts";
import {
  findDefinitionByIdOrName,
  findTypedDefinitionById,
} from "../../domain/models/model_lookup.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { resolveModelType } from "../../domain/extensions/extension_auto_resolver.ts";
import { getAutoResolver } from "../../domain/extensions/auto_resolver_context.ts";
import { DefaultMethodExecutionService } from "../../domain/models/method_execution_service.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { ExpressionEvaluationService } from "../../domain/expressions/expression_evaluation_service.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import { runFileSink } from "../../infrastructure/logging/logger.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { SecretRedactor } from "../../domain/secrets/mod.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";

export async function createServerTokenRunDeps(
  repoDir: string,
  repoContext: RepositoryContext,
  options?: { vaultsDir?: string; definitionType?: ModelType },
): Promise<ModelMethodRunDeps> {
  await Promise.all([
    modelRegistry.ensureLoaded(),
    vaultTypeRegistry.ensureLoaded(),
    reportRegistry.ensureLoaded(),
  ]);

  return {
    repoDir,
    lookupDefinition: async (idOrName) => {
      const type = options?.definitionType;
      if (type === undefined) {
        return await findDefinitionByIdOrName(
          repoContext.definitionRepo,
          idOrName,
        );
      }
      const definition = await repoContext.definitionRepo.findByName(
        type,
        idOrName,
      );
      return definition ? { definition, type } : null;
    },
    lookupDefinitionById: async (id, expectedName) => {
      const type = options?.definitionType;
      return type === undefined ? null : await findTypedDefinitionById(
        repoContext.definitionRepo,
        type,
        id,
        expectedName,
      );
    },
    getModelDef: (type) => resolveModelType(type, getAutoResolver()),
    createEvaluationService: () => {
      const dqs = new DataQueryService(
        repoContext.catalogStore,
        repoContext.unifiedDataRepo,
      );
      return new ExpressionEvaluationService(
        repoContext.definitionRepo,
        repoDir,
        {
          dataRepo: repoContext.unifiedDataRepo,
          dataQueryService: dqs,
        },
      );
    },
    loadEvaluatedDefinition: (type, name, id) =>
      repoContext.evaluatedDefinitionRepo.findForReplay(type, name, id),
    saveEvaluatedDefinition: (
      type,
      definition,
      provenance,
      authoredExpressions,
      writtenReferences,
      maskedPaths,
      persistedProvenance,
    ) =>
      repoContext.evaluatedDefinitionRepo.save(
        type,
        definition,
        provenance,
        authoredExpressions,
        undefined,
        writtenReferences,
        maskedPaths,
        persistedProvenance,
      ),
    createExecutionService: () => new DefaultMethodExecutionService(),
    createVaultService: () =>
      VaultService.fromRepository(repoDir, {
        vaultsDir: options?.vaultsDir,
      }),
    dataRepo: repoContext.unifiedDataRepo,
    definitionRepo: repoContext.definitionRepo,
    outputRepo: repoContext.outputRepo,
    dataQueryService: new DataQueryService(
      repoContext.catalogStore,
      repoContext.unifiedDataRepo,
    ),
    createRunLog: async (modelType, method, definitionId) => {
      const redactor = new SecretRedactor();
      const runId = crypto.randomUUID();
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const logFilePath = join(
        swampPath(repoDir, SWAMP_SUBDIRS.outputs),
        modelType.normalized,
        method,
        `${definitionId}-${timestamp}.log`,
      );
      const logHandle = await runFileSink.register(
        [],
        logFilePath,
        redactor,
        swampPath(repoDir),
        { runId },
      );
      return {
        logFilePath,
        redactor,
        cleanup: () => runFileSink.unregister(logHandle),
        runId,
      };
    },
    createAndSaveDefinition: async (type, definition, creates) => {
      const autoDefRepo = new YamlDefinitionRepository(
        repoDir,
        repoContext.eventBus,
        repoContext.autoDefinitionsDir,
        false,
        repoContext.markDirty,
      );
      await (creates
        ? autoDefRepo.saveCreated(type, definition)
        : autoDefRepo.save(type, definition));
    },
    getDefinitionPath: (type, id, authored) => {
      if (authored) {
        return repoContext.definitionRepo.getPath(type, createDefinitionId(id));
      }
      return join(
        repoContext.autoDefinitionsDir,
        type.toDirectoryPath(),
        `${id}.yaml`,
      );
    },
    authorizeRunOnlyArgs: refuseRunOnlyArgs,
    autoDefinitionsDir: repoContext.autoDefinitionsDir,
    workflowRepo: repoContext.workflowRepo,
    workflowRunRepo: repoContext.workflowRunRepo,
  };
}
