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

import type {
  DataPruneData,
  DataPruneEvent,
  DataPrunePreview,
} from "../../libswamp/data/prune.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

class LogDataPruneRenderer implements Renderer<DataPruneEvent> {
  constructor(private readonly shown: DataPrunePreview["leftOut"] = []) {}

  handlers(): EventHandlers<DataPruneEvent> {
    const logger = getSwampLogger(["data", "prune"]);
    return {
      // streams before the commit in log mode
      collecting: () => {
        logger.info`Looking for orphaned data to reclaim`;
      },
      completed: (e) => {
        const leftOut = e.data.leftOut ?? [];
        const seen = new Set(this.shown.map(({ modelId }) => modelId));
        if (!leftOut.every(({ modelId }) => seen.has(modelId))) {
          renderDataPruneLeftOut(leftOut);
        }
        if (e.data.modelsReclaimed === 0 && leftOut.length > 0) {
          logger.info(allLeftOutText(e.data.dryRun));
        } else if (e.data.dryRun) {
          logger
            .info`Prune dry run: would reclaim ${e.data.modelsReclaimed} orphaned behavior(s), ${e.data.dataEntriesReclaimed} data entries, ${e.data.versionsDeleted} versions (${e.data.bytesReclaimed} bytes)`;
        } else {
          logger
            .info`Prune complete: reclaimed ${e.data.modelsReclaimed} orphaned behavior(s), ${e.data.dataEntriesReclaimed} data entries, ${e.data.versionsDeleted} versions (${e.data.bytesReclaimed} bytes)`;
        }
        if (e.data.dryRun) return;
        if (
          e.data.walPagesTotal > 0 &&
          e.data.walPagesCheckpointed < e.data.walPagesTotal
        ) {
          logger
            .info`WAL partial checkpoint: ${e.data.walPagesCheckpointed}/${e.data.walPagesTotal} pages (active readers present)`;
        } else if (e.data.walPagesTotal > 0) {
          logger.info`WAL checkpointed and truncated`;
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDataPruneRenderer implements Renderer<DataPruneEvent> {
  handlers(): EventHandlers<DataPruneEvent> {
    return {
      collecting: () => {},
      completed: (e) => {
        console.log(JSON.stringify(
          {
            modelsReclaimed: e.data.modelsReclaimed,
            dataEntriesReclaimed: e.data.dataEntriesReclaimed,
            versionsDeleted: e.data.versionsDeleted,
            bytesReclaimed: e.data.bytesReclaimed,
            dryRun: e.data.dryRun,
            reclaimedModels: e.data.reclaimedModels,
            // absent, not empty, from a serve that never asked whose data it is
            leftOut: e.data.leftOut,
            walPagesTotal: e.data.walPagesTotal,
            walPagesCheckpointed: e.data.walPagesCheckpointed,
          },
          null,
          2,
        ));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

/** when there is orphaned data and none of it is the caller's to reclaim */
export function allLeftOutText(dryRun = false): string {
  return dryRun
    ? "Prune dry run: would reclaim nothing, because all orphaned data is left out unless --include-others is given"
    : "Nothing was reclaimed: all orphaned data is left out unless --include-others is given";
}

export function createDataPruneRenderer(
  mode: OutputMode,
  /** left-out data a preview has listed already */
  shown?: DataPrunePreview["leftOut"],
): Renderer<DataPruneEvent> {
  switch (mode) {
    case "json":
      return new JsonDataPruneRenderer();
    case "log":
      return new LogDataPruneRenderer(shown);
  }
}

export function renderDataPrunePreview(
  preview: DataPrunePreview,
  mode: OutputMode,
): void {
  if (mode === "json") {
    const totalVersions = preview.items.reduce(
      (sum, item) => sum + item.versionCount,
      0,
    );
    const totalBytes = preview.items.reduce(
      (sum, item) => sum + item.bytesReclaimed,
      0,
    );
    console.log(JSON.stringify(
      {
        orphanedModelCount: preview.items.length,
        orphanedVersionCount: totalVersions,
        orphanedBytes: totalBytes,
        orphanedModels: preview.items,
        leftOut: preview.leftOut,
      },
      null,
      2,
    ));
  } else {
    const logger = getSwampLogger(["data", "prune"]);
    logger
      .info`Prune preview: ${preview.items.length} orphaned behavior(s) with no live definition`;
    for (const item of preview.items) {
      const name = item.modelName ? `${item.modelName} ` : "";
      if (item.recordedBy === undefined) {
        logger
          .info`  ${name}(${item.type}/${item.modelId}): ${item.dataNames.length} data entries, ${item.versionCount} versions, ${item.bytesReclaimed} bytes`;
      } else {
        logger
          .info`  ${name}(${item.type}/${item.modelId}): ${item.dataNames.length} data entries, ${item.versionCount} versions, ${item.bytesReclaimed} bytes, recorded by ${
          item.recordedBy.join(", ")
        }`;
      }
    }
    renderDataPruneLeftOut(preview.leftOut);
  }
}

/** a serve that says nothing of what it left out never asked whose data it was */
export function prunedByOlderServe(
  data: Partial<DataPruneData>,
): string | undefined {
  if (data.leftOut !== undefined || !data.modelsReclaimed) return undefined;
  return `The server does not tell whose data it prunes, so this ` +
    (data.dryRun ? "would include" : "may have included") +
    ` data others recorded. Upgrade the server to leave that out.`;
}

export function renderDataPruneLeftOut(
  leftOut: DataPrunePreview["leftOut"],
): void {
  if (leftOut.length === 0) return;
  const logger = getSwampLogger(["data", "prune"]);
  logger
    .warn`Left out ${leftOut.length} orphaned behavior(s) with data in the datastore that others recorded, or whose behavior this checkout had refused. Ask whoever recorded it before you reclaim it with --include-others:`;
  for (const item of leftOut) {
    const at = `${item.type}/${item.modelId}`;
    const which = item.modelName ? `${item.modelName} (${at})` : at;
    if (item.reason === "refused_create") {
      logger
        .warn`  ${which}: ${item.versionCount} versions. Its behavior was refused from this checkout, and running its name here may bring it back`;
    } else {
      logger
        .warn`  ${which}: ${item.versionCount} versions, recorded by ${
        item.recordedBy.join(", ")
      }`;
    }
  }
}

export function renderDataPruneCancelled(mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify({ cancelled: true }, null, 2));
  } else {
    const logger = getSwampLogger(["data", "prune"]);
    logger.info("Prune cancelled.");
  }
}
