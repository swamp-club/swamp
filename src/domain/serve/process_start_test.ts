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

import { assertEquals } from "@std/assert";
import { processStartedAtMs } from "./process_start.ts";

const CLOCK = () => ({ bootSeconds: 1_700_000_000, ticksPerSecond: 100 });
const NO_CLOCK = () => undefined;

Deno.test("processStartedAtMs: a linux start is the boot time plus its ticks", () => {
  assertEquals(
    processStartedAtMs("linux-ticks:12345", CLOCK),
    1_700_000_123_450,
  );
});

Deno.test("processStartedAtMs: a linux start without the clock gives no time", () => {
  assertEquals(processStartedAtMs("linux-ticks:12345", NO_CLOCK), undefined);
  assertEquals(
    processStartedAtMs(
      "linux-ticks:12345",
      () => ({ bootSeconds: 1_700_000_000, ticksPerSecond: 0 }),
    ),
    undefined,
  );
});

Deno.test("processStartedAtMs: the linux clock is read only for a linux start", () => {
  let reads = 0;
  const counting = () => {
    reads++;
    return CLOCK();
  };
  processStartedAtMs("darwin-us:1700000000123456", counting);
  processStartedAtMs("133000000000000000", counting);
  assertEquals(reads, 0);
});

Deno.test("processStartedAtMs: a darwin start is epoch microseconds", () => {
  assertEquals(
    processStartedAtMs("darwin-us:1700000000123456", NO_CLOCK),
    1_700_000_000_123,
  );
});

Deno.test("processStartedAtMs: a windows start is FILETIME ticks after 1601", () => {
  // 2023-11-14T22:13:20Z, as 100 ns ticks since 1601-01-01
  assertEquals(
    processStartedAtMs("133444736000000000", NO_CLOCK),
    1_700_000_000_000,
  );
  assertEquals(processStartedAtMs("116444736000000000", NO_CLOCK), 0);
});

Deno.test("processStartedAtMs: a FILETIME before 1970 gives no time", () => {
  assertEquals(processStartedAtMs("1000", NO_CLOCK), undefined);
});

Deno.test("processStartedAtMs: a shape no probe writes gives no time", () => {
  for (
    const token of [
      "",
      "linux-ticks:",
      "linux-ticks:-5",
      "linux-ticks:1.5",
      "darwin-us:abc",
      "freebsd:123",
      " 133444736000000000",
      "1".repeat(21),
    ]
  ) {
    assertEquals(processStartedAtMs(token, CLOCK), undefined, token);
  }
});
