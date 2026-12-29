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

import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

let collect: (() => void) | null | undefined;

/** the flag is off again before this returns, so extension code never sees a global gc */
function garbageCollector(): (() => void) | null {
  if (collect !== undefined) return collect;
  try {
    setFlagsFromString("--expose-gc");
    try {
      const gc: unknown = runInNewContext(
        "typeof gc === 'function' ? gc : null",
      );
      collect = typeof gc === "function" ? gc as () => void : null;
    } finally {
      setFlagsFromString("--no-expose-gc");
    }
  } catch {
    collect = null;
  }
  return collect;
}

export function heapUsedBytes(): number {
  return getHeapStatistics().used_heap_size;
}

export function heapSizeLimitBytes(): number {
  return getHeapStatistics().heap_size_limit;
}

/** blocks for a full collection; undefined when this V8 gives no way to force one */
export function liveHeapBytes(): number | undefined {
  const gc = garbageCollector();
  if (gc === null) return undefined;
  gc();
  return heapUsedBytes();
}
