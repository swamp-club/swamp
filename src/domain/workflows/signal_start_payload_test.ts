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

import { assert, assertEquals, assertThrows } from "@std/assert";
import type { SignalStart } from "./signal_start_claim.ts";
import {
  decodeSignalStartPayload,
  encodeSignalStartPayload,
  markSignalStartLost,
  SIGNAL_START_PAYLOAD_MAX_BYTES,
  type SignalStartPayload,
  signalStartPayloadAddressFromKey,
  signalStartPayloadKey,
} from "./signal_start_payload.ts";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";

function start(overrides: Partial<SignalStart> = {}): SignalStart {
  return {
    kind: "start",
    workflowId: "wf-1",
    key: "pr-opened",
    scope: "PR-1",
    generation: 1,
    recordedAt: "2026-03-01T00:00:00.000Z",
    runId: crypto.randomUUID(),
    workflowName: "deploy",
    receiptId: crypto.randomUUID(),
    receivedAt: "2026-03-01T00:00:00.000Z",
    submittedBy: "user:alice",
    ...overrides,
  };
}

Deno.test("decodeSignalStartPayload: a record is unreadable, never absent, when it is not the one asked for or cannot be trusted", () => {
  const record: SignalStartPayload = { start: start(), payload: { a: 1 } };
  const at = { workflowId: "wf-1", runId: record.start.runId };
  const bytes = encodeSignalStartPayload(record);
  assertEquals(decodeSignalStartPayload(null, at).kind, "absent");
  assertEquals(decodeSignalStartPayload(bytes, at).kind, "found");
  for (
    const other of [
      { ...at, workflowId: "wf-2" },
      { ...at, runId: crypto.randomUUID() },
    ]
  ) assertEquals(decodeSignalStartPayload(bytes, other).kind, "unreadable");

  const text = new TextDecoder().decode(bytes);
  for (
    const altered of [
      "not json",
      text.replace('"payload":{"a":1}', '"payload":[1]'),
      text.replace('"payload":{"a":1}', '"payload":{"__proto__":{"a":1}}'),
      text.replace(
        '"payload":{"a":1}',
        () => `"payload":{"a":"${"x".repeat(SIGNAL_START_PAYLOAD_MAX_BYTES)}"}`,
      ),
    ]
  ) {
    assert(altered !== text);
    assertEquals(
      decodeSignalStartPayload(new TextEncoder().encode(altered), at).kind,
      "unreadable",
      altered.slice(0, 80),
    );
  }
});

Deno.test("signalStartPayloadKey: an id that is not one path segment is refused, and a foreign key names no record", () => {
  for (const id of ["", "..", "a/b", "a\\b"]) {
    assertThrows(() => signalStartPayloadKey({ workflowId: id, runId: "r" }));
    assertThrows(() => signalStartPayloadKey({ workflowId: "w", runId: id }));
  }
  for (
    const key of [
      "signal-starts/w/r",
      "signal-start-payloads/w",
      "signal-start-payloads/w/r/1",
      "signal-start-payloads/../r",
    ]
  ) assertEquals(signalStartPayloadAddressFromKey(key), undefined, key);
});

Deno.test("markSignalStartLost: marks a kept payload with the start that lost it, and answers false when none was kept", async () => {
  const store = new InMemorySignalWaitStore();
  const first = start();
  assertEquals(await markSignalStartLost(store, first), false);
  assertEquals(await store.listSignalStartPayloads(), []);

  await store.saveSignalStartPayload({ start: first, payload: { a: 1 } });
  const again = { ...first, generation: 3, restarts: 1 };
  assertEquals(await markSignalStartLost(store, again), true);
  const kept = await store.findSignalStartPayload(first);
  assert(kept.kind === "found");
  assertEquals(kept.record.lost, true);
  assertEquals(kept.record.start.restarts, 1);
  assertEquals(kept.record.payload, { a: 1 });
});
