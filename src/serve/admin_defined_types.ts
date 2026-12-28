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
import type { DefinitionApprovals } from "../domain/models/definition_approval.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { ControlPlaneDefinitionApprovals } from "./definition_approval_store.ts";
import type { ConnectionContext } from "./handlers/shared.ts";

/**
 * whether the type declares that only an admin may define its behaviors. False
 * for one that cannot be loaded here: its runs are refused by the record of
 * what an admin saved, whoever wrote the definition
 */
export async function isAdminDefinedType(
  type: string | undefined,
): Promise<boolean> {
  if (type === undefined) return false;
  try {
    const modelType = ModelType.create(type);
    await modelRegistry.ensureTypeLoaded(modelType);
    return modelRegistry.get(modelType)?.definedBy === "admin";
  } catch {
    return false;
  }
}

/**
 * the types whose definitions need an admin to write, for a check that takes
 * the configured list. Never for a run: `run` stays an ordinary grant
 */
export async function definitionWriteRestrictions(
  restrictedModelTypes: readonly string[],
  type: string | undefined,
): Promise<readonly string[]> {
  return type !== undefined && await isAdminDefinedType(type)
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

/**
 * records content whose write was just allowed, which for such a type only an
 * admin's is. With no authentication nobody is known to be an admin
 */
export async function approveAdminDefinition(
  ctx: Pick<ConnectionContext, "controlPlaneStore" | "authConfig">,
  type: string,
  definition: Definition,
): Promise<void> {
  if (ctx.authConfig.mode === "none" || !await isAdminDefinedType(type)) return;
  await definitionApprovals(ctx)?.approve(ModelType.create(type), definition);
}
