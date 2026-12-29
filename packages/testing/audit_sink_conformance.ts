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
import type {
  AuditSinkContext,
  AuditSinkEvent,
  AuditSinkWriter,
} from "./audit_sink_types.ts";

/**
 * The audit sink export shape that extension authors must produce.
 * Matches the `export const auditSink = { ... }` pattern.
 */
export interface AuditSinkExport {
  type: string;
  name: string;
  description: string;
  configSchema?: {
    safeParse: (v: unknown) => { success: boolean; data?: unknown };
  };
  createSink: (
    config: Record<string, unknown>,
    context: AuditSinkContext,
  ) => AuditSinkWriter | Promise<AuditSinkWriter>;
}

/** Options for audit sink export conformance. */
export interface AuditSinkExportConformanceOptions {
  /** Config passed to createSink. Defaults to `{}`. */
  config?: Record<string, unknown>;
  /** Configs that should fail schema validation. */
  invalidConfigs?: Record<string, unknown>[];
  /** Runs after two events were written and flushed; assert they arrived. */
  assertDelivered: (events: readonly AuditSinkEvent[]) => Promise<void> | void;
  /**
   * Makes the destination refuse deliveries. The next `write` or `flush` must
   * reject: serve only sends a batch again when the sink reports the failure.
   */
  breakDestination: () => Promise<void> | void;
}

/** An audit event with every required field set. */
export function createTestAuditEvent(
  overrides: Partial<AuditSinkEvent> = {},
): AuditSinkEvent {
  return {
    id: crypto.randomUUID(),
    timestamp: "2026-01-01T00:00:00.000Z",
    instanceId: "test-instance",
    category: "admin",
    stage: "response",
    outcome: "success",
    action: "serve.reload",
    resourceKind: "serve",
    resourceName: "serve",
    principalKind: "user",
    principalId: "test-user",
    initiatedBy: "test-user",
    sourceIp: "127.0.0.1",
    requestId: crypto.randomUUID(),
    ...overrides,
  };
}

/**
 * Asserts that an audit sink export has the correct shape, delivers events, and
 * reports a failed delivery instead of hiding it.
 *
 * ```typescript
 * import { assertAuditSinkExportConformance } from "@swamp-club/swamp-testing";
 * import { auditSink } from "./my_sink.ts";
 *
 * Deno.test("audit sink export conforms", async () => {
 *   await assertAuditSinkExportConformance(auditSink, {
 *     config: { url: server.url },
 *     assertDelivered: (events) => assertEquals(server.received, events),
 *     breakDestination: () => server.respondWith(503),
 *   });
 * });
 * ```
 */
export async function assertAuditSinkExportConformance(
  auditSinkExport: AuditSinkExport,
  options: AuditSinkExportConformanceOptions,
): Promise<void> {
  assertEquals(
    /^@[a-z0-9_-]+\/[a-z0-9_-]+$/.test(auditSinkExport.type),
    true,
    `auditSink.type "${auditSinkExport.type}" must match @collective/name (lowercase)`,
  );
  assertEquals(
    auditSinkExport.name?.length > 0,
    true,
    "auditSink.name must be non-empty",
  );
  assertEquals(
    auditSinkExport.description?.length > 0,
    true,
    "auditSink.description must be non-empty",
  );

  let config = options.config ?? {};
  if (auditSinkExport.configSchema) {
    const parsed = auditSinkExport.configSchema.safeParse(config);
    assertEquals(parsed.success, true, "configSchema should accept config");
    // swamp serve hands createSink the schema-parsed config (defaults,
    // coercions, transforms applied), so conformance must too.
    config = parsed.data as Record<string, unknown>;
    for (const [i, invalid] of (options.invalidConfigs ?? []).entries()) {
      assertEquals(
        auditSinkExport.configSchema.safeParse(invalid).success,
        false,
        `configSchema should reject invalidConfigs[${i}]`,
      );
    }
  }

  const controller = new AbortController();
  const writer = await auditSinkExport.createSink(config, {
    signal: controller.signal,
  });
  try {
    assertEquals(
      typeof writer?.write,
      "function",
      "createSink must return an object with a write function",
    );
    const events = [
      createTestAuditEvent(),
      createTestAuditEvent({ outcome: "denied" }),
    ];
    await writer.write(events);
    await writer.flush?.();
    await options.assertDelivered(events);

    await options.breakDestination();
    await assertRejects(
      async () => {
        await writer.write([createTestAuditEvent()]);
        await writer.flush?.();
      },
      "write or flush must reject when the destination refuses an event",
    );
  } finally {
    try {
      await writer?.close?.();
    } catch {
      // the destination is broken by now; only a clean teardown matters here
    }
    controller.abort();
  }
}
