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

import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  type ConsoleWorkspace,
  pendingChange,
} from "./host_console_workspaces.ts";
import { CONSOLE_SETTLE_LIMIT_MS } from "./root_workspace_reader.ts";
import type { WorkspaceAction } from "./workspace_actions.ts";
import {
  type ActionMessage,
  followAction,
  observeList,
  withAccepted,
  withMessages,
} from "./workspace_progress.ts";

function ws(fields: Partial<ConsoleWorkspace> = {}): ConsoleWorkspace {
  return {
    name: "lab",
    address: null,
    wanted: "active",
    state: "ready",
    restarts: 0,
    reason: null,
    whose: "host",
    heldBy: "background",
    changedAt: "2026-11-17T10:00:00.000Z",
    observedAt: null,
    retryAt: null,
    authMode: null,
    approvalExpiresAt: null,
    allowed: null,
    ...fields,
  };
}

type Fields = Partial<ConsoleWorkspace> | null;

const listOf = (fields: Fields) => fields === null ? [] : [ws(fields)];

/** every message an action gives over the lists read after it, one second apart */
function told(
  action: WorkspaceAction,
  before: Fields,
  lists: readonly Fields[],
  stepMs = 1_000,
): string[] {
  let followed = followAction({}, { action, name: "lab" }, listOf(before), 0);
  const messages: string[] = [];
  lists.forEach((fields, i) => {
    const next = observeList(followed, listOf(fields), (i + 1) * stepMs);
    followed = next.followed;
    messages.push(...next.messages.map((m) => `${m.tone}: ${m.text}`));
  });
  return messages;
}

const SUSPENDING: Fields = { wanted: "suspended" };

Deno.test("observeList: each action ends in one message", () => {
  assertEquals(
    told("suspend", {}, [
      SUSPENDING,
      { wanted: "suspended", state: "stopped" },
      { wanted: "suspended", state: "stopped" },
    ]),
    ["done: suspended"],
  );
  assertEquals(
    told("resume", { wanted: "suspended", state: "stopped" }, [
      { state: "stopped" },
      { state: "starting" },
      { state: "ready" },
    ]),
    ["done: is ready"],
  );
  assertEquals(
    told("keep-running", { heldBy: "terminal" }, [{ heldBy: "terminal" }, {}]),
    ["done: keeps running in the background"],
  );
  assertEquals(
    told("delete", {}, [{ wanted: "deleted" }, null]),
    ["done: deleted"],
  );
});

Deno.test("observeList: a failure says whether it is the first", () => {
  assertEquals(
    told("resume", { state: "failed" }, [
      { state: "failed" },
      { state: "starting" },
      { state: "failed" },
    ]),
    ["problem: failed again"],
  );
  assertEquals(
    told("resume", { state: "stopped" }, [
      { state: "starting" },
      { state: "failed" },
    ]),
    ["problem: failed"],
  );
});

Deno.test("observeList: a resume that failed again between two reads is told by the host's newer status write", () => {
  const failed = (observedAt: string): Fields => ({
    state: "failed",
    observedAt,
  });
  const before = failed("2026-11-17T10:00:00.000Z");
  assertEquals(told("resume", before, [before]), []);
  assertEquals(
    told("resume", before, [before, failed("2026-11-17T10:00:20.000Z")]),
    ["problem: failed again"],
  );
  // written again by a host that has not acted on the resume yet
  assertEquals(
    told("resume", before, [{
      ...failed("2026-11-17T10:00:05.000Z"),
      changedAt: "2026-11-17T10:00:10.000Z",
    }]),
    [],
  );
});

Deno.test("observeList: a suspend that lands on a workspace that has just failed ends at once, not as overdue", () => {
  assertEquals(
    told("suspend", { state: "backoff" }, [
      { state: "failed" },
      { state: "failed", wanted: "suspended" },
    ]),
    ["problem: had already failed when suspended"],
  );
});

Deno.test("observeList: an action past the limit is told once, and its end is still told after", () => {
  const lists: Fields[] = [
    SUSPENDING,
    SUSPENDING,
    SUSPENDING,
    { wanted: "suspended", state: "stopped" },
  ];
  assertEquals(told("suspend", {}, lists, CONSOLE_SETTLE_LIMIT_MS / 2), [
    "problem: has still not stopped",
    "done: suspended",
  ]);
  assertEquals(
    told("resume", { state: "stopped", wanted: "suspended" }, [
      { state: "stopped", reason: "The host reported a problem with it." },
    ], CONSOLE_SETTLE_LIMIT_MS),
    ["problem: is still not ready: Refused"],
  );
});

Deno.test("observeList: a tab hidden past the limit hears only how it ended", () => {
  assertEquals(
    told("suspend", {}, [
      { wanted: "suspended", state: "stopped" },
    ], CONSOLE_SETTLE_LIMIT_MS * 3),
    ["done: suspended"],
  );
});

Deno.test("observeList: one list older than the action changes nothing, and a change by someone else ends it without a word", () => {
  assertEquals(
    told("suspend", {}, [
      {},
      SUSPENDING,
      { wanted: "suspended", state: "stopped" },
    ]),
    ["done: suspended"],
  );
  const stopped: Fields = { wanted: "suspended", state: "stopped" };
  assertEquals(told("suspend", {}, [SUSPENDING, {}, stopped]), []);
  // changed back between two reads, so no list ever showed it
  assertEquals(told("suspend", {}, [{}, {}, stopped]), []);
  assertEquals(told("suspend", {}, [SUSPENDING, null]), []);
});

Deno.test("observeList: several actions are followed at once, and a delete names what it removed", () => {
  const before = [ws({ name: "a" }), ws({ name: "b" })];
  let followed = followAction({}, { action: "delete", name: "b" }, before, 0);
  followed = followAction(
    followed,
    { action: "suspend", name: "a" },
    before,
    0,
  );
  const first = observeList(followed, [
    ws({ name: "a", wanted: "suspended" }),
  ], 1_000);
  assertEquals(first.deleted, ["b"]);
  assertEquals(first.messages.map((m) => m.name), ["b"]);
  assertEquals(Object.keys(first.followed), ["a"]);
  const second = observeList(first.followed, [
    ws({ name: "a", wanted: "suspended", state: "stopped" }),
  ], 2_000);
  assertEquals(second.messages.map((m) => m.name), ["a"]);
  assertEquals(second.deleted, []);
  assertEquals(second.followed, {});
});

Deno.test("withAccepted: an accepted suspend or delete is pending before any list shows it, and gives way to one that does", () => {
  const list = [ws(), ws({ name: "constructor" })];
  for (const action of ["suspend", "delete"] as const) {
    const followed = followAction({}, { action, name: "lab" }, list, 5_000);
    const [lab, other] = withAccepted(list, followed);
    assertEquals(
      pendingChange(lab),
      action === "suspend" ? "suspending" : "removing",
    );
    assertEquals(lab.changedAt, new Date(5_000).toISOString());
    assertStrictEquals(other, list[1]);
    // still pending through one list older than the action
    const stale = observeList(followed, list, 6_000).followed;
    assertEquals(pendingChange(withAccepted(list, stale)[0]) !== null, true);
    assertStrictEquals(
      withAccepted(list, observeList(stale, list, 7_000).followed),
      list,
    );
  }
  const resumed = followAction({}, { action: "resume", name: "lab" }, list, 0);
  assertStrictEquals(withAccepted(list, resumed), list);
});

Deno.test("withMessages: a workspace's newest message takes the place of its older one", () => {
  const message = (name: string, text: string): ActionMessage => ({
    name,
    tone: "done",
    text,
  });
  const was = [message("a", "one"), message("b", "one")];
  assertStrictEquals(withMessages(was, []), was);
  assertEquals(withMessages(was, [message("a", "two")]), [
    message("b", "one"),
    message("a", "two"),
  ]);
});

Deno.test("observeList: a resume that waits on an approval is not overdue, and its limit starts again once approved", () => {
  const waiting: Fields = {
    state: "starting",
    approvalExpiresAt: "2026-11-17T10:15:00.000Z",
  };
  const before: Fields = { state: "stopped", wanted: "suspended" };
  const half = CONSOLE_SETTLE_LIMIT_MS / 2;
  assertEquals(
    told("resume", before, [
      waiting,
      waiting,
      waiting,
      waiting,
      { state: "starting" },
      { state: "ready" },
    ], half),
    ["done: is ready"],
  );
  assertEquals(
    told("resume", before, [
      waiting,
      waiting,
      waiting,
      { state: "starting" },
      { state: "starting" },
    ], half),
    ["problem: is still not ready: Starting"],
  );
});

Deno.test("observeList: a suspend the host does not act on is overdue even while an approval waits", () => {
  const waiting: Fields = {
    state: "starting",
    approvalExpiresAt: "2026-11-17T10:15:00.000Z",
  };
  const stuck: Fields = { ...waiting, wanted: "suspended" };
  assertEquals(
    told(
      "suspend",
      waiting,
      [stuck, stuck, stuck],
      CONSOLE_SETTLE_LIMIT_MS / 2,
    ),
    ["problem: has still not stopped"],
  );
});
