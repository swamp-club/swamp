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
import { fromFileUrl } from "@std/path";

const SERVE = fromFileUrl(
  new URL("../src/cli/commands/serve.ts", import.meta.url),
);

for (
  const [service, setting] of [
    ["LifecycleTimerService", "lifecycleTimers"],
    ["LifecycleTriggerService", "lifecycleTriggers"],
  ] as const
) {
  Deno.test(`serve: ${service} is built only when merged.${setting} is on, so the off switch leaves no service to do work`, async () => {
    const source = await Deno.readTextFile(SERVE);
    const constructions = [
      ...source.matchAll(new RegExp(`new ${service}\\(`, "g")),
    ];
    assertEquals(constructions.length, 1);
    const before = source.slice(
      Math.max(0, constructions[0].index! - 200),
      constructions[0].index!,
    );
    assert(
      new RegExp(`merged\\.${setting}\\s*\\?\\s*$`).test(before),
      `the construction is the true branch of merged.${setting}`,
    );
  });
}

Deno.test("serve: event sources reach their host only through configuredEventSources, so the off switch leaves none to run", async () => {
  const wiring = fromFileUrl(
    new URL(
      "../src/serve/event_sources/event_source_wiring.ts",
      import.meta.url,
    ),
  );
  const built = await Deno.readTextFile(wiring);
  assertEquals([...built.matchAll(/new EventSourceHost\(/g)].length, 1);
  assert(
    /new EventSourceHost\(configuredEventSources\(/.test(built),
    "the host is built from configuredEventSources",
  );
  const serve = await Deno.readTextFile(SERVE);
  const reconciles = [...serve.matchAll(/eventSources\.reconcile\(/g)];
  assertEquals(reconciles.length, 1);
  assert(
    /eventSources\.reconcile\(\s*configuredEventSources\(/.test(serve),
    "a reload hands it configuredEventSources too",
  );
});
