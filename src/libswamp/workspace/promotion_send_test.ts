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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { ItemDigest } from "../../domain/promotion/item_digest.ts";
import type { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import { drawPromotionPlan } from "../../domain/promotion/promotion_plan.ts";
import type { PromotionRecord } from "../../domain/promotion/promotion_record.ts";
import { settlePendingPauses } from "./promotion_pauses.ts";
import { type PromotionSendInput, sendPromotion } from "./promotion_send.ts";
import { readPromotionServer } from "./read_promotion_server.ts";
import {
  behavior,
  extension,
  type Failure,
  FakePromotionServer,
  recordWriter,
  startedRecord,
  vault,
  workflow,
} from "./promotion_test_helpers.ts";

interface Options {
  readonly send?: readonly string[];
  readonly dependencies?: ReadonlyMap<string, readonly string[]>;
  readonly channels?: ReadonlyMap<string, string>;
  /** the record began with this promote */
  readonly begins?: boolean;
  readonly recordFails?: () => boolean;
  /** between the plan and the first request of the send */
  readonly between?: () => void;
}

async function draw(
  server: FakePromotionServer,
  record: PromotionRecord,
  items: readonly PromotionItem[],
  { send = [], dependencies = new Map() }: Options,
) {
  const onServer = await readPromotionServer(
    server,
    new Set([...items.map(({ key }) => key), ...record.sent.keys()]),
  );
  return drawPromotionPlan({
    local: { items, held: new Map(), dependencies },
    sent: record.sent,
    server: { items: onServer.items, unreadable: new Set() },
    send: new Set(send),
  });
}

async function promote(
  server: FakePromotionServer,
  record: PromotionRecord,
  items: readonly PromotionItem[],
  options: Options = {},
) {
  const writer = recordWriter(record, options.recordFails);
  const sentBefore = options.begins ? undefined : record.sent;
  await settlePendingPauses(server, writer, record.pendingPauses, "promoted");
  const plan = await draw(server, record, items, options);
  assertEquals(plan.refusedSends, []);
  options.between?.();
  server.calls.length = 0;
  const input: PromotionSendInput = {
    server,
    record: writer,
    plan,
    items,
    channels: options.channels ?? new Map(),
    sentBefore,
    pauseReason: "promoted",
    reloadCommand: "swamp serve reload --server x",
  };
  return await sendPromotion(input);
}

const everything = () => [
  extension("@acme/a", "2026.01.02.1"),
  extension("@acme/b", "2026.01.02.1"),
  vault("prod"),
  behavior("dns", "new"),
  behavior("fresh", "new"),
  workflow("changed", { schedule: "0 3 * * *" }),
  workflow("nightly", { schedule: "0 4 * * *" }),
];

/** @acme/b, dns and changed are there as last sent */
function before() {
  const there = [
    extension("@acme/b", "2026.01.01.1"),
    behavior("dns", "old"),
    workflow("changed"),
  ];
  return {
    server: new FakePromotionServer(there),
    record: startedRecord(there),
  };
}

Deno.test("sendPromotion: sends each kind in order and records what landed", async () => {
  const { server, record } = before();
  const items = everything();
  const result = await promote(server, record, items);
  assertEquals(result.stopped, null);
  assertEquals(server.writes, [
    "pull @acme/a",
    "pull @acme/b",
    "reload",
    "create vault:prod",
    "edit behavior:dns",
    "create behavior:fresh",
    "edit behavior:fresh",
    "edit workflow:changed",
    "pause changed",
    "create workflow:nightly",
    "edit workflow:nightly",
    "pause nightly",
  ]);
  assertEquals(server.pulls, [
    { name: "@acme/a", version: "2026.01.02.1", force: false },
    { name: "@acme/b", version: "2026.01.02.1", force: true },
  ]);
  assertEquals(result.sent.map(({ key }) => key), items.map(({ key }) => key));
  assertEquals(
    result.sent.filter(({ schedulePaused }) => schedulePaused)
      .map(({ name }) => name),
    ["changed", "nightly"],
  );
  for (const item of items) {
    assert(record.sent.get(item.key)?.equals(ItemDigest.of(item)), item.key);
  }
  assertEquals(record.pendingPauses, []);

  const again = await promote(server, record, items);
  assertEquals([again.sent, again.stopped], [[], null]);
  assertEquals(server.writes, []);
});

// every request, done or not, and every write of the record
Deno.test("sendPromotion: one stopped at any request or record write finishes when run again, and never leaves a schedule running", async () => {
  const modes: (Failure | "record")[] = [
    "refused",
    "lost_before",
    "lost_after",
    "record",
  ];
  for (const mode of modes) {
    for (let stopAt = 0;; stopAt++) {
      const { server, record } = before();
      const items = everything();
      let count = 0;
      let armed = false;
      const now = () => count++ === stopAt;
      if (mode !== "record") {
        server.fail = () => armed && now() ? mode : undefined;
      }
      const stopped = await promote(server, record, items, {
        between: () => {
          armed = true;
        },
        recordFails: () => mode === "record" && armed && now(),
      });
      server.fail = () => undefined;
      if (stopped.stopped === null) {
        assert(stopAt > 5, `${mode} stopped at something`);
        break;
      }
      const where =
        `${mode} ${stopAt} ${stopped.stopped.key} ${stopped.stopped.step}`;
      const beforeRerun = await draw(server, record, items, {});
      const conflicts = beforeRerun.items
        .filter(({ reason }) => reason === "conflict").map(({ key }) => key);
      // only a create that stopped before its digest was recorded
      const { key, step } = stopped.stopped;
      assertEquals(
        conflicts,
        conflicts.length === 0 ? [] : [key],
        where,
      );
      if (conflicts.length > 0) {
        assert(["create", "list", "read", "record"].includes(step), where);
      }
      const finished = await promote(server, record, items, {
        send: conflicts,
      });
      assertEquals(finished.stopped, null, where);
      assertEquals(server.unloaded, false, where);
      for (const item of items) {
        assert(
          ItemDigest.of(server.get(item.key)!).equals(ItemDigest.of(item)),
          `${where}: ${item.key}`,
        );
      }
      for (const name of ["changed", "nightly"]) {
        assert(
          server.paused.has(server.idOf(`workflow:${name}`)),
          `${where}: ${name} is paused`,
        );
      }
      assertEquals(record.pendingPauses, [], where);
      const after = await promote(server, record, items);
      assertEquals([after.sent, server.writes], [[], []], where);
    }
  }
});

Deno.test("sendPromotion: says which write may have landed, and that a read did not write", async () => {
  for (
    const [call, step, mayHaveLanded] of [
      ["edit behavior:dns", "edit", true],
      ["readBehavior dns", "read", false],
      ["create vault:prod", "create", true],
    ] as const
  ) {
    const { server, record } = before();
    const result = await promote(server, record, everything(), {
      between: () => server.fail = (c) => c === call ? "refused" : undefined,
    });
    assertEquals(result.stopped?.step, step);
    assertEquals(result.stopped?.mayHaveLanded, mayHaveLanded);
    assertEquals(result.stopped?.code, "unauthorized");
    assertStringIncludes(result.stopped!.message, `no ${call}`);
  }
});

Deno.test("sendPromotion: an item that changed or went between the plan and its edit is not written", async () => {
  for (const key of ["behavior:dns", "workflow:changed"]) {
    for (const how of ["changed", "gone"] as const) {
      const { server, record } = before();
      const result = await promote(server, record, everything(), {
        between: () => {
          if (how === "gone") server.drop(key);
          else {
            server.put(
              key === "behavior:dns"
                ? behavior("dns", "theirs")
                : workflow("changed", { description: "theirs" }),
            );
          }
        },
      });
      assertEquals(result.stopped?.key, key);
      assertEquals(result.stopped?.code, "server_item_changed");
      assertEquals(server.writes.includes(`edit ${key}`), false);
    }
  }
});

Deno.test("sendPromotion: an item made there after the plan is refused by its create and not overwritten", async () => {
  const server = new FakePromotionServer();
  const result = await promote(server, startedRecord(), [
    behavior("dns", "mine"),
  ], { between: () => server.put(behavior("dns", "theirs")) });
  assertEquals(result.stopped?.step, "create");
  assertEquals(server.writes, ["create behavior:dns"]);
});

Deno.test("sendPromotion: --send of a conflict the server lacks creates it, and of one it has edits it", async () => {
  const record = startedRecord([
    behavior("gone", "old"),
    behavior("both", "old"),
  ]);
  const server = new FakePromotionServer([behavior("both", "theirs")]);
  const result = await promote(
    server,
    record,
    [behavior("gone", "new"), behavior("both", "new")],
    { send: ["behavior:gone", "behavior:both"] },
  );
  assertEquals(result.stopped, null);
  assertEquals(server.writes, [
    "edit behavior:both",
    "create behavior:gone",
    "edit behavior:gone",
  ]);
});

Deno.test("sendPromotion: in sync is recorded, and one gone on both sides is dropped", async () => {
  const same = behavior("same", "a");
  const record = startedRecord([behavior("gone", "old")]);
  await promote(new FakePromotionServer([same]), record, [same]);
  assertEquals([...record.sent.keys()], ["behavior:same"]);
});

const LATER = "2026.01.03.1";
const HERE = "2026.01.02.1";
const OLDER = "2026.01.01.1";

Deno.test("sendPromotion: an extension a pull installed is not pulled again, is upgraded, and is never downgraded", async () => {
  for (
    const [installed, pulls, newer] of [
      [HERE, ["@acme/a"], []],
      [OLDER, ["@acme/a", "@acme/b"], []],
      [LATER, ["@acme/a"], ["extension:@acme/b"]],
    ] as const
  ) {
    const server = new FakePromotionServer();
    server.alsoPulled.set("@acme/a", [["@acme/b", installed]]);
    const record = startedRecord();
    const result = await promote(server, record, [
      extension("@acme/a", HERE),
      extension("@acme/b", HERE),
    ]);
    assertEquals(result.stopped, null);
    assertEquals(server.pulls.map(({ name }) => name), [...pulls]);
    assertEquals(result.newerThere, [...newer]);
    assertEquals(
      record.sent.has("extension:@acme/b"),
      newer.length === 0,
    );
    if (installed === OLDER) assertEquals(server.pulls[1].force, true);
    if (installed === HERE) assertEquals(result.sent[1].alreadyPulled, true);
  }
});

Deno.test("sendPromotion: dependencies are pulled first, on the lockfile's channel", async () => {
  const server = new FakePromotionServer();
  const channels: (string | undefined)[] = [];
  const { pullExtension } = server;
  server.pullExtension = (pull) => {
    channels.push(pull.channel);
    return pullExtension(pull);
  };
  await promote(server, startedRecord(), [
    extension("@acme/a", HERE),
    extension("@acme/b", HERE),
  ], {
    dependencies: new Map([["@acme/a", ["@acme/b"]]]),
    channels: new Map([["@acme/b", "beta"]]),
  });
  assertEquals(server.pulls.map(({ name }) => name), ["@acme/b", "@acme/a"]);
  assertEquals(channels, ["beta", undefined]);
});

Deno.test("sendPromotion: an extension changed there after the plan stops before any pull", async () => {
  const there = extension("@acme/a", OLDER);
  const server = new FakePromotionServer([there]);
  const result = await promote(server, startedRecord([there]), [
    extension("@acme/a", HERE),
  ], { between: () => server.put(extension("@acme/a", "2026.01.01.2")) });
  assertEquals(result.stopped?.code, "server_item_changed");
  assertEquals(server.writes, []);
});

Deno.test("sendPromotion: a pull that reloaded needs no reload", async () => {
  const server = new FakePromotionServer();
  server.hotReload = true;
  const record = startedRecord();
  const result = await promote(server, record, [extension("@acme/a", HERE)]);
  assertEquals(result.stopped, null);
  assertEquals(server.writes, ["pull @acme/a"]);
  assert(record.sent.has("extension:@acme/a"));
});

Deno.test("sendPromotion: a refused reload stops with the command an admin runs, and goes on once it has run", async () => {
  const server = new FakePromotionServer();
  const record = startedRecord();
  const items = [extension("@acme/a", HERE), behavior("dns", "a")];
  server.fail = (call) => call === "reload" ? "refused" : undefined;
  const first = await promote(server, record, items);
  assertEquals(first.stopped?.step, "reload");
  assertStringIncludes(
    first.stopped!.message,
    "'swamp serve reload --server x'",
  );
  assertEquals(record.sent.size, 0);

  server.unloaded = false;
  const second = await promote(server, record, items);
  assertEquals(second.stopped, null);
  assertStringIncludes(second.reloadRefused!, "no reload");
  assertEquals(server.writes, [
    "reload",
    "create behavior:dns",
    "edit behavior:dns",
  ]);
  // what was sent is recorded, and the debt stays until a reload of a promote lands
  assertEquals([...record.sent.keys()], ["behavior:dns"]);

  server.fail = () => undefined;
  const third = await promote(server, record, items);
  assertEquals([third.reloadRefused, server.writes], [null, ["reload"]]);
  assert(record.sent.has("extension:@acme/a"));
  const fourth = await promote(server, record, items);
  assertEquals([fourth.reloadRefused, server.writes], [null, []]);
});

Deno.test("sendPromotion: an owed reload is sent with nothing else to send, and a refused one is asked again", async () => {
  const there = extension("@acme/a", HERE);
  const server = new FakePromotionServer([there]);
  const record = startedRecord();
  server.fail = (call) => call === "reload" ? "refused" : undefined;
  for (let run = 0; run < 2; run++) {
    const refused = await promote(server, record, [there]);
    assertEquals(refused.stopped, null);
    assert(refused.reloadRefused !== null);
    assertEquals(server.writes, ["reload"]);
    assertEquals(record.sent.has("extension:@acme/a"), false);
  }
  server.fail = () => undefined;
  const loaded = await promote(server, record, [there]);
  assertEquals([loaded.reloadRefused, server.writes], [null, ["reload"]]);
  assert(record.sent.has("extension:@acme/a"));
});

Deno.test("sendPromotion: an owed reload the serve answers without reloading stays owed, with a reason", async () => {
  const there = extension("@acme/a", HERE);
  const server = new FakePromotionServer([there]);
  server.reload = () => {
    server.calls.push("reload");
    return Promise.resolve({ reloaded: false, errors: [] });
  };
  const record = startedRecord();
  const result = await promote(server, record, [there]);
  assertEquals(result.reloadRefused, "it did not reload.");
  assertEquals(record.sent.has("extension:@acme/a"), false);
});

Deno.test("sendPromotion: no reload is owed by a record that begins, or for extensions already recorded", async () => {
  const there = extension("@acme/a", HERE);
  for (
    const [record, begins] of [
      [startedRecord(), true],
      [startedRecord([there]), false],
    ] as const
  ) {
    const server = new FakePromotionServer([there]);
    const result = await promote(
      server,
      record,
      [there, behavior("dns", "a")],
      { begins },
    );
    assertEquals(result.stopped, null);
    assertEquals(server.writes.includes("reload"), false);
  }
});

Deno.test("sendPromotion: a step is resolved against what this promote made", async () => {
  const server = new FakePromotionServer([]);
  const result = await promote(server, startedRecord(), [
    behavior("made", "a"),
    workflow("uses", { behavior: "made" }),
  ]);
  assertEquals(result.stopped, null);
  const read = server.calls.indexOf("readWorkflow uses");
  const listed = server.calls.lastIndexOf("listBehaviors");
  assert(listed > server.calls.indexOf("edit behavior:made"));
  assert(listed < read);
});

Deno.test("sendPromotion: a workflow whose schedule was there before is not paused", async () => {
  const there = workflow("nightly", { schedule: "0 3 * * *" });
  const server = new FakePromotionServer([there]);
  const result = await promote(server, startedRecord([there]), [
    workflow("nightly", { schedule: "0 4 * * *" }),
  ]);
  assertEquals(result.stopped, null);
  assertEquals(server.writes, ["edit workflow:nightly"]);
});

Deno.test("sendPromotion: a pending pause is written before the edit and kept when the pause fails", async () => {
  const server = new FakePromotionServer();
  const record = startedRecord();
  const pendingAt: Record<string, number> = {};
  server.before = (call) => pendingAt[call] = record.pendingPauses.length;
  server.fail = (call) => call === "pause nightly" ? "refused" : undefined;
  const items = [workflow("nightly", { schedule: "0 3 * * *" })];
  const result = await promote(server, record, items);
  assertEquals(pendingAt["edit workflow:nightly"], 1);
  assertEquals(result.stopped?.step, "pause");
  assertStringIncludes(result.stopped!.message, "may be running");
  assertEquals(result.sent.map(({ schedulePaused }) => schedulePaused), [
    false,
  ]);
  assertEquals(record.pendingPauses, [{
    workflow: "nightly",
    serverWorkflowId: server.idOf("workflow:nightly"),
  }]);
});
