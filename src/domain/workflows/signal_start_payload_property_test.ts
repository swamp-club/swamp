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
import fc from "fast-check";
import {
  decodeSignalStartRecord,
  encodeSignalStartRecord,
  type SignalStart,
  signalStartAddressOf,
} from "./signal_start_claim.ts";
import {
  decodeSignalStartPayload,
  encodeSignalStartPayload,
  signalStartPayloadAddressFromKey,
  signalStartPayloadAddressOf,
  signalStartPayloadKey,
} from "./signal_start_payload.ts";

const starts: fc.Arbitrary<SignalStart> = fc.record({
  kind: fc.constant("start" as const),
  workflowId: fc.uuid(),
  key: fc.constant("pr-opened"),
  generation: fc.integer({ min: 1, max: 1000 }),
  recordedAt: fc.constant("2026-03-01T00:00:00.000Z"),
  runId: fc.uuid({ version: 4 }),
  workflowName: fc.string({ minLength: 1, maxLength: 20 }),
  receiptId: fc.uuid({ version: 4 }),
  receivedAt: fc.constant("2026-03-01T00:00:00.000Z"),
  submittedBy: fc.string({ minLength: 1, maxLength: 20 }),
  owner: fc.record({
    instanceId: fc.uuid(),
    pid: fc.integer({ min: 1, max: 4_000_000 }),
    host: fc.string({ minLength: 1, maxLength: 20 }),
  }),
  restarts: fc.integer({ min: 1, max: 5 }),
}, {
  requiredKeys: [
    "kind",
    "workflowId",
    "key",
    "generation",
    "recordedAt",
    "runId",
    "workflowName",
    "receiptId",
    "receivedAt",
    "submittedBy",
  ],
});

Deno.test("signal start records: any start, with or without an owner, reads back as it was written", () => {
  fc.assert(fc.property(starts, (start) => {
    const read = decodeSignalStartRecord(
      encodeSignalStartRecord(start),
      signalStartAddressOf(start),
    );
    assert(read.kind === "found");
    assertEquals(read.record, start);
  }));
});

Deno.test("signal start payloads: any JSON payload reads back as sent, or as unreadable, never changed", () => {
  fc.assert(fc.property(
    starts,
    fc.dictionary(fc.string(), fc.jsonValue()),
    (start, sent) => {
      const payload = JSON.parse(JSON.stringify(sent));
      const record = { start, payload };
      const at = signalStartPayloadAddressOf(record);
      assertEquals(
        signalStartPayloadAddressFromKey(signalStartPayloadKey(at)),
        at,
      );
      const read = decodeSignalStartPayload(
        encodeSignalStartPayload(record),
        at,
      );
      if (read.kind === "found") {
        assertEquals(
          JSON.stringify(read.record.payload),
          JSON.stringify(payload),
        );
      } else {
        assertEquals(read.kind, "unreadable");
        assert(JSON.stringify(payload).includes("__proto__"));
      }
    },
  ));
});
