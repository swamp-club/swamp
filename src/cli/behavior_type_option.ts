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

import { ModelType } from "../domain/models/model_type.ts";
import { UserError } from "../domain/errors.ts";
import type { DefinitionRepository } from "../domain/definitions/repositories.ts";
import {
  type DefinitionLookupResult,
  findDefinitionByIdOrName,
  findTypedDefinitionByIdOrName,
} from "../domain/models/model_lookup.ts";

/** the owner a local write locks, looked up as the write will look it up */
export async function findOwnerToLock(
  definitionRepo: DefinitionRepository,
  idOrName: string,
  behaviorType: string | undefined,
): Promise<DefinitionLookupResult> {
  let found: DefinitionLookupResult | null;
  if (behaviorType === undefined) {
    found = await findDefinitionByIdOrName(definitionRepo, idOrName);
  } else {
    let type: ModelType;
    try {
      type = ModelType.create(behaviorType);
    } catch {
      throw new UserError(
        `Not a behavior type: ${behaviorType}`,
        "validation_failed",
      );
    }
    found = await findTypedDefinitionByIdOrName(definitionRepo, type, idOrName);
  }
  if (!found) {
    throw new UserError(
      behaviorType === undefined
        ? `Behavior not found: ${idOrName}`
        : `Behavior not found: ${idOrName} of type ${behaviorType}`,
      "not_found",
    );
  }
  return found;
}

function sameModelType(read: string, asked: string): boolean {
  try {
    return ModelType.create(read).equals(ModelType.create(asked));
  } catch {
    return false;
  }
}

/**
 * a serve that predates modelType drops it and acts on the first owner of the
 * name; after a write that has already happened, so the message says so
 */
export function refuseIgnoredBehaviorType(
  asked: string | undefined,
  reply: { modelType?: string; modelName?: string } | undefined,
  options: { wrote?: boolean } = {},
): void {
  if (asked === undefined || reply?.modelType === undefined) return;
  if (sameModelType(reply.modelType, asked)) return;
  throw new UserError(
    options.wrote
      ? `The server acted on the ${reply.modelType} behavior ${reply.modelName} instead of ${asked}; ` +
        "it predates --behavior-type, so upgrade it before acting on a name several types share."
      : `The server read a ${reply.modelType} behavior instead of ${asked}; ` +
        "it predates --behavior-type, so upgrade it or read with swamp data query.",
  );
}
