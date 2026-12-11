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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  HostRecord,
  type HostStartedBy,
  type HostStopReason,
} from "../../domain/serve/host_record.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  currentProcessStart,
  hostRecordPath,
  writeHostRecord,
} from "../../infrastructure/persistence/host_record_file.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";

const logger = getSwampLogger(["serve", "host", "record"]);

/** set by the unit swamp serve host daemon enable installs; advisory, like the record */
export const HOST_STARTED_BY_VARIABLE = "SWAMP_SERVE_HOST_STARTED_BY";

export function startedByFromEnv(
  env: (name: string) => string | undefined,
): HostStartedBy {
  return env(HOST_STARTED_BY_VARIABLE) === "daemon" ? "daemon" : "foreground";
}

export type HostRecordWrite = (
  stateDir: string,
  record: HostRecord,
) => Promise<void>;

/** keeps host.record.json current; only the first write can fail a start */
export interface HostRecordWriter {
  /** true once listening was written; a start that failed before it writes no stop */
  readonly listened: boolean;
  listening(): Promise<void>;
  stopping(reason: HostStopReason): Promise<void>;
  stopped(reason: HostStopReason): Promise<void>;
}

export async function beginHostRecord(options: {
  readonly stateDir: string;
  readonly address: string;
  readonly startedBy: HostStartedBy;
  readonly write?: HostRecordWrite;
}): Promise<HostRecordWriter> {
  const write = options.write ?? writeHostRecord;
  const processStart = currentProcessStart();
  let current = HostRecord.starting({
    pid: Deno.pid,
    ...(processStart !== undefined ? { processStart } : {}),
    version: VERSION,
    capabilities: [],
    address: options.address,
    startedBy: options.startedBy,
  });
  try {
    await write(options.stateDir, current);
  } catch (error) {
    const path = hostRecordPath(options.stateDir);
    const reason = error instanceof Error ? error.message : String(error);
    throw markErrorPaths(
      new UserError(`The host cannot write its record ${path}: ${reason}`),
      [path],
    );
  }
  let listened = false;
  const rewrite = async (next: HostRecord) => {
    current = next;
    try {
      await write(options.stateDir, next);
    } catch (error) {
      logger.warn("Writing the host record in state {state} failed: {error}", {
        state: next.state,
        error,
      });
    }
  };
  return {
    get listened() {
      return listened;
    },
    async listening() {
      listened = true;
      await rewrite(current.listening());
    },
    async stopping(reason) {
      await rewrite(current.stopping(reason));
    },
    async stopped(reason) {
      await rewrite(current.stopped(reason));
    },
  };
}
