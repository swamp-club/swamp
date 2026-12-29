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
import { CLIPBOARD_MAX_CHARS } from "./bridge.ts";
import {
  type ClipboardChannel,
  ClipboardWriteError,
  copyText,
  decideClipboardWrite,
} from "./clipboard.ts";
import { connectApp } from "./connect.ts";
import { createMockHost, type MockClipboard } from "./mock_host.ts";

async function channelFor(
  capabilities: string[],
  clipboard: MockClipboard | undefined,
) {
  const listeners = new Set<Parameters<ClipboardChannel["listen"]>[0]>();
  const host = createMockHost({ app: { capabilities }, clipboard });
  const { transport, session } = await connectApp({
    onClipboard: (message) => {
      for (const listener of [...listeners]) listener(message);
    },
  }, host.port);
  const channel: ClipboardChannel = {
    supported: session.features.includes("clipboard-write"),
    post: (message) => transport.post(message),
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { channel, host, listeners };
}

const GRANTED = { capabilities: ["clipboard:write"] };

Deno.test("decideClipboardWrite: allows a copy from a granted app after a person's action", () => {
  assertEquals(decideClipboardWrite(GRANTED, "ref", true), { allowed: true });
  assertEquals(decideClipboardWrite(GRANTED, "", true), { allowed: true });
});

Deno.test("decideClipboardWrite: refuses an app without clipboard:write", () => {
  const decision = decideClipboardWrite(
    { capabilities: ["runs:read"] },
    "x",
    true,
  );
  assertEquals(decision.allowed ? null : decision.outcome, "denied");
});

Deno.test("decideClipboardWrite: the cap is inclusive and checked in characters", () => {
  const at = "x".repeat(CLIPBOARD_MAX_CHARS);
  assertEquals(decideClipboardWrite(GRANTED, at, true).allowed, true);
  const over = decideClipboardWrite(GRANTED, at + "x", true);
  assertEquals(over.allowed ? null : over.outcome, "too_large");
});

Deno.test("decideClipboardWrite: refuses a copy no person's action came before", () => {
  const decision = decideClipboardWrite(GRANTED, "x", false);
  assertEquals(decision.allowed ? null : decision.outcome, "no_action");
});

Deno.test("decideClipboardWrite: an ungranted app is told denied before anything else", () => {
  const decision = decideClipboardWrite(
    { capabilities: [] },
    "x".repeat(CLIPBOARD_MAX_CHARS + 1),
    false,
  );
  assertEquals(decision.allowed ? null : decision.outcome, "denied");
});

Deno.test("copyText: resolves once the host copied the text", async () => {
  const { channel, host, listeners } = await channelFor(
    ["clipboard:write"],
    {},
  );
  await copyText(channel, "stage:design");
  assertEquals(host.copied, ["stage:design"]);
  assertEquals(listeners.size, 0);
});

Deno.test("copyText: rejects with the host's outcome when nothing was copied", async () => {
  for (
    const [capabilities, clipboard, code] of [
      [[], {}, "denied"],
      [["clipboard:write"], { personAction: false }, "no_action"],
      [["clipboard:write"], { outcome: "failed" }, "failed"],
    ] as const
  ) {
    const { channel, host } = await channelFor([...capabilities], clipboard);
    const error = await assertRejects(
      () => copyText(channel, "x"),
      ClipboardWriteError,
    );
    assertEquals(error.code, code);
    assertEquals(host.copied, []);
  }
});

Deno.test("copyText: rejects too_large over the cap", async () => {
  const { channel, host } = await channelFor(["clipboard:write"], {});
  const error = await assertRejects(
    () => copyText(channel, "x".repeat(CLIPBOARD_MAX_CHARS + 1)),
    ClipboardWriteError,
  );
  assertEquals(error.code, "too_large");
  assertEquals(host.copied, []);
});

Deno.test("copyText: an older dashboard rejects unsupported without posting", async () => {
  const { channel } = await channelFor(["clipboard:write"], undefined);
  assertEquals(channel.supported, false);
  const posted: unknown[] = [];
  const error = await assertRejects(
    () => copyText({ ...channel, post: (m) => posted.push(m) }, "x"),
    ClipboardWriteError,
  );
  assertEquals(error.code, "unsupported");
  assertEquals(posted, []);
});

Deno.test("copyText: posts before it returns, inside the caller's handler", () => {
  const posted: unknown[] = [];
  const result = copyText({
    supported: true,
    post: (message) => posted.push(message),
    listen: () => () => {},
  }, "now");
  assertEquals(posted.length, 1);
  assertEquals((posted[0] as { text: string }).text, "now");
  result.catch(() => {});
});

Deno.test("copyText: two copies at once each settle by their own id", async () => {
  const { channel, host } = await channelFor(["clipboard:write"], {});
  await Promise.all([copyText(channel, "a"), copyText(channel, "b")]);
  assertEquals(host.copied, ["a", "b"]);
});
