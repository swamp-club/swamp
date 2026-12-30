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

import {
  HOST_STARTED_BY_VARIABLE,
  HostRecord,
  type HostStartedBy,
  type HostStopReason,
} from "../../domain/serve/host_record.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  currentProcessStart,
  writeHostRecord,
} from "../../infrastructure/persistence/host_record_file.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";

const logger = getSwampLogger(["serve", "host", "record"]);

export function startedByFromEnv(
  env: (name: string) => string | undefined,
): HostStartedBy {
  const value = env(HOST_STARTED_BY_VARIABLE);
  return value === "daemon" || value === "detached" ? value : "foreground";
}

export type HostRecordWrite = (
  stateDir: string,
  record: HostRecord,
) => Promise<void>;

/** keeps host.record.json current; a failed write is logged and never fails a start, since the record is only a hint */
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
  readonly capabilities: readonly string[];
  readonly write?: HostRecordWrite;
}): Promise<HostRecordWriter> {
  const write = options.write ?? writeHostRecord;
  const processStart = currentProcessStart();
  let current: HostRecord;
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
  await rewrite(HostRecord.starting({
    pid: Deno.pid,
    ...(processStart !== undefined ? { processStart } : {}),
    version: VERSION,
    capabilities: options.capabilities,
    address: options.address,
    startedBy: options.startedBy,
  }));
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
