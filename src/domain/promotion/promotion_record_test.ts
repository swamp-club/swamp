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

import { assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../errors.ts";
import { ItemDigest } from "./item_digest.ts";
import {
  PromotionRecord,
  type PromotionRecordData,
  promotionRecordKey,
} from "./promotion_record.ts";

const START = {
  workspace: "edge-dns",
  serverAddress: "https://serve.acme.internal",
  repoId: "repo-1",
  serverName: "edge",
};
const DIGEST = ItemDigest.parse("a".repeat(64));

Deno.test("PromotionRecord.start: is empty and keeps its fields", () => {
  const record = PromotionRecord.start(START);
  assertEquals(record.toData(), { ...START, sent: [], pendingPauses: [] });
});

Deno.test("promotionRecordKey: one server has one key, without credentials", () => {
  for (
    const address of [
      "https://serve.acme.internal/",
      "wss://serve.acme.internal:443",
      "https://USER:secret@Serve.Acme.Internal?token=secret#secret",
    ]
  ) {
    assertEquals(promotionRecordKey("edge-dns", address), {
      workspace: "edge-dns",
      serverAddress: "https://serve.acme.internal",
    });
  }
});

Deno.test("promotionRecordKey: refuses an address that names no server without repeating it", () => {
  for (const address of ["", "secret", "ftp://user:secret@host"]) {
    const error = assertThrows(
      () => promotionRecordKey("edge-dns", address),
      UserError,
    );
    assertEquals(error.message.includes("secret"), false);
  }
});

Deno.test("PromotionRecord.start: refuses a bad workspace name, name on the server or repoId", () => {
  for (
    const bad of [
      { workspace: "Edge DNS" },
      { serverName: "" },
      { repoId: " " },
    ]
  ) {
    assertThrows(() => PromotionRecord.start({ ...START, ...bad }), UserError);
  }
});

Deno.test("PromotionRecord: a record of another repo is not used, and says so", () => {
  const record = PromotionRecord.start(START);
  assertEquals(record.readFor("repo-1"), { kind: "found", record });
  assertEquals(record.readFor("repo-2"), { kind: "other_repo" });
  record.requireRepo("repo-1");
  const error = assertThrows(() => record.requireRepo("repo-2"), UserError);
  assertEquals(error.code, "promotion_record_other_repo");
});

Deno.test("PromotionRecord: a stale settle keeps the pause, and a drop by name removes it", () => {
  const record = PromotionRecord.start(START);
  const first = { workflow: "nightly", serverWorkflowId: "w1" };
  const second = { workflow: "nightly", serverWorkflowId: "w2" };
  record.addPendingPause(first);
  record.addPendingPause(second);
  assertEquals(record.pendingPauses, [second]);
  assertEquals(record.settlePendingPause(first), false);
  assertEquals(record.pendingPauses, [second]);
  assertEquals(record.dropPendingPause("nightly"), true);
  assertEquals(record.dropPendingPause("nightly"), false);
  assertEquals(record.pendingPauses, []);
});

Deno.test("PromotionRecord: a name an object would inherit is kept like any other", () => {
  const record = PromotionRecord.start(START);
  const pause = { workflow: "__proto__", serverWorkflowId: "w1" };
  record.setSent({ kind: "workflow", name: "__proto__" }, DIGEST);
  record.addPendingPause(pause);
  const read = PromotionRecord.fromData(
    JSON.parse(JSON.stringify(record.toData())),
  );
  assertEquals([...read.sent], [["workflow:__proto__", DIGEST]]);
  assertEquals(read.pendingPauses, [pause]);
});

Deno.test("PromotionRecord.fromData: refuses what no record holds", () => {
  const item = { kind: "vault" as const, name: "v", digest: DIGEST.value };
  const pause = { workflow: "nightly", serverWorkflowId: "w1" };
  const bad: Record<string, unknown>[] = [
    { sent: [item, { ...item, digest: "b".repeat(64) }] },
    { sent: [{ ...item, kind: "data" }] },
    { sent: [{ ...item, name: "" }] },
    { sent: [{ ...item, digest: "A".repeat(64) }] },
    { pendingPauses: [pause, { ...pause, serverWorkflowId: "w2" }] },
    { pendingPauses: [{ ...pause, workflow: "" }] },
    { pendingPauses: [{ ...pause, serverWorkflowId: "" }] },
  ];
  for (const fields of bad) {
    assertThrows(
      () =>
        PromotionRecord.fromData(
          {
            ...START,
            sent: [],
            pendingPauses: [],
            ...fields,
          } as PromotionRecordData,
        ),
      UserError,
    );
  }
});

Deno.test("PromotionRecord.carryPendingPauses: takes the pauses of a record for the same server workspace, keeping its own", () => {
  const replaced = PromotionRecord.start({ ...START, repoId: "repo-0" });
  replaced.addPendingPause({ workflow: "nightly", serverWorkflowId: "w1" });
  replaced.addPendingPause({ workflow: "hourly", serverWorkflowId: "w2" });
  const record = PromotionRecord.start(START);
  record.addPendingPause({ workflow: "hourly", serverWorkflowId: "w3" });
  assertEquals(record.carryPendingPauses(replaced), [
    { workflow: "nightly", serverWorkflowId: "w1" },
  ]);
  assertEquals(record.pendingPauses, [
    { workflow: "hourly", serverWorkflowId: "w3" },
    { workflow: "nightly", serverWorkflowId: "w1" },
  ]);

  const elsewhere = PromotionRecord.start({ ...START, serverName: "other" });
  assertEquals(elsewhere.carryPendingPauses(replaced), []);
  assertEquals(elsewhere.pendingPauses, []);
});

Deno.test("PromotionRecord.isUntouchedStart: the same server workspace and repo, nothing sent, and the pauses it started with", () => {
  const pause = { workflow: "nightly", serverWorkflowId: "w1" };
  const started = PromotionRecord.start(START);
  started.addPendingPause(pause);
  const copy = () => PromotionRecord.fromData(started.toData());
  assertEquals(copy().isUntouchedStart(started), true);
  const sent = copy();
  sent.setSent(
    { kind: "workflow", name: "nightly" },
    ItemDigest.parse("a".repeat(64)),
  );
  assertEquals(sent.isUntouchedStart(started), false);
  const settled = copy();
  settled.settlePendingPause(pause);
  assertEquals(settled.isUntouchedStart(started), false);
  const replaced = copy();
  replaced.addPendingPause({ workflow: "nightly", serverWorkflowId: "w2" });
  assertEquals(replaced.isUntouchedStart(started), false);
  for (
    const other of [
      PromotionRecord.start({ ...START, serverName: "other" }),
      PromotionRecord.start({ ...START, repoId: "repo-2" }),
    ]
  ) {
    other.addPendingPause(pause);
    assertEquals(other.isUntouchedStart(started), false);
  }
});
