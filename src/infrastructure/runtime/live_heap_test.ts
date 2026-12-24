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

import { assert, assertEquals } from "@std/assert";
import {
  heapSizeLimitBytes,
  heapUsedBytes,
  liveHeapBytes,
} from "./live_heap.ts";

Deno.test("liveHeapBytes: leaves out garbage the raw reading counts", async () => {
  let junk: unknown[] | null = [];
  for (let i = 0; i < 1_000_000; i++) junk.push({ i, s: `x${i}` });
  assertEquals(junk.length, 1_000_000);
  junk = null;
  await Promise.resolve();
  const raw = heapUsedBytes();
  const live = liveHeapBytes();
  assert(live !== undefined);
  assert(live < raw, `live ${live} is not below raw ${raw}`);
  assert(raw < heapSizeLimitBytes());
});

Deno.test("liveHeapBytes: leaves no global gc behind", () => {
  liveHeapBytes();
  assertEquals("gc" in globalThis, false);
});
