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

/// <reference lib="deno.worker" />

import { FileLock } from "../../persistence/file_lock.ts";

// another machine's v2 writer: it waits for the global lock while this test's
// main thread is blocked, as only a second thread can
self.onmessage = async (event: MessageEvent) => {
  const { root, ttlMs, maxWaitMs } = event.data as {
    root: string;
    ttlMs: number;
    maxWaitMs: number;
  };
  const lock = new FileLock(root, {
    lockKey: ".datastore.lock",
    ttlMs,
    maxWaitMs,
    retryIntervalMs: 50,
    sameHostPidCheck: false,
  });
  try {
    const taking = lock.acquire();
    self.postMessage({ waiting: true });
    await taking;
    self.postMessage({ took: true });
    await lock.release();
  } catch (error) {
    self.postMessage({
      took: false,
      error: error instanceof Error ? error.name : String(error),
    });
  }
};
