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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import type { EventSourceBuild } from "./event_source_builder.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";
import {
  EventSourceHost,
  type EventSourceHostDeps,
} from "./event_source_host.ts";
import {
  HandSource,
  refusedWith,
  ScriptedSender,
  SkippingClock,
  sourceEntry,
} from "./event_source_test_helpers.ts";

function fixture(
  entries: readonly EventSourceConfigEntry[],
  overrides: Partial<EventSourceHostDeps> = {},
  deaf = false,
) {
  const made: { entry: EventSourceConfigEntry; source: HandSource }[] = [];
  const state = { code: (() => {}) as unknown };
  const host = new EventSourceHost(entries, {
    place: () => ({ kind: "serve" }),
    build: (entry): Promise<EventSourceBuild> => {
      const source = new HandSource({ deaf });
      made.push({ entry, source });
      return Promise.resolve({
        kind: "built",
        built: {
          source,
          code: state.code,
          untrustedCollective: () => undefined,
          shownError: () => "x",
        },
      });
    },
    leads: () => true,
    typesSettled: () => true,
    currentCode: () => Promise.resolve(state.code),
    sender: new ScriptedSender(),
    evaluate: vaultlessRefusingEvaluate(),
    publisher: () => Promise.resolve(undefined),
    foreseenRefusal: () => Promise.resolve(undefined),
    clock: new SkippingClock(),
    onNotice: () => {},
    ...overrides,
  });
  const running = () =>
    made.filter(({ source }) => source.running).map(({ entry }) => entry.name);
  return { host, made, state, running };
}

const A = sourceEntry({ name: "a" });
const B = sourceEntry({ name: "b" });
const C = sourceEntry({ name: "c" });

Deno.test("EventSourceHost: builds nothing until this instance leads, a reload included", async () => {
  const f = fixture([A]);
  assertEquals(f.host.status().map((s) => s.state), ["standby"]);
  assertEquals(await f.host.reconcile([A, B]), { active: 2, warnings: [] });
  assertEquals(f.made.length, 0);
  f.host.lead();
  await f.host.reconcile([A, B]);
  assertEquals(f.running().sort(), ["a", "b"]);
  await f.host.stop();
  assertEquals(f.running(), []);
});

Deno.test("EventSourceHost.reconcile: touches only sources that were added, removed or changed", async () => {
  const f = fixture([A, B]);
  f.host.lead();
  await f.host.reconcile([A, B]);
  const before = f.made.length;
  assertEquals(before, 2);

  const changed = { ...B, config: { topic: "new" } };
  assertEquals(await f.host.reconcile([A, changed, C]), {
    active: 3,
    warnings: [],
  });
  assertEquals(
    f.made.slice(before).map((m) => m.entry)
      .toSorted((x, y) => x.name.localeCompare(y.name)),
    [changed, C],
  );
  assertEquals(f.running().sort(), ["a", "b", "c"]);

  assertEquals(await f.host.reconcile([C]), { active: 1, warnings: [] });
  assertEquals(f.running(), ["c"]);
  assertEquals(f.host.status().map((s) => s.name), ["c"]);
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: new extension code restarts the source, the same code does not", async () => {
  const f = fixture([A]);
  f.host.lead();
  await f.host.reconcile([A]);
  await f.host.reconcile([A]);
  assertEquals(f.made.length, 1);
  f.state.code = () => {};
  await f.host.reconcile([A]);
  assertEquals(f.made.length, 2);
  assertEquals(f.running(), ["a"]);
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: starts a stopped source again though nothing about it changed", async () => {
  const f = fixture([A], {
    sender: new ScriptedSender(refusedWith("forbidden"), {
      outcome: "accepted",
    }),
  });
  f.host.lead();
  await f.host.reconcile([A]);
  await assertRejects(() => f.made[0].source.emit());
  assertEquals(f.host.status()[0].state, "stopped");
  assertEquals(await f.host.reconcile([A]), { active: 1, warnings: [] });
  await f.made[1].source.emit();
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: reports a source that cannot start", async () => {
  const f = fixture([], {
    build: () =>
      Promise.resolve({ kind: "operator", message: "not installed" }),
  });
  f.host.lead();
  assertEquals(await f.host.reconcile([A]), {
    active: 0,
    warnings: ["Event source a is stopped: not installed"],
  });
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: a source without a worker is a warning and not in force", async () => {
  const { host } = fixture([A], {
    place: ({ name }) =>
      name === "b"
        ? { kind: "waiting", waitingFor: "a worker at site 7" }
        : { kind: "serve" },
  });
  host.lead();
  const result = await host.reconcile([A, B]);
  assertEquals(result, {
    active: 1,
    warnings: [
      "Event source b does not run yet: it waits for a worker at site 7",
    ],
  });
  await host.stop();
});

Deno.test("EventSourceHost.reconcile: another placement starts the source again", async () => {
  const { host, made, running } = fixture([A]);
  host.lead();
  await waitFor(() => running().length === 1, "it runs");
  await host.reconcile([{ ...A, target: "plant-7" }]);
  assertEquals(made.map(({ entry }) => entry.target), [undefined, "plant-7"]);
  assertEquals(running(), ["a"]);
  await host.stop();
});

Deno.test("EventSourceHost.reconcile: a running source whose next event would be refused is a warning and not in force, until it is put right", async () => {
  let reason: string | undefined = "no grant";
  const f = fixture([A, B], {
    foreseenRefusal: ({ name }) =>
      Promise.resolve(name === "a" ? reason : undefined),
  });
  f.host.lead();
  const refused = {
    active: 1,
    warnings: ["Event source a stops at its next event: no grant"],
  };
  assertEquals(await f.host.reconcile([A, B]), refused);
  assertEquals(await f.host.reconcile([A, B]), refused);
  assertEquals(f.running().sort(), ["a", "b"]);
  reason = undefined;
  assertEquals(await f.host.reconcile([A, B]), { active: 2, warnings: [] });
  assertEquals(f.made.length, 2);
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: counts none in force after the last source is removed, and gives no count where there never was one", async () => {
  const f = fixture([A]);
  f.host.lead();
  assertEquals(await f.host.reconcile([]), { active: 0, warnings: [] });
  assertEquals(await f.host.reconcile([]), { warnings: [] });
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: code that will not return holds up its own replacement only, which follows once it has", async () => {
  const f = fixture([A], { waitMs: 20 }, true);
  f.host.lead();
  await f.host.reconcile([A]);
  const changed = { ...A, config: { n: 1 } };
  const result = await f.host.reconcile([changed, B]);
  assertEquals(result.warnings.length, 1);
  assert(result.warnings[0].includes("did not stop within"));
  assertEquals(f.host.status().find((s) => s.name === "a")?.state, "stopping");
  assertEquals(f.running().sort(), ["a", "b"]);
  assertEquals(f.made.filter((m) => m.entry.name === "a").length, 1);

  // the entry wanted last is the one that starts
  const latest = { ...A, config: { n: 2 } };
  await f.host.reconcile([latest, B]);
  f.made[0].source.finish();
  const replacement = await f.host.reconcile([latest, B]);
  assertEquals(replacement.warnings, []);
  assertEquals(
    f.made.filter((m) => m.entry.name === "a").map((m) => m.entry),
    [A, latest],
  );
  for (const { source } of f.made) source.finish();
  await f.host.stop();
});

Deno.test("EventSourceHost.reconcile: a source added back while its removal ends is still one the host can stop", async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<unknown>();
  let held = false;
  const f = fixture([A], {
    waitMs: 20,
    currentCode: () => {
      if (!held) return Promise.resolve(undefined);
      asked.resolve();
      return answer.promise;
    },
  }, true);
  f.host.lead();
  await waitFor(() => f.running().length === 1, "the source runs");
  await f.host.reconcile([]);
  held = true;
  const added = f.host.reconcile([A]);
  await asked.promise;
  f.made[0].source.finish();
  await waitFor(() => f.host.status().length === 0, "the removal ends");
  answer.resolve(undefined);
  assertEquals(await added, { active: 1, warnings: [] });
  assertEquals(f.host.status().map((s) => s.name), ["a"]);
  assertEquals(f.made.length, 2);
  const stopped = f.host.stop();
  await assertRejects(() => f.made[1].source.emit());
  f.made[1].source.finish();
  await stopped;
});

Deno.test("EventSourceHost.stop: waits a bounded time and starts nothing afterwards", async () => {
  const f = fixture([A, B], { waitMs: 20 }, true);
  f.host.lead();
  await f.host.reconcile([A, B]);
  await f.host.stop();
  await assertRejects(() => f.made[0].source.emit());
  f.host.lead();
  assertEquals(await f.host.reconcile([C]), { active: 0, warnings: [] });
  assertEquals(f.made.length, 2);
  for (const { source } of f.made) source.finish();
});
