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
import { HttpTelemetrySender } from "./http_telemetry_sender.ts";
import { TelemetryEntry } from "../../domain/telemetry/telemetry_entry.ts";

function createTestEntry(id: string, date: Date): TelemetryEntry {
  return TelemetryEntry.create({
    id,
    invocation: {
      command: "model",
      subcommand: "create",
      args: ["<REDACTED>"],
      optionKeys: ["--json"],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: date,
    completedAt: new Date(date.getTime() + 1000),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
  });
}

Deno.test("HttpTelemetrySender.sendBatch sends single event format for one entry", async () => {
  let capturedBody: string | undefined;
  let capturedUrl: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedUrl = req.url;
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch([entry], "repo-uuid-123");

  assertEquals(result.ok, true);
  assertEquals(capturedUrl, `http://localhost:${port}/ingest`);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.event, "cli_invocation");
  assertEquals(parsed.distinct_id, "repo-uuid-123");
  assertEquals(parsed.properties.id, "test-uuid-1");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch sends batch format for multiple entries", async () => {
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 2 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry1 = createTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z"));
  const entry2 = createTestEntry("uuid-2", new Date("2024-03-10T11:00:00Z"));

  const result = await sender.sendBatch([entry1, entry2], "repo-uuid");

  assertEquals(result.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.events.length, 2);
  assertEquals(parsed.events[0].event, "cli_invocation");
  assertEquals(parsed.events[0].distinct_id, "repo-uuid");
  assertEquals(parsed.events[1].properties.id, "uuid-2");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch sends insert_id on both body shapes", async () => {
  // insert_id is the ingest queue's idempotency key. Without it the server
  // generates one per POST, so a retry of an already-accepted event becomes a
  // second event and the invocation is counted twice downstream.
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry1 = createTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z"));
  const entry2 = createTestEntry("uuid-2", new Date("2024-03-10T11:00:00Z"));

  await sender.sendBatch([entry1], "repo-uuid");
  const single = JSON.parse(capturedBody!);
  assertEquals(single.insert_id, "uuid-1");

  await sender.sendBatch([entry1, entry2], "repo-uuid");
  const batched = JSON.parse(capturedBody!);
  assertEquals(batched.events[0].insert_id, "uuid-1");
  assertEquals(batched.events[1].insert_id, "uuid-2");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch reuses the same insert_id when an entry is re-sent", async () => {
  // The key must be stable across attempts, or the dedup it exists for cannot
  // fire on the retry it is meant to catch.
  const seen: string[] = [];

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    seen.push(JSON.parse(await req.text()).insert_id);
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z"));

  await sender.sendBatch([entry], "repo-uuid");
  await sender.sendBatch([entry], "repo-uuid");

  assertEquals(seen, ["uuid-1", "uuid-1"]);

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch returns reason on non-202 status", async () => {
  const server = Deno.serve({ port: 0 }, () => {
    return new Response(JSON.stringify({ error: "bad request" }), {
      status: 400,
    });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z"));

  const result = await sender.sendBatch([entry], "repo-uuid");
  assertEquals(result.ok, false);
  assertEquals(result.reason, "HTTP 400");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch returns network error reason on connection failure", async () => {
  const sender = new HttpTelemetrySender("http://localhost:1");
  const entry = createTestEntry("uuid-1", new Date("2024-03-10T10:00:00Z"));

  const result = await sender.sendBatch([entry], "repo-uuid");
  assertEquals(result.ok, false);
  assertEquals(result.reason, "network error");
});

Deno.test("HttpTelemetrySender.sendBatch includes $repo_id when provided", async () => {
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch(
    [entry],
    "user-uuid-123",
    "repo-uuid-456",
  );

  assertEquals(result.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.distinct_id, "user-uuid-123");
  assertEquals(parsed.properties.$repo_id, "repo-uuid-456");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch omits $repo_id when not provided", async () => {
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch([entry], "user-uuid-123");

  assertEquals(result.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.distinct_id, "user-uuid-123");
  assertEquals(parsed.properties.$repo_id, undefined);

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch includes x-api-key header when authToken provided", async () => {
  let capturedApiKey: string | null = null;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedApiKey = req.headers.get("x-api-key");
    await req.body?.cancel();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch(
    [entry],
    "user-uuid-123",
    undefined,
    "test-api-key-abc",
  );

  assertEquals(result.ok, true);
  assertEquals(capturedApiKey, "test-api-key-abc");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch omits x-api-key header when authToken not provided", async () => {
  let capturedApiKey: string | null = null;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedApiKey = req.headers.get("x-api-key");
    await req.body?.cancel();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch([entry], "user-uuid-123");

  assertEquals(result.ok, true);
  assertEquals(capturedApiKey, null);

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch includes User-Agent header when provided", async () => {
  let capturedUserAgent: string | null = null;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedUserAgent = req.headers.get("user-agent");
    await req.body?.cancel();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(
    `http://localhost:${port}`,
    "swamp-cli/1.2.3",
  );
  const entry = createTestEntry(
    "test-uuid-1",
    new Date("2024-03-10T10:00:00Z"),
  );

  const result = await sender.sendBatch([entry], "user-uuid-123");

  assertEquals(result.ok, true);
  assertEquals(capturedUserAgent, "swamp-cli/1.2.3");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch lands invocationContext at properties.invocationContext", async () => {
  // wire-shape contract: toData() is splatted into properties verbatim, and the
  // swamp-club consumer queries properties.invocationContext, so the shape is
  // locked here
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = TelemetryEntry.create({
    id: "ctx-wire",
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2024-03-10T10:00:00Z"),
    completedAt: new Date("2024-03-10T10:00:01Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    invocationContext: {
      configuredAiTools: ["claude", "cursor"],
      detectedAiTool: "claude",
      agentSessionDetected: true,
      isInteractive: false,
      externalDatastoreConfigured: true,
      externalVaultConfigured: false,
    },
  });

  const ok = await sender.sendBatch([entry], "user-uuid");
  assertEquals(ok.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.properties.invocationContext.configuredAiTools, [
    "claude",
    "cursor",
  ]);
  assertEquals(parsed.properties.invocationContext.detectedAiTool, "claude");
  assertEquals(parsed.properties.invocationContext.agentSessionDetected, true);
  assertEquals(parsed.properties.invocationContext.isInteractive, false);
  assertEquals(
    parsed.properties.invocationContext.externalDatastoreConfigured,
    true,
  );

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch lands parentInvocationId and workflowContext at properties", async () => {
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = TelemetryEntry.create({
    id: "child-wire",
    invocation: {
      command: "model",
      subcommand: "method",
      args: ["run", "<REDACTED>", "validate"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: new Date("2024-03-10T10:00:00Z"),
    completedAt: new Date("2024-03-10T10:00:00.250Z"),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    parentInvocationId: "parent-wire",
    workflowContext: {
      workflowName: "deploy",
      runId: "run-1",
      jobName: "build",
      stepName: "validate",
      modelType: "@swamp/shell",
    },
  });

  const ok = await sender.sendBatch([entry], "user-uuid");
  assertEquals(ok.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.properties.parentInvocationId, "parent-wire");
  assertEquals(parsed.properties.workflowContext.workflowName, "deploy");
  assertEquals(parsed.properties.workflowContext.runId, "run-1");
  assertEquals(parsed.properties.workflowContext.jobName, "build");
  assertEquals(parsed.properties.workflowContext.stepName, "validate");
  assertEquals(parsed.properties.workflowContext.modelType, "@swamp/shell");

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch omits parentInvocationId / workflowContext when absent", async () => {
  // Backward-compat: parent entries and direct CLI invocations don't
  // carry these fields. The wire payload must omit them entirely (not
  // serialize undefined) so older ingest schemas don't break.
  let capturedBody: string | undefined;

  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const port = server.addr.port;
  const sender = new HttpTelemetrySender(`http://localhost:${port}`);
  const entry = createTestEntry(
    "no-extras",
    new Date("2024-03-10T10:00:00Z"),
  );

  const ok = await sender.sendBatch([entry], "user-uuid");
  assertEquals(ok.ok, true);

  const parsed = JSON.parse(capturedBody!);
  assertEquals("parentInvocationId" in parsed.properties, false);
  assertEquals("workflowContext" in parsed.properties, false);

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch does not send the spool endpoint stamp", async () => {
  let capturedBody: string | undefined;
  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const sender = new HttpTelemetrySender(
    `http://localhost:${server.addr.port}`,
  );
  const date = new Date("2024-03-10T10:00:00Z");
  const entry = TelemetryEntry.create({
    id: "stamped-uuid",
    invocation: {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt: date,
    completedAt: date,
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    endpoint: "https://private.example",
  });

  await sender.sendBatch([entry], "user-id");

  const parsed = JSON.parse(capturedBody!);
  assertEquals(parsed.properties.id, "stamped-uuid");
  assertEquals("endpoint" in parsed.properties, false);

  await server.shutdown();
});

Deno.test("HttpTelemetrySender.sendBatch sends each entry's own repo and distinct id, no repo id for one stamped without, and the sender's for older entries", async () => {
  let capturedBody: string | undefined;
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    async (req: Request) => {
      capturedBody = await req.text();
      return new Response(JSON.stringify({ accepted: 2 }), { status: 202 });
    },
  );
  try {
    const sender = new HttpTelemetrySender(
      `http://localhost:${server.addr.port}`,
    );
    const legacy = createTestEntry("legacy", new Date("2024-03-10T10:00:00Z"));
    const stamped = TelemetryEntry.fromData({
      ...createTestEntry("stamped", new Date("2024-03-10T10:00:00Z"))
        .toData(),
      repoId: "repo-b",
      distinctId: "user-b",
    });
    const withoutRepo = TelemetryEntry.fromData({
      ...createTestEntry("without-repo", new Date("2024-03-10T10:00:00Z"))
        .toData(),
      distinctId: "user-c",
    });

    const result = await sender.sendBatch(
      [legacy, stamped, withoutRepo],
      "sender-user",
      "repo-a",
    );

    assertEquals(result.ok, true);
    const events = JSON.parse(capturedBody!).events as {
      distinct_id: string;
      properties: Record<string, unknown>;
    }[];
    assertEquals(events[0].distinct_id, "sender-user");
    assertEquals(events[0].properties.$repo_id, "repo-a");
    assertEquals(events[1].distinct_id, "user-b");
    assertEquals(events[1].properties.$repo_id, "repo-b");
    assertEquals("repoId" in events[1].properties, false);
    assertEquals(events[2].distinct_id, "user-c");
    assertEquals("$repo_id" in events[2].properties, false);
    assertEquals("distinctId" in events[1].properties, false);
  } finally {
    await server.shutdown();
  }
});

Deno.test("HttpTelemetrySender.sendBatch: a redirect is a failed send and the key never reaches its target", async () => {
  const elsewhere: Array<string | null> = [];
  const target = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    elsewhere.push(req.headers.get("x-api-key"));
    await req.body?.cancel();
    return new Response(null, { status: 202 });
  });
  const endpoint = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    await req.body?.cancel();
    return new Response(null, {
      status: 307,
      headers: { location: `http://localhost:${target.addr.port}/ingest` },
    });
  });
  try {
    const sender = new HttpTelemetrySender(
      `http://localhost:${endpoint.addr.port}`,
    );
    const result = await sender.sendBatch(
      [createTestEntry("redirected", new Date("2026-12-18T10:00:00Z"))],
      "repo-uuid-123",
      undefined,
      "swamp_key-canary",
    );
    assertEquals(result, { ok: false, reason: "HTTP 307" });
    assertEquals(elsewhere, []);
  } finally {
    await endpoint.shutdown();
    await target.shutdown();
  }
});

Deno.test("HttpTelemetrySender.sendBatch sends an entry's modelType in its properties", async () => {
  let capturedBody: string | undefined;
  const server = Deno.serve({ port: 0 }, async (req: Request) => {
    capturedBody = await req.text();
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });

  const sender = new HttpTelemetrySender(
    `http://localhost:${server.addr.port}`,
  );
  const startedAt = new Date("2024-03-10T10:00:00Z");
  const entry = TelemetryEntry.create({
    id: "typed-uuid",
    invocation: {
      command: "model",
      subcommand: "method",
      args: ["run", "importer", "import"],
      optionKeys: [],
      globalOptions: [],
    },
    result: { status: "success", exitCode: 0 },
    startedAt,
    completedAt: new Date(startedAt.getTime() + 1000),
    swampVersion: "1.0.0",
    denoVersion: "2.1.0",
    platform: "linux",
    modelType: "@swamp/agent-sessions",
  });

  const result = await sender.sendBatch([entry], "repo-uuid-123");

  assertEquals(result.ok, true);
  assertEquals(
    JSON.parse(capturedBody!).properties.modelType,
    "@swamp/agent-sessions",
  );

  await server.shutdown();
});
