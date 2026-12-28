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
  assertPinnedSet,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

function mentions(source: string, pattern: RegExp): boolean {
  return source.split("\n").some((line) =>
    !isCommentLine(line) && pattern.test(line)
  );
}

async function filesMentioning(pattern: RegExp): Promise<string[]> {
  const files: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    if (mentions(await Deno.readTextFile(filePath), pattern)) {
      files.push(repoRelative(filePath));
    }
  }
  return files.sort();
}

const DELIVERY_CALL = /\b(?:deliverSignalForCaller|continueAfterSignal)\s*\(/;

const TRANSPORT_CALL = /\bdeliverAnswerAndContinue\s*\(/;

Deno.test("signal delivery rules: the patterns match calls and skip comments", () => {
  assertEquals(
    mentions(
      "  await deliverSignalForCaller(ctx, caller, req);",
      DELIVERY_CALL,
    ),
    true,
  );
  assertEquals(
    mentions("  await continueAfterSignal(ctx, result, s);", DELIVERY_CALL),
    true,
  );
  assertEquals(
    mentions("// then continueAfterSignal(ctx) runs", DELIVERY_CALL),
    false,
  );
  assertEquals(
    mentions("  deliverAnswerAndContinue(ctx, c, r, s, h)", TRANSPORT_CALL),
    true,
  );
});

Deno.test("only signal_delivery.ts delivers a signal and continues its run", async () => {
  assertPinnedSet(
    await filesMentioning(DELIVERY_CALL),
    ["src/serve/signal_delivery.ts"],
    "signal delivery calls",
    "Send a signal through deliverAnswerAndContinue in " +
      "src/serve/signal_delivery.ts, passing the transport's response audit " +
      "as its answer hook, so no transport skips the audit or leaves a woken " +
      "run for the continuation sweep.",
  );
});

Deno.test("every signal transport goes through deliverAnswerAndContinue", async () => {
  assertPinnedSet(
    await filesMentioning(TRANSPORT_CALL),
    [
      "src/serve/handlers/workflow_handlers.ts",
      "src/serve/signal_delivery.ts",
      "src/serve/signal_http.ts",
      "src/serve/signal_sender.ts",
    ],
    "signal transports",
    "A new way to send a signal is a transport: list it here, and give it " +
      "the same answer hook contract as the HTTP route and the WebSocket.",
  );
});

Deno.test("only serve builds a signal sender, for its lifecycle triggers and event sources", async () => {
  assertPinnedSet(
    await filesMentioning(/\bcreateSignalSender\s*\(/),
    [
      "src/cli/commands/serve.ts",
      "src/serve/event_sources/event_source_wiring.ts",
      "src/serve/signal_sender.ts",
    ],
    "signal senders",
    "A sender delivers as a service principal with a chain it is trusted to " +
      "set. Give a new caller its own service principal and fleet guard, and " +
      "list it here.",
  );
});
