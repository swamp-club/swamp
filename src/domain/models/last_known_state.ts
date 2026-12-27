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

import { getLogger } from "@logtape/logtape";
import type { Data } from "../data/data.ts";
import {
  describeLoadedItem,
  resourceLoadGuardOf,
} from "../data/resource_load_guard.ts";
import { describeByteCount } from "../data/resource_size_policy.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import type { ModelType } from "./model_type.ts";

// a run's own logger reaches only its log file; this warning must be seen
const resourceSizeLogger = getLogger(["swamp", "data", "resource-size"]);

/** the attributes a deletion marker keeps, or none when they cannot be read */
export async function readLastKnownState(
  repo: UnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  data: Data,
  definitionName: string | undefined,
): Promise<Record<string, unknown>> {
  if (data.contentType !== "application/json") return {};
  const loadGuard = resourceLoadGuardOf(repo);
  const item = {
    modelType: modelType.normalized,
    modelName: data.tags["modelName"] ?? definitionName,
    dataName: data.name,
    version: data.version,
  };
  let refusal = loadGuard.refusalFor(item, data.size ?? 0);
  if (!refusal) {
    try {
      const content = await repo.getContent(modelType, modelId, data.name);
      if (content) refusal = loadGuard.parseRefusalFor(item, content);
      if (content && !refusal) {
        return JSON.parse(new TextDecoder().decode(content)) as Record<
          string,
          unknown
        >;
      }
    } catch {
      // not valid JSON or a read error: the marker carries no state
    }
  }
  if (refusal) {
    resourceSizeLogger.warn(
      "The deletion marker of {item} does not carry its last known state: it is {size}, too large to load",
      {
        item: describeLoadedItem(item),
        size: describeByteCount(refusal.bytes),
      },
    );
  }
  return {};
}
