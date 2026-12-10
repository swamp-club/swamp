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

import type { DatastoreSyncEvent } from "../../libswamp/datastores/sync.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { bold, yellow } from "@std/fmt/colors";

const ACTIVITY_INTERVAL_MS = 5_000;

const syncModeLabels: Record<string, { initial: string; activity: string }> = {
  push: {
    initial: "Pushing all local data to remote...",
    activity: "Still pushing...",
  },
  pull: {
    initial: "Pulling all data from remote...",
    activity: "Still pulling...",
  },
  sync: { initial: "Syncing with remote...", activity: "Still syncing..." },
  hydrate: {
    initial: "Hydrating the files this checkout is owed...",
    activity: "Still hydrating...",
  },
};

export interface DatastoreSyncRenderer {
  handlers(): EventHandlers<DatastoreSyncEvent>;
  readonly previewOnly: boolean;
}

class LogDatastoreSyncRenderer implements DatastoreSyncRenderer {
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private startedAt: number | undefined;
  previewOnly = false;

  private clearTimer(): void {
    if (this.activityTimer !== undefined) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
  }

  handlers(): EventHandlers<DatastoreSyncEvent> {
    return {
      syncing: (e) => {
        const labels = syncModeLabels[e.mode];
        writeOutput(labels?.initial ?? `Syncing (${e.mode})...`);

        this.startedAt = Date.now();
        const activityMsg = labels?.activity ?? "Still syncing...";
        this.activityTimer = setInterval(() => {
          const elapsed = Math.round(
            (Date.now() - this.startedAt!) / 1_000,
          );
          writeOutput(`${activityMsg} (${elapsed}s)`);
        }, ACTIVITY_INTERVAL_MS);
      },
      preview: (e) => {
        this.clearTimer();
        this.previewOnly = true;
        const { summary } = e.data;
        const published = writeRecordedVersions(e.data);
        const lines = [
          bold(
            published
              ? "Push preview — nothing else uploaded:"
              : "Push preview — no data uploaded:",
          ),
          `  Total:   ${summary.total}`,
          `  New:     ${summary.new}`,
          `  Changed: ${summary.changed}`,
          `  Deleted: ${summary.deleted}`,
          "",
          yellow("Run with --yes (or --confirm) to proceed."),
        ];
        writeOutput(lines.join("\n"));
      },
      completed: (e) => {
        this.clearTimer();
        const data = e.data;
        writeRecordedVersions(data);
        if (data.mode === "push") {
          writeOutput(
            data.filesPushed !== undefined
              ? `Pushed ${data.filesPushed} files`
              : "Push complete",
          );
        } else if (data.mode === "pull") {
          writeOutput(
            data.filesPulled !== undefined
              ? `Pulled ${data.filesPulled} files`
              : "Pull complete",
          );
        } else if (data.mode === "hydrate") {
          writeOutput(`Hydrated ${data.filesHydrated ?? 0} files`);
        } else {
          const pulled = data.filesPulled ?? 0;
          const pushed = data.filesPushed ?? 0;
          writeOutput(
            `Sync complete: ${pulled} pulled, ${pushed} pushed`,
          );
          if (data.errors && data.errors.length > 0) {
            for (const err of data.errors) {
              writeOutput(`WARNING: ${err}`);
            }
          }
        }
      },
      error: (e) => {
        this.clearTimer();
        throw new UserError(e.error.message);
      },
    };
  }
}

/** true when it reported data that earlier runs left and this run wrote */
function writeRecordedVersions(
  data: {
    recordedVersionsPublished?: number;
    recordedVersionsDropped?: number;
    interruptedRunsPublished?: number;
  },
): boolean {
  if (data.recordedVersionsPublished) {
    writeOutput(
      `Published ${data.recordedVersionsPublished} data version(s) ` +
        "left over from earlier runs",
    );
  }
  if (data.interruptedRunsPublished) {
    writeOutput(
      `Published what ${data.interruptedRunsPublished} interrupted ` +
        "run(s) left on this checkout, under their behavior locks",
    );
  }
  if (data.recordedVersionsDropped) {
    writeOutput(
      yellow(
        `WARNING: dropped ${data.recordedVersionsDropped} data ` +
          "version(s) left over from earlier runs: another run wrote " +
          "the same version first, and this host now uses that run's copy",
      ),
    );
  }
  return Boolean(
    data.recordedVersionsPublished || data.interruptedRunsPublished ||
      data.recordedVersionsDropped,
  );
}

class JsonDatastoreSyncRenderer implements DatastoreSyncRenderer {
  previewOnly = false;

  handlers(): EventHandlers<DatastoreSyncEvent> {
    return {
      syncing: () => {
        // No JSON output for progress events
      },
      preview: (e) => {
        this.previewOnly = true;
        console.log(JSON.stringify({ ...e.data, pushed: false }, null, 2));
      },
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDatastoreSyncRenderer(
  mode: OutputMode,
): DatastoreSyncRenderer {
  switch (mode) {
    case "json":
      return new JsonDatastoreSyncRenderer();
    case "log":
      return new LogDatastoreSyncRenderer();
  }
}
