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

// deno-lint-ignore-file no-import-prefix
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  assertAuditSinkExportConformance,
  type AuditSinkExport,
} from "./audit_sink_conformance.ts";
import type { AuditSinkEvent } from "./audit_sink_types.ts";

function memorySink(swallow = false) {
  const received: AuditSinkEvent[] = [];
  let broken = false;
  const sink: AuditSinkExport = {
    type: "@test/memory",
    name: "Memory",
    description: "Keeps events in memory",
    createSink: () => ({
      write: (events) => {
        if (broken && !swallow) throw new Error("destination is down");
        if (!broken) received.push(...events);
      },
    }),
  };
  return {
    sink,
    options: {
      assertDelivered: (events: readonly AuditSinkEvent[]) =>
        assertEquals(received, [...events]),
      breakDestination: () => {
        broken = true;
      },
    },
  };
}

Deno.test("assertAuditSinkExportConformance: passes for a conforming export", async () => {
  const { sink, options } = memorySink();
  await assertAuditSinkExportConformance(sink, options);
});

Deno.test("assertAuditSinkExportConformance: fails when a lost event is not reported", async () => {
  const { sink, options } = memorySink(true);
  await assertRejects(
    () => assertAuditSinkExportConformance(sink, options),
    Error,
    "must reject",
  );
});

Deno.test("assertAuditSinkExportConformance: fails for a type without a collective", async () => {
  const { sink, options } = memorySink();
  await assertRejects(
    () =>
      assertAuditSinkExportConformance({ ...sink, type: "memory" }, options),
    Error,
    "@collective/name",
  );
});

Deno.test("assertAuditSinkExportConformance: passes schema-parsed config to createSink", async () => {
  const { sink, options } = memorySink();
  let received: unknown;
  await assertAuditSinkExportConformance({
    ...sink,
    configSchema: {
      safeParse: (v) => ({
        success: true,
        data: { batch: 10, ...(v as Record<string, unknown>) },
      }),
    },
    createSink: (config, context) => {
      received = config;
      return sink.createSink(config, context);
    },
  }, { ...options, config: { url: "x" } });
  assertEquals(received, { batch: 10, url: "x" });
});
