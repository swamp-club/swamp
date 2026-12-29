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

import { assertEquals, assertRejects } from "@std/assert";
import { settleConcurrently } from "./concurrent_reads.ts";

/** a read that settles only when its signal aborts, recording that it did */
function untilAborted(log: string[], name: string) {
  return (signal: AbortSignal) =>
    new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => {
        log.push(`${name} aborted`);
        reject(signal.reason);
      }, { once: true });
    });
}

Deno.test("settleConcurrently: resolves every read's result in order, all started at once", async () => {
  let started = 0;
  const gates: (() => void)[] = [];
  const read = (value: string) => () => {
    started++;
    return new Promise<string>((done) => gates.push(() => done(value)));
  };
  const all = settleConcurrently([read("a"), read("b"), read("c")]);
  assertEquals(started, 3);
  for (const open of gates.reverse()) open();
  assertEquals(await all, ["a", "b", "c"]);
});

Deno.test("settleConcurrently: the first failure aborts the others, and is thrown only once all have settled", async () => {
  const log: string[] = [];
  const failure = new Error("unreachable");
  const error = await assertRejects(() =>
    settleConcurrently<string>([
      untilAborted(log, "a"),
      async () => {
        await Promise.resolve();
        log.push("b failed");
        throw failure;
      },
      untilAborted(log, "c"),
    ])
  );
  assertEquals(error, failure);
  assertEquals(log, ["b failed", "a aborted", "c aborted"]);
});

Deno.test("settleConcurrently: a later failure never replaces the first", async () => {
  const first = new Error("first");
  const error = await assertRejects(() =>
    settleConcurrently<string>([
      () => Promise.reject(first),
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new Error("second")),
            { once: true },
          )
        ),
    ])
  );
  assertEquals(error, first);
});

Deno.test("settleConcurrently: an outer abort reaches every read", async () => {
  const log: string[] = [];
  const outer = new AbortController();
  const all = settleConcurrently(
    [untilAborted(log, "a"), untilAborted(log, "b")],
    outer.signal,
  );
  const reason = new Error("stop");
  outer.abort(reason);
  assertEquals(await all.catch((error) => error), reason);
  assertEquals(log.sort(), ["a aborted", "b aborted"]);
});
