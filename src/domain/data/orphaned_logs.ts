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

import type { UnifiedDataRepository } from "./repositories.ts";
import type { ModelType } from "../models/model_type.ts";
import {
  ContentRefError,
  type ContentRefFailure,
  type ContentRefReader,
  isContentRef,
  resolveLog,
} from "./log_content_ref.ts";

/** a log version whose stdout reference no longer finds its result */
export interface OrphanedLog {
  readonly modelType: string;
  readonly modelId: string;
  readonly modelName: string;
  readonly dataName: string;
  readonly version: number;
  readonly reason: ContentRefFailure;
  readonly message: string;
}

export type OrphanedLogScanReader =
  & ContentRefReader
  & Pick<UnifiedDataRepository, "getStoredContent">
  & {
    iterateDataNames(): AsyncIterable<
      { type: ModelType; modelId: string; dataName: string }
    >;
  };

/**
 * read-only: each referencing log is resolved up to the check of its result,
 * never streamed, so the scan reads metadata and the logs' own bytes only
 */
export async function scanOrphanedLogs(
  repo: OrphanedLogScanReader,
): Promise<OrphanedLog[]> {
  const orphans: OrphanedLog[] = [];
  for await (const { type, modelId, dataName } of repo.iterateDataNames()) {
    for (const version of await repo.listVersions(type, modelId, dataName)) {
      const log = await repo.findByName(type, modelId, dataName, version);
      if (log === null || log.isDeleted || !isContentRef(log.tags)) continue;
      const stored = await repo.getStoredContent(
        type,
        modelId,
        dataName,
        version,
      );
      // a log whose own bytes are gone is an unreadable version, not an orphan
      if (stored === null) continue;
      try {
        await resolveLog({ type, modelId, tags: log.tags, stored }, repo);
      } catch (error) {
        if (!(error instanceof ContentRefError)) throw error;
        orphans.push({
          modelType: type.normalized,
          modelId,
          modelName: log.tags["modelName"] ?? "",
          dataName,
          version,
          reason: error.reason,
          message: error.message,
        });
      }
    }
  }
  return orphans;
}

export const ORPHANED_LOGS_LISTED = 20;

export function orphanedLogsFindingMessage(
  orphans: ReadonlyArray<OrphanedLog>,
): string {
  if (orphans.length === 0) {
    return "Every log that references its command's output still finds it";
  }
  const listed = orphans.slice(0, ORPHANED_LOGS_LISTED).map((o) =>
    `${o.modelName || o.modelId}/${o.dataName} v${o.version}`
  );
  const more = orphans.length > listed.length
    ? ` and ${orphans.length - listed.length} more`
    : "";
  return `${orphans.length} log version(s) reference output that is no ` +
    `longer stored, so they show a pointer instead of the output ` +
    `(${listed.join(", ")}${more}). Delete those log versions with ` +
    `'swamp data delete <behavior> <name> --version <n>' once their output ` +
    `is no longer needed.`;
}
