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
import { canonicalJson } from "../expressions/expression_references.ts";
import {
  currentVaultAccess,
  runForDefinition,
} from "../vaults/run_vault_access.ts";
import type { ModelDefinition } from "./model.ts";
import type { ModelType } from "./model_type.ts";

/**
 * serve's own record of the content an admin last saved for a definition. Any
 * other write changes the content, so it no longer matches
 */
export interface DefinitionApprovals {
  approve(type: ModelType, definition: Definition): Promise<void>;
  isApproved(type: ModelType, definition: Definition): Promise<boolean>;
}

/** what the content says, whatever its version number and stored form */
export function definitionDigest(
  type: ModelType,
  definition: Definition,
): string {
  const { type: _type, version: _version, ...content } = definition.toData();
  return sha256Hex(canonicalJson({ type: type.normalized, content }));
}

/** how a run reads the secrets its definition names */
export interface DefinitionSecrets {
  /** absent: as the run's own principal, like any definition */
  readonly within?: <T>(fn: () => T) => T;
}

const AS_THE_RUN: DefinitionSecrets = {};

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
    readonly altered?: string;
  } = {},
): Promise<DefinitionSecrets> {
  if (modelDef.definedBy !== "admin") return AS_THE_RUN;
  const access = currentVaultAccess();
  if (access === undefined || access.policies.length === 0) return AS_THE_RUN;
  if (options.altered !== undefined) {
    throw refused(definition, options.altered);
  }
  if (access.definitionApprovals === undefined) {
    throw refused(
      definition,
      "this server keeps no record of what admins save",
    );
  }
  if (
    !await access.definitionApprovals.isApproved(modelDef.type, definition)
  ) {
    throw refused(
      definition,
      "its content is not what an admin last saved through this server, or it was saved before its type was installed here",
    );
  }
  return { within: runForDefinition };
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

function refused(definition: Definition, reason: string): UserError {
  return new UserError(
    `'${definition.name}' did not run: only an admin may define a behavior of its type, and ${reason}. ` +
      `An admin can review it and save it again through the server.`,
    "definition_not_approved",
  );
}

/** an installed type's own upgrade of approved content stays approved */
export async function carryApproval(
  modelDef: ModelDefinition,
  before: Definition,
  after: Definition,
): Promise<void> {
  if (modelDef.definedBy !== "admin") return;
  const approvals = currentVaultAccess()?.definitionApprovals;
  if (await approvals?.isApproved(modelDef.type, before)) {
    await approvals?.approve(modelDef.type, after);
  }
}
