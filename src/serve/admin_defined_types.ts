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

import type { Definition } from "../domain/definitions/definition.ts";
import { definitionContent } from "../domain/models/definition_approval.ts";
import type { DefinitionApprovals } from "../domain/vaults/run_scope_ports.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { ControlPlaneDefinitionApprovals } from "./definition_approval_store.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "definition-approvals"]);

/**
 * whether the type declares that only an admin may define its behaviors. False
 * for one that cannot be loaded here: its runs are refused by the record of
 * what an admin saved, whoever wrote the definition
 */
async function isAdminDefinedType(
  type: string,
): Promise<boolean> {
  try {
    const modelType = ModelType.create(type);
    await modelRegistry.ensureTypeLoaded(modelType);
    return modelRegistry.get(modelType)?.definedBy === "admin";
  } catch (error) {
    logger.warn(
      "Type {type} could not be loaded, so an admin's save of its behaviors is not recorded: {error}",
      { type, error: error instanceof Error ? error.message : String(error) },
    );
    return false;
  }
}

export type AdminDefinedTypes = (type: string) => Promise<boolean>;

/**
 * one answer per type for the whole of one write. A type can load while a write
 * is decided, and its check and its record must not differ on the rule
 */
export function adminDefinedTypes(): AdminDefinedTypes {
  const answers = new Map<string, Promise<boolean>>();
  return (type) => {
    let answer = answers.get(type);
    if (answer === undefined) {
      answer = isAdminDefinedType(type);
      answers.set(type, answer);
    }
    return answer;
  };
}

/**
 * the types whose definitions need an admin to write, for a check that takes
 * the configured list. Never for a run: `run` stays an ordinary grant
 */
export async function definitionWriteRestrictions(
  restrictedModelTypes: readonly string[],
  type: string | undefined,
  adminDefined: AdminDefinedTypes,
): Promise<readonly string[]> {
  return type !== undefined && await adminDefined(type)
    ? [...restrictedModelTypes, type]
    : restrictedModelTypes;
}

export function definitionApprovals(
  ctx: Pick<ConnectionContext, "controlPlaneStore">,
): DefinitionApprovals | undefined {
  return ctx.controlPlaneStore === undefined
    ? undefined
    : new ControlPlaneDefinitionApprovals(ctx.controlPlaneStore);
}

/** loaded, and any writer may define it; one that cannot be loaded says nothing */
export async function isOrdinaryType(
  type: string,
  adminDefined: AdminDefinedTypes,
): Promise<boolean> {
  if (await adminDefined(type)) return false;
  const loaded = modelRegistry.get(ModelType.create(type));
  return loaded !== undefined && loaded.definedBy !== "admin";
}

/** an ordinary type has no approvals, so its writes never wait on the store */
export async function endApproval(
  ctx: Pick<ConnectionContext, "controlPlaneStore">,
  definition: { readonly type: string; readonly id: string },
  adminDefined: AdminDefinedTypes,
): Promise<void> {
  if (await isOrdinaryType(definition.type, adminDefined)) return;
  await definitionApprovals(ctx)?.revoke(definition);
}

/**
 * before a changed definition is saved, so a store that fails refuses the edit
 * instead of failing one that was saved. Only a type that cannot be loaded gets
 * past this: an admin's save of an admin-defined one is recorded after it
 */
export async function endApprovalOfChanged(
  ctx: Pick<ConnectionContext, "controlPlaneStore" | "authConfig">,
  type: string,
  definition: Definition,
  adminDefined: AdminDefinedTypes,
): Promise<void> {
  const approvals = definitionApprovals(ctx);
  if (approvals === undefined || ctx.authConfig.mode === "none") return;
  if (
    await adminDefined(type) || await isOrdinaryType(type, adminDefined)
  ) return;
  const content = definitionContent(ModelType.create(type), definition);
  if (!await approvals.isApproved(content)) await approvals.revoke(content);
}

/**
 * records what an admin saves. It asks for itself whether the writer is one, so
 * no write path can forget to. With no authentication nobody is known to be.
 * Any other change ends the last approval, unless a copy only shares its id
 */
export async function approveAdminDefinition(
  ctx: Pick<ConnectionContext, "controlPlaneStore" | "authConfig">,
  type: string,
  definition: Definition,
  adminDefined: AdminDefinedTypes,
  byAdmin: () => boolean,
  copyOfNamed = false,
): Promise<void> {
  const approvals = definitionApprovals(ctx);
  if (approvals === undefined || ctx.authConfig.mode === "none") return;
  const modelType = ModelType.create(type);
  if (await adminDefined(type) && byAdmin()) {
    await approvals.approve(definitionContent(modelType, definition));
    return;
  }
  if (copyOfNamed || await isOrdinaryType(type, adminDefined)) return;
  const content = definitionContent(modelType, definition);
  if (!await approvals.isApproved(content)) await approvals.revoke(content);
}
