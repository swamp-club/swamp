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
import { waitFor } from "@swamp-club/swamp-testing";
import { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import {
  type AuditEvent,
  createAuditEvent,
} from "../src/domain/serve_audit/audit_event.ts";
import type { AuditSink } from "../src/domain/serve_audit/audit_sink.ts";
import { AuditSinkHotReloader } from "../src/domain/serve_audit/audit_sink_hot_reloader.ts";
import { auditSinkTypeRegistry } from "../src/domain/serve_audit/audit_sink_type_registry.ts";
import type { AuditSinkWriter } from "../src/domain/serve_audit/audit_sink_writer.ts";
import { buildExternalAuditSinks } from "../src/serve/audit_sinks/external_sinks.ts";
import {
  loadServeConfig,
  parseAuditConfig,
} from "../src/serve/serve_config.ts";

function makeEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return createAuditEvent({
    instanceId: "test",
    category: "admin",
    stage: "response",
    outcome: "success",
    action: "serve.reload",
    resourceKind: "serve",
    resourceName: "serve",
    principalKind: "user",
    principalId: "paul",
    initiatedBy: "paul",
    sourceIp: "127.0.0.1",
    requestId: crypto.randomUUID(),
    ...overrides,
  });
}

class MemorySink implements AuditSink {
  readonly name = "memory";
  readonly durable = true;
  readonly ids: string[] = [];
  write(events: readonly AuditEvent[]): Promise<void> {
    this.ids.push(...events.map((e) => e.id));
    return Promise.resolve();
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

interface Harness {
  type: string;
  /** what serve does with this serve.yaml at startup or on reload */
  build(filter?: string, skipFailed?: boolean): Promise<AuditSink[]>;
  trust(collectives: string[]): void;
}

async function withExtensionSink(
  createSink: (config: Record<string, unknown>) => AuditSinkWriter,
  fn: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-audit-sink-ext-" });
  const type = `@acme/sink-${crypto.randomUUID()}`;
  let trusted = ["acme"];
  auditSinkTypeRegistry.register({
    type,
    name: "Test",
    description: "Test sink",
    createSink,
    origin: { kind: "pulled", extensionName: "@acme/sinks" },
  });
  try {
    await fn({
      type,
      trust: (collectives) => {
        trusted = collectives;
      },
      build: async (filter = "{ tier: all }", skipFailed = false) => {
        const path = `${dir}/serve.yaml`;
        await Deno.writeTextFile(
          path,
          `audit:\n  stores:\n    - target: repo\n  sinks:\n    - type: "${type}"\n` +
            `      config: { token: "@vault=siem:token" }\n` +
            `      filter: ${filter}\n`,
        );
        const config = parseAuditConfig(loadServeConfig(path, dir));
        return await buildExternalAuditSinks(config?.sinks ?? [], {
          signal: new AbortController().signal,
          openVault: () =>
            Promise.resolve({ get: () => Promise.resolve("s3cret-token") }),
          skipFailed,
          extensions: {
            resolveType: (t) => Promise.resolve(auditSinkTypeRegistry.has(t)),
            trustedCollectives: () => trusted,
            callTimeoutMs: 20,
          },
        });
      },
    });
  } finally {
    auditSinkTypeRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("audit sink extension: serve.yaml delivers filtered events with the vault secret resolved", async () => {
  const tokens: unknown[] = [];
  const received: string[] = [];
  await withExtensionSink((config) => {
    tokens.push(config.token);
    return {
      write: (events) => {
        received.push(...events.map((e) => e.id));
      },
    };
  }, async ({ build }) => {
    const emitter = new AuditEmitter({
      sinks: await build("{ tier: all, outcomes: [denied] }"),
    });
    const denied = makeEvent({ outcome: "denied" });
    emitter.emit(makeEvent());
    emitter.emit(denied);
    await emitter.flush();
    await emitter.close();
    assertEquals(received, [denied.id]);
  });
  assertEquals(tokens, ["s3cret-token"]);
});

Deno.test("audit sink extension: a failed write is sent again with the same event ids", async () => {
  const attempts: string[][] = [];
  await withExtensionSink(() => ({
    write: (events) => {
      attempts.push(events.map((e) => e.id));
      if (attempts.length === 1) throw new Error("destination is down");
    },
  }), async ({ build }) => {
    const emitter = new AuditEmitter({
      sinks: await build(),
      sinkBackoffBaseMs: 1,
      sinkBackoffMaxMs: 1,
    });
    emitter.emit(makeEvent());
    await waitFor(() => attempts.length === 2, "the batch to be sent again");
    await emitter.close();
  });
  assertEquals(attempts[1], attempts[0]);
});

Deno.test("audit sink extension: one that hangs does not hold up the other sinks or shutdown", async () => {
  const never = () => new Promise<void>(() => {});
  await withExtensionSink(
    () => ({ write: never, flush: never, close: never }),
    async ({ build }) => {
      const memory = new MemorySink();
      const emitter = new AuditEmitter({
        sinks: [memory, ...await build()],
        sinkTimeoutMs: 20,
      });
      const event = makeEvent();
      emitter.emit(event);
      await waitFor(() => memory.ids.length === 1, "the other sink's delivery");
      await emitter.close();
      assertEquals(memory.ids, [event.id]);
    },
  );
});

Deno.test("audit sink extension: a reload replaces the sink, and one refused for trust leaves it running", async () => {
  const calls: string[] = [];
  let built = 0;
  await withExtensionSink(() => {
    const id = ++built;
    return {
      write: (events) => {
        calls.push(`write ${id} x${events.length}`);
      },
      close: () => {
        calls.push(`close ${id}`);
      },
    };
  }, async ({ build, trust }) => {
    const first = await build();
    const emitter = new AuditEmitter({ sinks: first });
    const reloader = new AuditSinkHotReloader(emitter, [], first);
    emitter.emit(makeEvent());
    assertEquals(await reloader.reload(() => build()), 1);
    emitter.emit(makeEvent());
    await emitter.flush();
    assertEquals(calls, ["write 1 x1", "close 1", "write 2 x1"]);

    trust([]);
    await assertRejects(
      () => reloader.reload(() => build()),
      Error,
      "swamp extension trust add acme",
    );
    // the refused reload kept the old sink; its own trust check stops it
    emitter.emit(makeEvent());
    await emitter.flush();
    assertEquals(calls.slice(3), ["close 2"]);
    await emitter.close();
  });
});

Deno.test("audit sink extension: startup with failOpen skips a sink it cannot build", async () => {
  await withExtensionSink(() => {
    throw new Error("no route");
  }, async ({ build }) => {
    assertEquals(await build(undefined, true), []);
    await assertRejects(() => build(), Error, "no route");
  });
});
