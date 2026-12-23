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
import type { RunModelResult } from "../domain/models/model.ts";
import { DispatchNestedRuns } from "./dispatch_nested_runs.ts";

const REQUEST = { definition: "ledger", method: "record" };
const OK: RunModelResult = { ok: true, resources: [] };
const live = () => new AbortController().signal;

Deno.test("DispatchNestedRuns: records the write before the run starts", async () => {
  const order: string[] = [];
  const runs = new DispatchNestedRuns(() => {
    order.push("run");
    return Promise.resolve(OK);
  }, () => {
    order.push("write");
    return Promise.resolve();
  });
  assertEquals(await runs.start(REQUEST, live()), OK);
  assertEquals(order, ["write", "run"]);
});

Deno.test("DispatchNestedRuns: end waits for a started run and refuses later ones", async () => {
  const release = Promise.withResolvers<RunModelResult>();
  let ended = false;
  const runs = new DispatchNestedRuns(
    () => release.promise,
    () => Promise.resolve(),
  );
  const started = runs.start(REQUEST, live());
  const end = runs.end(false).then(() => ended = true);
  const late = await runs.start(REQUEST, live());
  assertEquals(late.ok, false);
  assertEquals(ended, false);
  release.resolve(OK);
  await end;
  assertEquals(await started, OK);
});

Deno.test("DispatchNestedRuns: cancelling end aborts a started run and never starts one still being recorded", async () => {
  const recorded = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  let writes = 0;
  const runs = new DispatchNestedRuns((_options, signal) => {
    signals.push(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason))
    );
  }, () => writes++ === 0 ? Promise.resolve() : recorded.promise);
  const first = runs.start(REQUEST, live()).catch(() => "aborted");
  const second = runs.start(REQUEST, live());
  await Promise.resolve();
  await Promise.resolve();
  const end = runs.end(true);
  recorded.resolve();
  await end;
  assertEquals(await first, "aborted");
  assertEquals((await second).ok, false);
  assertEquals(signals.length, 1);
});
