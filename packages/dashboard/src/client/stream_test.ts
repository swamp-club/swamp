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
import {
  createFollowTable,
  detachFrame,
  FOLLOW_CLOSED_MESSAGE,
  FOLLOW_NOT_CONNECTED_MESSAGE,
  type FollowHandlers,
  RequestError,
  requestErrorInfo,
  settleDetached,
  settleFollow,
  settleRequest,
} from "./stream.ts";

Deno.test("settleRequest: resolves on a payload and rejects on an error", () => {
  assertEquals(
    settleRequest({
      type: "workflow.approve",
      id: "r1",
      payload: { data: {} },
    }),
    { kind: "resolve", value: { data: {} }, detach: false },
  );
  assertEquals(
    settleRequest({
      type: "error",
      id: "r1",
      error: { code: "unauthorized", message: "no" },
    }),
    { kind: "reject", message: "no", code: "unauthorized" },
  );
  assertEquals(settleRequest({ type: "event", id: "r1", event: {} }), {
    kind: "ignore",
  });
});

Deno.test("settleDetached: resolves on the first event and asks to detach", () => {
  assertEquals(
    settleDetached({ type: "event", id: "r1", event: { kind: "started" } }),
    { kind: "resolve", value: undefined, detach: true },
  );
});

Deno.test("settleDetached: resolves on done without detaching", () => {
  assertEquals(settleDetached({ type: "done", id: "r1" }), {
    kind: "resolve",
    value: undefined,
    detach: false,
  });
});

Deno.test("settleDetached: rejects on an error frame", () => {
  assertEquals(
    settleDetached({
      type: "error",
      id: "r1",
      error: { code: "workflow_resume_failed", message: "not suspended" },
    }),
    {
      kind: "reject",
      message: "not suspended",
      code: "workflow_resume_failed",
    },
  );
});

Deno.test("detachFrame: cancels by request id, never by run id", () => {
  // A cancel carrying a run id would cancel the run itself.
  assertEquals(detachFrame("request-7"), { type: "cancel", id: "request-7" });
});

Deno.test("settleRequest: keeps the error code and details", () => {
  assertEquals(
    settleRequest({
      type: "error",
      id: "r1",
      error: {
        code: "data_get_failed",
        message: "Data not found",
        details: { reason: "not_found", entityType: "Data" },
      },
    }),
    {
      kind: "reject",
      message: "Data not found",
      code: "data_get_failed",
      details: { reason: "not_found", entityType: "Data" },
    },
  );
});

Deno.test("requestErrorInfo: reads code, reason and entity type", () => {
  const error = new RequestError("gone", "data_get_failed", {
    reason: "not_found",
    entityType: "Data",
  });
  assertEquals(requestErrorInfo(error), {
    code: "data_get_failed",
    reason: "not_found",
    entityType: "Data",
  });
});

Deno.test("requestErrorInfo: ignores malformed details", () => {
  const error = new RequestError("no", "unauthorized", {
    reason: 7,
    entityType: null,
  });
  assertEquals(requestErrorInfo(error), { code: "unauthorized" });
  assertEquals(
    requestErrorInfo(new RequestError("no", "unauthorized", "text")),
    { code: "unauthorized" },
  );
});

Deno.test("requestErrorInfo: returns null for other errors", () => {
  assertEquals(requestErrorInfo(new Error("WebSocket closed")), null);
});

Deno.test("settleFollow: a payload is the next reply and an error ends it", () => {
  assertEquals(
    settleFollow({ type: "workspace.log", id: "f1", payload: { data: {} } }),
    { kind: "next", value: { data: {} } },
  );
  assertEquals(
    settleFollow({
      type: "error",
      id: "f1",
      error: {
        code: "log_follow_ended",
        message: "gone",
        details: { reason: "deleted" },
      },
    }),
    {
      kind: "end",
      message: "gone",
      code: "log_follow_ended",
      details: { reason: "deleted" },
    },
  );
  assertEquals(settleFollow({ type: "done", id: "f1" }), { kind: "ignore" });
});

function recorder() {
  const replies: unknown[] = [];
  const ends: Error[] = [];
  const handlers: FollowHandlers = {
    onReply: (payload) => replies.push(payload),
    onEnd: (error) => ends.push(error),
  };
  return { replies, ends, handlers };
}

function table(open = true) {
  const sent: unknown[] = [];
  const follows = createFollowTable((frame) => {
    if (!open) return false;
    sent.push(frame);
    return true;
  });
  return { sent, follows };
}

const LOG_REQUEST = {
  type: "workspace.log",
  id: "f1",
  payload: { name: "edge-dns", follow: true },
};

Deno.test("createFollowTable: open sends the request and passes every payload to its follow", () => {
  const { sent, follows } = table();
  const follow = recorder();
  follows.open(LOG_REQUEST, follow.handlers);
  assertEquals(sent, [LOG_REQUEST]);
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 1 }), true);
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 2 }), true);
  assertEquals(follows.dispatch({ type: "x", id: "other", payload: 3 }), false);
  assertEquals(follow.replies, [1, 2]);
  assertEquals(follow.ends, []);
});

Deno.test("createFollowTable: a socket that is not open ends the follow at once and holds nothing", () => {
  const { sent, follows } = table(false);
  const follow = recorder();
  const stop = follows.open(LOG_REQUEST, follow.handlers);
  assertEquals(follow.ends.map((e) => e.message), [
    FOLLOW_NOT_CONNECTED_MESSAGE,
  ]);
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 1 }), false);
  stop();
  follows.closeAll();
  assertEquals(sent, []);
  assertEquals(follow.ends.length, 1);
});

Deno.test("createFollowTable: a send that throws ends the follow and holds nothing", () => {
  const follows = createFollowTable(() => {
    throw new Error("send failed");
  });
  const follow = recorder();
  const stop = follows.open(LOG_REQUEST, follow.handlers);
  assertEquals(follow.ends.map((e) => e.message), [
    FOLLOW_NOT_CONNECTED_MESSAGE,
  ]);
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 1 }), false);
  stop();
  follows.closeAll();
  assertEquals(follow.ends.length, 1);
});

Deno.test("createFollowTable: an error frame ends the follow once, and a later stop sends no cancel", () => {
  const { sent, follows } = table();
  const follow = recorder();
  const stop = follows.open(LOG_REQUEST, follow.handlers);
  follows.dispatch({
    type: "error",
    id: "f1",
    error: {
      code: "log_follow_ended",
      message: "lagged",
      details: { reason: "lagged" },
    },
  });
  assertEquals(follow.ends.length, 1);
  const error = follow.ends[0];
  assertEquals(error instanceof RequestError, true);
  assertEquals(requestErrorInfo(error), {
    code: "log_follow_ended",
    reason: "lagged",
  });
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 1 }), false);
  stop();
  assertEquals(sent, [LOG_REQUEST]);
  assertEquals(follow.replies, []);
});

Deno.test("createFollowTable: stop cancels once and drops later frames", () => {
  const { sent, follows } = table();
  const follow = recorder();
  const stop = follows.open(LOG_REQUEST, follow.handlers);
  stop();
  stop();
  assertEquals(sent, [LOG_REQUEST, detachFrame("f1")]);
  assertEquals(follows.dispatch({ type: "x", id: "f1", payload: 1 }), false);
  assertEquals(follow.replies, []);
  assertEquals(follow.ends, []);
});

Deno.test("createFollowTable: closeAll ends every follow once with a closed error", () => {
  const { sent, follows } = table();
  const first = recorder();
  const second = recorder();
  const stop = follows.open(LOG_REQUEST, first.handlers);
  follows.open({ ...LOG_REQUEST, id: "f2" }, second.handlers);
  follows.closeAll();
  follows.closeAll();
  for (const follow of [first, second]) {
    assertEquals(follow.ends.map((e) => e.message), [FOLLOW_CLOSED_MESSAGE]);
    assertEquals(follow.ends[0] instanceof RequestError, false);
  }
  stop();
  assertEquals(sent.length, 2);
});
