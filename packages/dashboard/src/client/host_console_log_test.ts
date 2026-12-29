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

import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  type FollowFn,
  followWorkspaceLog,
  LOG_KEEP_CHARS,
  LOG_KEEP_LINES,
  LOG_LOADING,
  LOG_TAIL_LINES,
  logAnchorIndex,
  logCopyText,
  logEndText,
  logFollowing,
  logFollowKey,
  type LogLine,
  logRetryable,
  type LogTail,
  logTailFor,
  logText,
  nextLogTail,
  NO_LOG_FILTER,
  parseWorkspaceLogReply,
  shownLogLines,
} from "./host_console_log.ts";
import {
  FOLLOW_CLOSED_MESSAGE,
  type FollowHandlers,
  RequestError,
} from "./stream.ts";

function line(message: string) {
  return {
    time: "2026-12-17T10:00:00.000Z",
    source: "record",
    level: "info",
    message,
  };
}

function reply(
  messages: string[],
  extra: { skipped?: number; truncated?: boolean } = {},
) {
  return {
    data: {
      name: "edge-dns",
      lines: messages.map(line),
      skipped: extra.skipped ?? 0,
      truncated: extra.truncated ?? false,
      following: true,
    },
  };
}

function apply(...events: Parameters<typeof nextLogTail>[1][]): LogTail {
  return events.reduce(nextLogTail, LOG_LOADING);
}

function lines(tail: LogTail) {
  assert(tail.kind === "lines");
  return tail;
}

function failed(code: string, reason?: string) {
  return {
    type: "failed" as const,
    error: new RequestError(
      "no",
      code,
      reason === undefined ? undefined : { reason },
    ),
  };
}

Deno.test("parseWorkspaceLogReply: reads the reply and drops malformed lines", () => {
  const payload = reply(["one"]);
  (payload.data.lines as unknown[]).push({ time: 1 }, null);
  assertEquals(parseWorkspaceLogReply(payload), {
    name: "edge-dns",
    lines: [line("one")],
    skipped: 0,
    truncated: false,
    following: true,
  });
});

Deno.test("parseWorkspaceLogReply: anything that is not a reply is null", () => {
  for (
    const payload of [
      null,
      "x",
      { data: null },
      {
        data: {
          name: "a",
          lines: "x",
          skipped: 0,
          truncated: false,
          following: true,
        },
      },
      {
        data: {
          name: "a",
          lines: [],
          skipped: "1",
          truncated: false,
          following: true,
        },
      },
      {
        data: {
          name: "a",
          lines: [],
          skipped: 0,
          truncated: 1,
          following: true,
        },
      },
      { data: { lines: [], skipped: 0, truncated: false, following: true } },
    ]
  ) {
    assertEquals(parseWorkspaceLogReply(payload), null);
  }
});

Deno.test("nextLogTail: the first reply replaces loading and later ones append in order", () => {
  const tail = lines(apply(
    { type: "reply", payload: reply(["a", "b"]) },
    { type: "reply", payload: reply(["c"]) },
  ));
  assertEquals(tail.lines.map((l) => [l.seq, l.message]), [
    [0, "a"],
    [1, "b"],
    [2, "c"],
  ]);
  assertEquals(tail.ended, null);
  assert(logFollowing(tail));
});

Deno.test("nextLogTail: an empty first reply shows no lines, still following", () => {
  const tail = lines(apply({ type: "reply", payload: reply([]) }));
  assertEquals(tail.lines, []);
  assert(logFollowing(tail));
});

Deno.test("nextLogTail: skipped adds up and truncated stays once seen", () => {
  const tail = lines(apply(
    { type: "reply", payload: reply(["a"], { skipped: 2, truncated: true }) },
    { type: "reply", payload: reply(["b"], { skipped: 3 }) },
  ));
  assertEquals(tail.skipped, 5);
  assertEquals(tail.truncated, true);
});

Deno.test("nextLogTail: keeps the newest lines within the line limit, counting the rest", () => {
  const many = Array.from({ length: LOG_KEEP_LINES }, (_, i) => `m${i}`);
  const tail = lines(apply(
    { type: "reply", payload: reply(many) },
    { type: "reply", payload: reply(["x", "y"]) },
  ));
  assertEquals(tail.lines.length, LOG_KEEP_LINES);
  assertEquals(tail.dropped, 2);
  assertEquals(tail.lines[0].message, "m2");
  assertEquals(tail.lines[0].seq, 2);
  assertEquals(tail.lines.at(-1)?.message, "y");
  assertEquals(tail.lines.at(-1)?.seq, LOG_KEEP_LINES + 1);
});

Deno.test("nextLogTail: keeps the newest lines within the character limit", () => {
  const big = "x".repeat(16 * 1024);
  const count = Math.floor(LOG_KEEP_CHARS / big.length) + 3;
  const tail = lines(apply({
    type: "reply",
    payload: reply(Array.from({ length: count }, () => big)),
  }));
  assert(tail.chars <= LOG_KEEP_CHARS);
  assertEquals(tail.chars, tail.lines.length * big.length);
  assertEquals(tail.dropped, count - tail.lines.length);
  assertEquals(tail.lines.at(-1)?.seq, count - 1);
});

Deno.test("nextLogTail: an error before the first reply refuses the read", () => {
  for (
    const [code, refusal] of [
      ["unauthorized", "denied"],
      ["forbidden", "denied"],
      ["access_not_configured", "denied"],
      ["log_unavailable", "unavailable"],
      ["host_error", "error"],
    ] as const
  ) {
    assertEquals(apply(failed(code)), { kind: "refused", refusal });
  }
  assertEquals(
    apply({ type: "failed", error: new Error("Not connected") }),
    { kind: "refused", refusal: "error" },
  );
  assertEquals(apply({ type: "reply", payload: { data: {} } }), {
    kind: "refused",
    refusal: "error",
  });
});

Deno.test("nextLogTail: an error after a reply ends the follow and keeps the lines", () => {
  for (
    const reason of [
      "access",
      "deleted",
      "owner_changed",
      "session_ended",
      "lagged",
    ] as const
  ) {
    const tail = lines(apply(
      { type: "reply", payload: reply(["a"]) },
      failed("log_follow_ended", reason),
    ));
    assertEquals(tail.ended, reason);
    assertEquals(tail.lines.map((l) => l.message), ["a"]);
    assert(!logFollowing(tail));
  }
  assertEquals(
    lines(apply(
      { type: "reply", payload: reply(["a"]) },
      failed("log_follow_ended", "unknown"),
    )).ended,
    "error",
  );
  assertEquals(
    lines(apply(
      { type: "reply", payload: reply(["a"]) },
      { type: "failed", error: new Error(FOLLOW_CLOSED_MESSAGE) },
    )).ended,
    "closed",
  );
});

Deno.test("nextLogTail: nothing moves an ended follow or a refusal", () => {
  const ended = apply(
    { type: "reply", payload: reply(["a"]) },
    failed("log_follow_ended", "lagged"),
  );
  assertEquals(
    nextLogTail(ended, { type: "reply", payload: reply(["b"]) }),
    ended,
  );
  assertEquals(nextLogTail(ended, failed("host_error")), ended);
  const refused = apply(failed("unauthorized"));
  assertEquals(
    nextLogTail(refused, { type: "reply", payload: reply(["b"]) }),
    refused,
  );
});

Deno.test("nextLogTail: a malformed reply after the first is ignored", () => {
  const before = apply({ type: "reply", payload: reply(["a"]) });
  assertEquals(nextLogTail(before, { type: "reply", payload: 7 }), before);
});

Deno.test("logRetryable: offered for a transient refusal or end, not a denial or a gone workspace", () => {
  assertEquals(logRetryable(LOG_LOADING), false);
  assertEquals(logRetryable(apply(failed("unauthorized"))), false);
  assertEquals(logRetryable(apply(failed("log_unavailable"))), true);
  assertEquals(logRetryable(apply(failed("host_error"))), true);
  const first = { type: "reply" as const, payload: reply(["a"]) };
  assertEquals(logRetryable(apply(first)), false);
  for (
    const [reason, retry] of [
      ["lagged", true],
      ["session_ended", true],
      ["access", true],
      ["deleted", false],
      ["owner_changed", false],
    ] as const
  ) {
    assertEquals(
      logRetryable(apply(first, failed("log_follow_ended", reason))),
      retry,
    );
  }
});

Deno.test("logEndText: names the workspace and says what happened", () => {
  assertEquals(logEndText("deleted", "cost"), "Workspace cost was deleted.");
  assertEquals(
    logEndText("owner_changed", "cost"),
    "Workspace cost now serves another folder.",
  );
});

Deno.test("logText: removes terminal escapes and control characters, keeping tabs and newlines", () => {
  assertEquals(logText("\x1b[31mred\x1b[0m done"), "red done");
  assertEquals(logText("\x1b]0;title\x07after"), "after");
  assertEquals(logText("a\tb\nc\rd\x00e\x7ff\x85g"), "a\tb\ncdefg");
  assertEquals(logText("\x9b31mred\x9b0m"), "red");
  assertEquals(logText("\x9d0;title\x9cafter"), "after");
  assertEquals(logText("\x9d0;title\x07after"), "after");
});

Deno.test("logText: an unterminated OSC removes its text up to the next escape or the end", () => {
  assertEquals(logText("before\x1b]0;title"), "before");
  assertEquals(logText("\x1b]0;title\x1b[31mred"), "red");
  assertEquals(logText("before\x9d0;title"), "before");
  assertEquals(logText("<a href=x>plain</a>"), "<a href=x>plain</a>");
});

Deno.test("logFollowKey: no follow until the selection is listed, and a new key per selection or retry", () => {
  assertEquals(logFollowKey(null, true, 0), null);
  assertEquals(logFollowKey("edge-dns", false, 0), null);
  const first = logFollowKey("edge-dns", true, 0);
  assert(first !== null);
  assertEquals(logFollowKey("edge-dns", true, 0), first);
  assert(logFollowKey("cost", true, 0) !== first);
  assert(logFollowKey("edge-dns", true, 1) !== first);
});

function fakeFollow() {
  const calls: { type: string; payload: Record<string, unknown> }[] = [];
  let handlers: FollowHandlers | null = null;
  let stops = 0;
  const follow: FollowFn = (type, payload, given) => {
    calls.push({ type, payload });
    handlers = given;
    return () => {
      stops++;
    };
  };
  return {
    follow,
    calls,
    stops: () => stops,
    handlers: () => {
      assert(handlers !== null);
      return handlers;
    },
  };
}

Deno.test("followWorkspaceLog: asks for the tail with follow and reports each tail from loading on", () => {
  const fake = fakeFollow();
  const tails: LogTail[] = [];
  followWorkspaceLog(fake.follow, "edge-dns", (tail) => tails.push(tail));
  assertEquals(fake.calls, [{
    type: "workspace.log",
    payload: { name: "edge-dns", lines: LOG_TAIL_LINES, follow: true },
  }]);
  fake.handlers().onReply(reply(["a"]));
  fake.handlers().onReply(reply(["b"]));
  assertEquals(tails[0], LOG_LOADING);
  assertEquals(lines(tails[2]).lines.map((l) => l.message), ["a", "b"]);
  fake.handlers().onEnd(
    new RequestError("gone", "log_follow_ended", { reason: "deleted" }),
  );
  assertEquals(lines(tails[3]).ended, "deleted");
});

Deno.test("followWorkspaceLog: the stop stops the follow and nothing is reported after it", () => {
  const fake = fakeFollow();
  const tails: LogTail[] = [];
  const stop = followWorkspaceLog(
    fake.follow,
    "edge-dns",
    (tail) => tails.push(tail),
  );
  stop();
  assertEquals(fake.stops(), 1);
  fake.handlers().onReply(reply(["late"]));
  fake.handlers().onEnd(new Error(FOLLOW_CLOSED_MESSAGE));
  assertEquals(tails, [LOG_LOADING]);
});

Deno.test("followWorkspaceLog: a follow that ends at once reports a refusal", () => {
  const tails: LogTail[] = [];
  followWorkspaceLog(
    (_type, _payload, handlers) => {
      handlers.onEnd(new Error("Not connected"));
      return () => {};
    },
    "edge-dns",
    (tail) => tails.push(tail),
  );
  assertEquals(tails, [LOG_LOADING, { kind: "refused", refusal: "error" }]);
});

Deno.test("logTailFor: shows a held tail only under the key it was held for", () => {
  const tail = apply({ type: "reply", payload: reply(["a"]) });
  const held = { key: "0:edge-dns", tail };
  assertEquals(logTailFor(held, "0:edge-dns"), tail);
  assertEquals(logTailFor(held, "0:cost"), LOG_LOADING);
  assertEquals(logTailFor(held, "1:edge-dns"), LOG_LOADING);
  assertEquals(logTailFor(held, null), LOG_LOADING);
  assertEquals(logTailFor(null, "0:edge-dns"), LOG_LOADING);
});

const LINES: readonly LogLine[] = ([
  ["record", "info", "Listening on 8080"],
  ["stderr", "info", "error: cannot bind"],
  ["record", "WARN", "disk nearly full"],
  ["record", "fatal", "gave up listening"],
  ["host", "warning", "3 lines were not logged"],
] as const).map(([source, level, message], seq) => ({
  seq,
  time: "2026-12-17T10:00:00.000Z",
  source,
  level,
  message,
}));

const seqs = (find: string, problems: boolean) =>
  shownLogLines(LINES, { find, problems }).map((l) => l.seq);

Deno.test("shownLogLines: problems are errors, warnings and all of stderr, whatever its level", () => {
  assertEquals(seqs("", true), [1, 2, 3, 4]);
});

Deno.test("shownLogLines: find ignores case and joins with problems, keeping the same line objects", () => {
  assertEquals(seqs(" LISTENING ", false), [0, 3]);
  assertEquals(seqs("listening", true), [3]);
  assertEquals(seqs("zebra", false), []);
  assertStrictEquals(
    shownLogLines(LINES, { find: "bind", problems: false })[0],
    LINES[1],
  );
});

Deno.test("shownLogLines: no filter, or only spaces to find, is the same list", () => {
  assertStrictEquals(shownLogLines(LINES, NO_LOG_FILTER), LINES);
  assertStrictEquals(
    shownLogLines(LINES, { find: "  ", problems: false }),
    LINES,
  );
});

Deno.test("logCopyText: one line each, with no terminal escape in any field", () => {
  const tail = lines(apply({
    type: "reply",
    payload: {
      data: {
        ...reply([]).data,
        lines: [{
          time: "2026-12-17T10:00:00.000Z",
          source: "std\x1b[1merr",
          level: "in\x07fo",
          message: "\x1b[31mred\x1b[0m",
        }],
      },
    },
  }));
  assertEquals(
    logCopyText(tail.lines),
    "2026-12-17T10:00:00.000Z info stderr red\n",
  );
  assertEquals(logCopyText([]), "");
});

Deno.test("logAnchorIndex: the line itself, else the next one kept, else the last", () => {
  const kept = [LINES[1], LINES[3]];
  assertEquals(logAnchorIndex(kept, 3), 1);
  assertEquals(logAnchorIndex(kept, 2), 1);
  assertEquals(logAnchorIndex(kept, 0), 0);
  assertEquals(logAnchorIndex(kept, 4), 1);
  assertEquals(logAnchorIndex([], 4), -1);
});

Deno.test("nextLogTail: a full first tail loses no line to the ones that follow it", () => {
  const first = Array.from({ length: LOG_TAIL_LINES }, (_, i) => `m${i}`);
  const tail = lines(apply(
    { type: "reply", payload: reply(first) },
    { type: "reply", payload: reply(["x"]) },
  ));
  assertEquals(tail.dropped, 0);
  assertEquals(tail.lines[0].message, "m0");
});
