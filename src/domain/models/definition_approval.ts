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

import type { Definition } from "../definitions/definition.ts";
import { sha256Hex } from "../serve/federation_secret.ts";
import { UserError } from "../errors.ts";
import { freeRoots } from "../expressions/cel_grammar.ts";
import { extractExpressions } from "../expressions/expression_parser.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import { indexPath, keyPath } from "../expressions/provenance_map.ts";
import type { SecretScope } from "../vaults/secret_loader.ts";
import type { DefinitionContent } from "../vaults/run_scope_ports.ts";
import {
  currentVaultAccess,
  runForDefinition,
} from "../vaults/run_vault_access.ts";
import type { ModelDefinition } from "./model.ts";
import type { ModelType } from "./model_type.ts";

/** its digest is of what it says, whatever its version number and stored form */
export function definitionContent(
  type: ModelType,
  definition: Definition,
): DefinitionContent {
  const { type: _type, version: _version, ...content } = definition.toData();
  return {
    type: type.normalized,
    id: definition.id,
    digest: sha256Hex(canonicalJson({ type: type.normalized, content })),
  };
}

/**
 * by an approval, a run reads only the secrets the approved content itself
 * names in its settings. Everything else, whatever it stands for, is read as
 * the run's own principal, since whoever runs it may have supplied it
 */
export type DefinitionSecrets = SecretScope | undefined;

/**
 * a definition only an admin may write reads its secrets by that admin's
 * approval, not by the rights of whoever runs it, so it must be exactly what
 * the admin saved. With no principal to hold the run to, nothing is checked
 */
export async function definitionSecrets(
  modelDef: ModelDefinition,
  definition: Definition,
  options: {
    /** set when something other than the stored definition is what will run */
    readonly altered?: { readonly reason: string; readonly remedy: string };
  } = {},
): Promise<DefinitionSecrets> {
  if (modelDef.definedBy !== "admin") return undefined;
  const access = currentVaultAccess();
  if (access === undefined || access.policies.length === 0) return undefined;
  if (options.altered !== undefined) {
    const { reason, remedy } = options.altered;
    throw refused(definition, reason, remedy);
  }
  if (access.definitionApprovals === undefined) {
    throw refused(
      definition,
      "this server keeps no record of what admins save",
    );
  }
  if (
    !await access.definitionApprovals.isApproved(
      definitionContent(modelDef.type, definition),
    )
  ) {
    throw refused(
      definition,
      "its content is not what an admin last saved through this server, or it was saved before its type was installed here",
    );
  }
  return settingsSecrets(definition);
}

/**
 * a method argument is left out: whoever runs the method may set the ones next
 * to it, and so choose where its secret goes. So is a setting that reads
 * anything but the vault, since that may be what picks the secret
 */
function settingsSecrets(definition: Definition): SecretScope {
  const named = new Map<string, Set<string>>();
  const mixed = new Set<string>();
  for (
    const { path, raw, celExpression } of extractExpressions({
      globalArguments: definition.globalArguments,
    })
  ) {
    const roots = freeRoots(celExpression);
    if (roots?.size === 1 && roots.has("vault")) {
      named.set(path, (named.get(path) ?? new Set()).add(raw));
    } else {
      mixed.add(path);
    }
  }
  for (const path of mixed) named.delete(path);
  return {
    within: (fn) => runForDefinition(definition.name, fn),
    holdsExpression: ({ path, raw }) => named.get(path)?.has(raw) === true,
    holdsKeys: (keys) =>
      named.has(keys.reduce<string>(
        (path, key) =>
          typeof key === "number" ? indexPath(path, key) : keyPath(path, key),
        "",
      )),
  };
}

/**
 * a run's own save is no admin's, so a definition of such a type it wrote could
 * never run; refused before it takes the name
 */
export function refuseSaveInRun(
  modelDef: ModelDefinition,
  name: string,
): void {
  if (modelDef.definedBy !== "admin") return;
  if ((currentVaultAccess()?.policies.length ?? 0) === 0) return;
  throw new UserError(
    `'${name}' was not saved: only an admin may define a behavior of its type, so a run cannot create it or change its settings. An admin can create it through the server first.`,
    "definition_not_approved",
  );
}

/** a run's own settings are nobody's approved content, even when an admin runs */
export const ALTERED_BY_RUN = {
  reason: "this run changes its settings",
  remedy:
    "Leave out the arguments that are its settings, or have an admin edit them.",
} as const;

export type RunOnlyArgsCheck = (
  modelDef: ModelDefinition,
  definition: Definition,
  names: readonly string[],
) => void | Promise<void>;

/** where no request decides it, as refuseSaveInRun is for a save */
export const refuseRunOnlyArgs: RunOnlyArgsCheck = (modelDef, definition) => {
  if (modelDef.definedBy !== "admin") return;
  if ((currentVaultAccess()?.policies.length ?? 0) === 0) return;
  throw refused(definition, ALTERED_BY_RUN.reason, ALTERED_BY_RUN.remedy);
};

function refused(
  definition: Definition,
  reason: string,
  remedy = "An admin can review it and save it again through the server.",
): UserError {
  return new UserError(
    `'${definition.name}' did not run: only an admin may define a behavior of its type, and ${reason}. ${remedy}`,
    "definition_not_approved",
  );
}

export async function carryApproval(
  modelDef: ModelDefinition,
  before: Definition,
  after: Definition,
): Promise<void> {
  if (modelDef.definedBy !== "admin") return;
  const approvals = currentVaultAccess()?.definitionApprovals;
  if (await approvals?.isApproved(definitionContent(modelDef.type, before))) {
    await approvals?.approve(definitionContent(modelDef.type, after));
  }
}
