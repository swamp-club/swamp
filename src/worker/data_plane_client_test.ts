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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  findSpan,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import {
  installExecutionObserver,
  uninstallExecutionObserver,
} from "../infrastructure/tracing/execution_observer.ts";
import {
  createDataPlaneFetch,
  DATA_PLANE_TIMEOUT_MS,
  DataPlaneClient,
  type DataPlaneClientOptions,
  dataPlaneUrlFromConnectUrl,
  DispatchSecretLoadError,
  resolveDataPlaneTimeoutMs,
  WORKER_QUERY_TIMEOUT_ENV_VAR,
} from "./data_plane_client.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import {
  DISPATCH_SECRETS_PATH,
  DispatchSecretLoadRequestSchema,
  MAX_DISPATCH_SECRET_CLAIMS,
  MAX_DISPATCH_SECRET_LOADS,
  WRITE_OPEN_FROM_HEADER,
  WRITE_SEQ_HEADER,
} from "../domain/remote/protocol.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { secretReadKey } from "../domain/vaults/secret_loader.ts";

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | null;
  body?: string;
}

Deno.test("DataPlaneClient: partial response failure ends the span and preserves the stream error", async () => {
  await withCapturedSpans(async (spans) => {
    installExecutionObserver();
    const failure = new Error("body interrupted");
    let reads = 0;
    const { client } = clientWith(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2, 3]));
            else controller.error(failure);
          },
        }),
      )
    );
    try {
      const error = await assertRejects(() =>
        client.readArtifact("/data/t/m/n/1")
      );
      assertEquals(error, failure);
      const span = findSpan(spans, "swamp.data.client");
      assertEquals(span.attributes["swamp.outcome"], "error");
      assertEquals(span.attributes["swamp.response.partial"], true);
      assertEquals(span.attributes["swamp.response.bytes"], 3);
    } finally {
      uninstallExecutionObserver();
    }
  });
});

function clientWith(
  respond: (req: RecordedRequest) => Response,
): { client: DataPlaneClient; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  let credential = "cred-1";
  const client = new DataPlaneClient({
    baseUrl: "http://orchestrator.test",
    credential: () => credential,
    fetchImpl: ((input: URL | Request | string, init?: RequestInit) => {
      const request: RecordedRequest = {
        method: init?.method ?? "GET",
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      requests.push(request);
      return Promise.resolve(respond(request));
    }) as typeof fetch,
  });
  return {
    client,
    requests,
    setCredential: (c: string) => (credential = c),
  } as unknown as {
    client: DataPlaneClient;
    requests: RecordedRequest[];
  };
}

Deno.test("DataPlaneClient: presents the bearer credential on every request", async () => {
  const { client, requests } = clientWith(() =>
    new Response(new Uint8Array([1, 2, 3]))
  );
  await client.readArtifact("/data/t/m/n/1");
  assertEquals(requests[0].authorization, "Bearer cred-1");
});

Deno.test("DataPlaneClient: resource and writer-open bodies carry write overrides (swamp-club#3574)", async () => {
  const { client, requests } = clientWith((req) =>
    req.url.endsWith("/data/writers")
      ? Response.json({ writerId: "w-1", dataId: "d" })
      : Response.json({ dataId: "d", version: 1 })
  );
  await client.writeResource({
    specName: "result",
    name: "result",
    data: { ok: true },
    overrides: { tags: { provider: "claude" }, lifetime: "7d" },
  });
  await client.openWriter({
    specName: "log",
    name: "log",
    overrides: { contentType: "text/plain", tags: { probe: "file" } },
  });
  assertEquals(JSON.parse(requests[0].body!), {
    specName: "result",
    name: "result",
    data: { ok: true },
    overrides: { tags: { provider: "claude" }, lifetime: "7d" },
  });
  assertEquals(JSON.parse(requests[1].body!), {
    specName: "log",
    name: "log",
    overrides: { contentType: "text/plain", tags: { probe: "file" } },
  });
});

Deno.test("DataPlaneClient: artifact reads cache by immutable content path", async () => {
  const { client, requests } = clientWith(() =>
    new Response(new TextEncoder().encode("bytes"))
  );
  const first = await client.readArtifact("/data/t/m/n/1");
  const second = await client.readArtifact("/data/t/m/n/1");
  assertEquals(new TextDecoder().decode(first), "bytes");
  assertEquals(first, second);
  assertEquals(requests.length, 1);
  assertEquals(client.cachedArtifactCount, 1);
});

Deno.test("DataPlaneClient: non-OK responses surface status and detail", async () => {
  const { client } = clientWith(() =>
    new Response(JSON.stringify({ error: "no lease" }), { status: 400 })
  );
  const error = await assertRejects(
    () => client.writeResource({ specName: "out", name: "x", data: {} }),
    Error,
  );
  assertStringIncludes(error.message, "400");
  assertStringIncludes(error.message, "no lease");
});

Deno.test("DataPlaneClient: writer protocol routes and bodies", async () => {
  const { client, requests } = clientWith((req) => {
    if (req.url.endsWith("/data/writers")) {
      return new Response(JSON.stringify({ writerId: "w-1", dataId: "d" }));
    }
    if (req.url.includes("/line")) {
      return new Response(JSON.stringify({ ok: true }));
    }
    return new Response(
      JSON.stringify({
        dataId: "d",
        name: "log",
        specName: "log",
        kind: "file",
        version: 1,
        size: 5,
        tags: {},
      }),
    );
  });
  const opened = await client.openWriter({ specName: "log", name: "log" });
  assertEquals(opened.writerId, "w-1");
  await client.writeLine("w-1", "a log line");
  const handle = await client.finalizeWriter("w-1");
  assertEquals(handle.kind, "file");
  assertEquals(requests.map((r) => new URL(r.url).pathname), [
    "/data/writers",
    "/data/writers/w-1/line",
    "/data/writers/w-1/finalize",
  ]);
  assertEquals(requests[1].body, "a log line");
});

Deno.test("DataPlaneClient: acknowledged append survives response body cleanup failure", async () => {
  const { client, requests } = clientWith(() =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("connection reset"));
        },
      }),
      { status: 200 },
    )
  );
  await client.writeLine("w-1", "committed line");
  assertEquals(requests.length, 1);
});

Deno.test("DataPlaneClient: bundle and asset fetch paths are fingerprint-keyed", async () => {
  const { client, requests } = clientWith((req) => {
    if (req.url.endsWith("/files")) {
      return new Response(JSON.stringify({ files: ["a.txt"] }));
    }
    return new Response("export {};");
  });
  await client.fetchBundle("fp-1");
  await client.listAssets("fp-1");
  await client.fetchAsset("fp-1", "templates/report.html");
  assertEquals(requests.map((r) => new URL(r.url).pathname), [
    "/bundle/fp-1",
    "/bundle/fp-1/files",
    "/bundle/fp-1/file/templates/report.html",
  ]);
});

Deno.test("DataPlaneClient: listAssets returns the executables and withheld assets, empty when the orchestrator sends none", async () => {
  const withheld = [{
    relPath: "bin/link",
    field: "binaries",
    reason: "a symlink",
  }];
  let body: Record<string, unknown> = {
    files: ["bin/tool", "a.json"],
    executables: ["bin/tool"],
    withheld,
  };
  const { client } = clientWith(() => new Response(JSON.stringify(body)));
  assertEquals(await client.listAssets("fp-1"), {
    files: ["bin/tool", "a.json"],
    executables: ["bin/tool"],
    withheld,
  });
  body = { files: ["a.json"] };
  assertEquals(await client.listAssets("fp-1"), {
    files: ["a.json"],
    executables: [],
    withheld: [],
  });
});

Deno.test("DataPlaneClient: artifact cache evicts oldest entries at capacity", async () => {
  let fetchCount = 0;
  const client = new DataPlaneClient({
    baseUrl: "http://test",
    credential: () => "c",
    maxCacheEntries: 2,
    fetchImpl: (() => {
      fetchCount++;
      return Promise.resolve(
        new Response(new Uint8Array([fetchCount])),
      );
    }) as unknown as typeof fetch,
  });
  await client.readArtifact("/a");
  await client.readArtifact("/b");
  assertEquals(client.cachedArtifactCount, 2);
  assertEquals(fetchCount, 2);

  await client.readArtifact("/c");
  assertEquals(client.cachedArtifactCount, 2);
  assertEquals(fetchCount, 3);

  await client.readArtifact("/a");
  assertEquals(fetchCount, 4);

  await client.readArtifact("/c");
  assertEquals(fetchCount, 4);
});

Deno.test("createDataPlaneFetch: uses the base fetch when no CA is configured", () => {
  const baseFetch = (() => Promise.resolve(new Response())) as typeof fetch;
  let clientsCreated = 0;
  const createClient = () => {
    clientsCreated++;
    return {} as Deno.HttpClient;
  };

  for (const caCerts of [undefined, []]) {
    assertEquals(
      createDataPlaneFetch(caCerts, createClient, baseFetch),
      baseFetch,
    );
  }
  assertEquals(clientsCreated, 0);
});

Deno.test("createDataPlaneFetch: every data-plane request trusts the configured CA", async () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const httpClient = {} as Deno.HttpClient;
  const clientOptions: Deno.CreateHttpClientOptions[] = [];
  const seen: Array<RequestInit & { client?: Deno.HttpClient }> = [];
  const dataPlaneFetch = createDataPlaneFetch(
    [pem],
    (options) => {
      clientOptions.push(options);
      return httpClient;
    },
    ((
      _input: URL | Request | string,
      init?: RequestInit & { client?: Deno.HttpClient },
    ) => {
      seen.push(init ?? {});
      return Promise.resolve(new Response(new Uint8Array([1])));
    }) as typeof fetch,
  );
  const client = new DataPlaneClient({
    baseUrl: "https://orchestrator.test",
    credential: () => "cred-1",
    fetchImpl: dataPlaneFetch,
  });

  await client.readArtifact("/data/t/m/n/1");
  await client.fetchBundle("fp-1");

  assertEquals(clientOptions, [{ caCerts: [pem] }]);
  assertEquals(seen.length, 2);
  for (const init of seen) {
    assertEquals(init.client, httpClient);
    assertEquals(
      new Headers(init.headers).get("authorization"),
      "Bearer cred-1",
    );
  }
  assertEquals(seen.map((init) => init.method), ["GET", "GET"]);
});

Deno.test("dataPlaneUrlFromConnectUrl: maps ws→http and wss→https", () => {
  assertEquals(
    dataPlaneUrlFromConnectUrl("ws://orch.internal:4000"),
    "http://orch.internal:4000/",
  );
  assertEquals(
    dataPlaneUrlFromConnectUrl("wss://orch.internal:4443/path?x=1"),
    "https://orch.internal:4443/",
  );
});

Deno.test("dataPlaneUrlFromConnectUrl: keeps a declared prefix that starts the connect path", () => {
  const cases: Array<[string, string | undefined, string]> = [
    ["wss://h/w/x", undefined, "https://h/"],
    ["wss://h/ws", undefined, "https://h/"],
    ["ws://h:9090", undefined, "http://h:9090/"],
    ["wss://h/w/x", "/w/x", "https://h/w/x/"],
    ["wss://h/w/x/", "/w/x", "https://h/w/x/"],
    ["wss://h/w/x", "/w/x/", "https://h/w/x/"],
    ["wss://h/w/x/ws", "/w/x", "https://h/w/x/"],
    ["wss://h/w/x", "/", "https://h/"],
    ["wss://h/w/x", "", "https://h/"],
    ["wss://h/ws", "/w/x", "https://h/"],
    ["wss://h/w/xy", "/w/x", "https://h/"],
    ["wss://h/w", "/w/x", "https://h/"],
    ["wss://h", "/w/x", "https://h/"],
    ["wss://h/w/x", "w/x", "https://h/"],
  ];
  for (const [connectUrl, forwardedPrefix, expected] of cases) {
    assertEquals(
      dataPlaneUrlFromConnectUrl(connectUrl, forwardedPrefix),
      expected,
      `${connectUrl} with ${forwardedPrefix}`,
    );
  }
});

function clientAt(
  baseUrl: string,
): { client: DataPlaneClient; urls: string[] } {
  const urls: string[] = [];
  const client = new DataPlaneClient({
    baseUrl,
    credential: () => "cred",
    fetchImpl: ((input: URL | Request | string) => {
      urls.push(String(input));
      return Promise.resolve(new Response(new Uint8Array([1])));
    }) as typeof fetch,
  });
  return { client, urls };
}

Deno.test("DataPlaneClient: a base with no path sends the same URLs as before", async () => {
  for (const baseUrl of ["http://orch:9090", "http://orch:9090/"]) {
    const { client, urls } = clientAt(baseUrl);
    await client.readArtifact("/data/t/m/n/1");
    await client.deleteResource({ name: "result" });
    assertEquals(urls, [
      "http://orch:9090/data/t/m/n/1",
      "http://orch:9090/data/resource",
    ]);
  }
});

Deno.test("DataPlaneClient: joins each route onto the base path", async () => {
  for (const baseUrl of ["https://h/w/x", "https://h/w/x/"]) {
    const { client, urls } = clientAt(baseUrl);
    await client.readArtifact("/data/t/m/n/1");
    await client.deleteResource({ name: "result" });
    assertEquals(urls, [
      "https://h/w/x/data/t/m/n/1",
      "https://h/w/x/data/resource",
    ]);
  }
});

Deno.test("DataPlaneClient: a route with dot segments cannot leave the base path", async () => {
  const { client, urls } = clientAt("https://h/w/x/");
  await assertRejects(
    () => client.readArtifact("/data/../../y/data/t"),
    Error,
    "leaves the base path",
  );
  assertEquals(urls, []);
});

Deno.test("DataPlaneClient: a route keeps its query and a colon in its first segment", async () => {
  const { client, urls } = clientAt("https://h/w/x/");
  await client.readArtifact("/data/t/m/n/1?inline=1");
  await client.readArtifact("/a:b/c");
  assertEquals(urls, [
    "https://h/w/x/data/t/m/n/1?inline=1",
    "https://h/w/x/a:b/c",
  ]);
});

function slowClient(options: {
  answerAfterMs: number;
  timeoutMs: number;
  writeTimeoutMs: number;
}): DataPlaneClient {
  const handle = JSON.stringify({
    writerId: "w-1",
    dataId: "d",
    name: "result",
    specName: "result",
    kind: "resource",
    version: 1,
    size: 2,
    tags: {},
  });
  return new DataPlaneClient({
    baseUrl: "http://orchestrator.test",
    credential: () => "cred-1",
    timeoutMs: options.timeoutMs,
    writeTimeoutMs: options.writeTimeoutMs,
    fetchImpl: ((_input: URL | Request | string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init?.signal ?? undefined;
        const timer = setTimeout(
          () =>
            resolve(new Response(handle)),
          options.answerAfterMs,
        );
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        }, { once: true });
      })) as typeof fetch,
  });
}

Deno.test("DataPlaneClient: a write serve answers after the read timeout still succeeds", async () => {
  // the read bound fires long before serve answers; writes must not use it, or
  // a step whose data serve saved fails
  const client = slowClient({
    answerAfterMs: 50,
    timeoutMs: 5,
    writeTimeoutMs: 60_000,
  });
  const written = await client.writeResource({
    specName: "result",
    name: "result",
    data: { ok: true },
  });
  assertEquals(written.version, 1);
  const opened = await client.openWriter({ specName: "log", name: "log" });
  assertEquals(opened.writerId, "w-1");
  await client.writeLine("w-1", "a line");
  const finalized = await client.finalizeWriter("w-1");
  assertEquals(finalized.dataId, "d");
  await client.deleteResource({ name: "result" });
});

Deno.test("DataPlaneClient: a write past the write timeout names the route and that serve may have saved it", async () => {
  const client = slowClient({
    answerAfterMs: 60_000,
    timeoutMs: 60_000,
    writeTimeoutMs: 5,
  });
  const error = await assertRejects(
    () =>
      client.writeResource({
        specName: "result",
        name: "result",
        data: { ok: true },
      }),
    Error,
  );
  assertEquals(
    error.message,
    "Serve did not answer POST /data/resource within 0.005s; serve may still have saved this write",
  );
});

Deno.test("DataPlaneClient: a read past the read timeout fails at the read bound", async () => {
  const client = slowClient({
    answerAfterMs: 60_000,
    timeoutMs: 5,
    writeTimeoutMs: 60_000,
  });
  const error = await assertRejects(
    () => client.readArtifact("/data/t/m/result/1"),
    Error,
  );
  assertEquals(
    error.message,
    "Serve did not answer GET /data/t/m/result/1 within 0.005s; set SWAMP_WORKER_QUERY_TIMEOUT_MS on the worker to wait longer",
  );
});

Deno.test("DataPlaneClient: a data query past the read timeout names the variable that raises it", async () => {
  const client = slowClient({
    answerAfterMs: 60_000,
    timeoutMs: 5,
    writeTimeoutMs: 60_000,
  });
  const error = await assertRejects(
    () => client.queryData({ predicate: 'modelName == "m"' }),
    Error,
  );
  assertEquals(
    error.message,
    "Serve did not answer POST /data/query within 0.005s; set SWAMP_WORKER_QUERY_TIMEOUT_MS on the worker to wait longer",
  );
});

Deno.test("resolveDataPlaneTimeoutMs: a positive integer replaces the default and anything else keeps it", () => {
  const cases: Array<[string | undefined, number]> = [
    [undefined, DATA_PLANE_TIMEOUT_MS],
    ["", DATA_PLANE_TIMEOUT_MS],
    ["180000", 180_000],
    [" 90000 ", 90_000],
    ["0", DATA_PLANE_TIMEOUT_MS],
    ["-5", DATA_PLANE_TIMEOUT_MS],
    ["1.5", DATA_PLANE_TIMEOUT_MS],
    ["90s", DATA_PLANE_TIMEOUT_MS],
    ["1e6", DATA_PLANE_TIMEOUT_MS],
    ["2147483647", 2_147_483_647],
    ["2147483648", DATA_PLANE_TIMEOUT_MS],
    ["99999999999999999999", DATA_PLANE_TIMEOUT_MS],
  ];
  for (const [value, expected] of cases) {
    assertEquals(
      withMockedEnv(
        { [WORKER_QUERY_TIMEOUT_ENV_VAR]: value },
        resolveDataPlaneTimeoutMs,
      ),
      expected,
      `value ${JSON.stringify(value)}`,
    );
  }
});

Deno.test("DataPlaneClient: a cancelled write keeps the caller's abort reason", async () => {
  await withCapturedSpans(async (spans) => {
    installExecutionObserver();
    try {
      const client = slowClient({
        answerAfterMs: 60_000,
        timeoutMs: 60_000,
        writeTimeoutMs: 60_000,
      });
      const controller = new AbortController();
      const pending = client.writeResource(
        { specName: "result", name: "result", data: { ok: true } },
        controller.signal,
      );
      const reason = new Error("step cancelled");
      controller.abort(reason);
      const error = await assertRejects(() => pending, Error);
      assertEquals(error, reason);
      assertEquals(
        findSpan(spans, "swamp.data.client").attributes["swamp.outcome"],
        "cancelled",
      );
    } finally {
      uninstallExecutionObserver();
    }
  });
});

Deno.test("DataPlaneClient: caller cancellation during the response body preserves its reason and outcome", async () => {
  await withCapturedSpans(async (spans) => {
    installExecutionObserver();
    const controller = new AbortController();
    const reason = new Error("step cancelled during body");
    const { client } = clientWith(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(stream) {
            controller.abort(reason);
            stream.error(reason);
          },
        }),
      )
    );
    try {
      const error = await assertRejects(() =>
        client.readArtifact("/data/t/m/n/1", controller.signal)
      );
      assertEquals(error, reason);
      assertEquals(
        findSpan(spans, "swamp.data.client").attributes["swamp.outcome"],
        "cancelled",
      );
    } finally {
      uninstallExecutionObserver();
    }
  });
});

Deno.test("DataPlaneClient.loadSecrets: asks for each distinct reference once, in requests the route admits, and keys the values by reference", async () => {
  const { client, requests } = clientWith((req) => {
    const { references } = JSON.parse(req.body!) as {
      references: { vaultName: string; key: string }[];
    };
    return Response.json({
      values: references.map(({ vaultName, key }) => ({
        vaultName,
        key,
        value: `${key}-value`,
      })),
    });
  });
  const references = [
    ...Array.from(
      { length: MAX_DISPATCH_SECRET_LOADS + 2 },
      (_, i) => ({ vaultName: "v", key: `k${i}` }),
    ),
    { vaultName: "v", key: "k0" },
    ...Array.from({ length: MAX_DISPATCH_SECRET_CLAIMS + 1 }, (_, i) => ({
      vaultName: "w",
      key: `field${i}`,
      resource: { name: `state-${i}`, version: 1 },
    })),
  ];
  const values = await client.loadSecrets(references);

  assertEquals(values.size, MAX_DISPATCH_SECRET_LOADS + 2 + 17);
  assertEquals(
    values.get(secretReadKey({ vaultName: "v", key: "k0" })),
    "k0-value",
  );
  assertEquals(
    requests.every((r) => r.url.endsWith(DISPATCH_SECRETS_PATH)),
    true,
  );
  assertEquals(requests.every((r) => r.method === "POST"), true);
  assertEquals(
    requests.every((r) => r.authorization === "Bearer cred-1"),
    true,
  );
  for (const request of requests) {
    const parsed = DispatchSecretLoadRequestSchema.safeParse(
      JSON.parse(request.body!),
    );
    assertEquals(parsed.success, true);
  }
  const asked = requests.flatMap((r) =>
    (JSON.parse(r.body!) as { references: unknown[] }).references
  );
  assertEquals(asked.length, MAX_DISPATCH_SECRET_LOADS + 2 + 17);
});

Deno.test("DataPlaneClient.loadSecrets: a refusal names its code and reference, never the reply's text or a value", async () => {
  for (
    const [status, body, code] of [
      [403, {
        error: "leaked-text",
        code: "not_in_dispatch",
        reference: { vaultName: "v", key: "k" },
      }, "not_in_dispatch"],
      [403, {
        error: "leaked-text",
        code: "reserved_secret",
        reference: { vaultName: "v", key: "worker-token-w" },
      }, "reserved_secret"],
      [410, { error: "leaked-text", code: "access_ended" }, "access_ended"],
      [
        401,
        { error: "leaked-text", code: "unauthenticated" },
        "unauthenticated",
      ],
      [500, { error: "leaked-text", unexpected: true }, "malformed_reply"],
    ] as const
  ) {
    const { client } = clientWith(() => Response.json(body, { status }));
    const error = await assertRejects(
      () => client.loadSecrets([{ vaultName: "v", key: "k" }]),
      DispatchSecretLoadError,
    );
    assertEquals(error.code, code);
    assertEquals(error.status, status);
    assertEquals(error.message.includes("leaked-text"), false);
    if (code === "not_in_dispatch") {
      assertEquals(error.reference, { vaultName: "v", key: "k" });
      assertStringIncludes(error.message, "secret 'k' from vault 'v'");
    }
    if (code === "reserved_secret") {
      assertStringIncludes(
        error.message,
        "secret 'worker-token-w' from vault 'v' for this dispatch (reserved_secret, HTTP 403): serve never releases",
      );
      assertStringIncludes(
        error.message,
        "from any vault or for any principal",
      );
    } else {
      assertEquals(error.message.includes("serve never releases"), false);
    }
  }
  const { client } = clientWith(() =>
    Response.json({ values: [{ vaultName: "v", key: "k" }] })
  );
  const malformed = await assertRejects(
    () => client.loadSecrets([{ vaultName: "v", key: "k" }]),
    DispatchSecretLoadError,
  );
  assertEquals(malformed.code, "malformed_reply");
});

function chunkedResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index++]));
        } else {
          controller.close();
        }
      },
    }),
    { status, headers: { "content-type": "application/x-ndjson" } },
  );
}

Deno.test("DataPlaneClient.queryData: posts the query and reassembles records split across chunks", async () => {
  const { client, requests } = clientWith(() =>
    chunkedResponse([
      '{"item":{"id":"a","te',
      'xt":"x\\ny"}}\n{"item":',
      '{"id":"b"}}\n{"count"',
      ":2}\n",
    ])
  );
  const records = await client.queryData({
    predicate: 'modelName == "m"',
    options: { loadAttributes: true },
  });
  assertEquals(records, [{ id: "a", text: "x\ny" }, { id: "b" }]);
  assertEquals(requests.length, 1);
  assertEquals(requests[0].method, "POST");
  assertEquals(requests[0].url, "http://orchestrator.test/data/query");
  assertEquals(JSON.parse(requests[0].body!), {
    predicate: 'modelName == "m"',
    options: { loadAttributes: true },
  });
});

Deno.test("DataPlaneClient.readOutputList: reads an empty list and accepts a trailer without a final newline", async () => {
  const { client, requests } = clientWith(() =>
    chunkedResponse(['{"count":0}'])
  );
  assertEquals(await client.readOutputList({ modelType: "t" }), []);
  assertEquals(requests[0].url, "http://orchestrator.test/data/outputs");
});

Deno.test("DataPlaneClient.queryData: a body cut off before its trailer is an error, not a short result", async () => {
  const cutAfterRecord = clientWith(() =>
    chunkedResponse(['{"item":1}\n{"item":2}\n'])
  );
  await assertRejects(
    () => cutAfterRecord.client.queryData({ predicate: "true" }),
    Error,
    "ended before its trailer",
  );
  const cutMidLine = clientWith(() =>
    chunkedResponse(['{"item":1}\n{"item":{"id"'])
  );
  await assertRejects(
    () => cutMidLine.client.queryData({ predicate: "true" }),
    Error,
    "cut off",
  );
});

Deno.test("DataPlaneClient.queryData: a trailer count that disagrees with the records is an error", async () => {
  const { client } = clientWith(() =>
    chunkedResponse(['{"item":1}\n{"count":2}\n'])
  );
  await assertRejects(
    () => client.queryData({ predicate: "true" }),
    Error,
    "announced 2 records but sent 1",
  );
});

Deno.test("DataPlaneClient.queryData: a line that is neither a record nor a trailer is an error", async () => {
  const { client } = clientWith(() =>
    chunkedResponse(['{"other":true}\n{"count":0}\n'])
  );
  await assertRejects(
    () => client.queryData({ predicate: "true" }),
    Error,
    "neither a record nor its trailer",
  );
});

Deno.test("DataPlaneClient.queryData: a refusal names the route and status", async () => {
  const { client } = clientWith(() =>
    new Response(
      JSON.stringify({ error: "Query predicate exceeds maximum length" }),
      {
        status: 400,
      },
    )
  );
  await assertRejects(
    () => client.queryData({ predicate: "true" }),
    Error,
    "Data plane POST /data/query failed (400)",
  );
});

Deno.test("DataPlaneClient.queryData: reassembles a record spread over many chunks, with newlines on chunk boundaries", async () => {
  const big = { id: "big", pad: "z".repeat(50_000) };
  const text = JSON.stringify({ item: big }) + "\n" +
    JSON.stringify({ item: { id: "next" } }) + "\n" + '{"count":2}\n';
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += 97) chunks.push(text.slice(i, i + 97));
  const firstNewline = text.indexOf("\n");
  const boundary = [
    text.slice(0, firstNewline),
    text.slice(firstNewline, firstNewline + 1),
    text.slice(firstNewline + 1),
  ];
  for (const split of [chunks, boundary]) {
    const { client } = clientWith(() => chunkedResponse(split));
    assertEquals(await client.queryData({ predicate: "true" }), [big, {
      id: "next",
    }]);
  }
});

interface HeldRequest {
  method: string;
  path: string;
  headers: Headers;
  fetch: number;
  signal: AbortSignal;
  reply: (response: Response) => void;
}

/** every request waits for the test's reply, and says which fetch carried it */
function heldClient(options: Partial<DataPlaneClientOptions> = {}) {
  const requests: HeldRequest[] = [];
  let fetches = 0;
  const makeFetch = () => {
    const fetch = fetches++;
    return ((input: URL | Request | string, init?: RequestInit) => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason));
      requests.push({
        method: init!.method!,
        path: new URL(String(input)).pathname,
        headers: new Headers(init!.headers),
        fetch,
        signal,
        reply: resolve,
      });
      return promise;
    }) as typeof globalThis.fetch;
  };
  const client = new DataPlaneClient({
    baseUrl: "http://orchestrator.test",
    credential: () => "cred",
    fetchImpl: makeFetch(),
    freshFetch: makeFetch,
    writeOnce: true,
    ...options,
  });
  return { client, requests };
}

const RESOURCE = { specName: "s", name: "n", data: {} };

Deno.test("DataPlaneClient: a reconnect sends an unanswered write again, under its number, on a new connection (swamp-club#6430)", async () => {
  const { client, requests } = heldClient();
  const write = client.writeResource(RESOURCE);
  client.reconnected();
  assertEquals(requests.map((r) => r.fetch), [0, 1]);
  assertEquals(
    requests.map((r) => r.headers.get(WRITE_SEQ_HEADER)),
    ["1", "1"],
  );
  requests[1].reply(Response.json({ version: 1 }));
  assertEquals((await write).version, 1);
  assertEquals(requests[0].signal.aborted, true);
  client.reconnected();
  assertEquals(requests.length, 2);
});

Deno.test("DataPlaneClient: each write names the lowest number still without a reply", async () => {
  const { client, requests } = heldClient();
  const first = client.writeResource(RESOURCE);
  const second = client.deleteResource({ name: "n" });
  requests[1].reply(new Response(null, { status: 204 }));
  await second;
  const third = client.writeLine("w", "line");
  requests[0].reply(Response.json({}));
  await first;
  const fourth = client.finalizeWriter("w");
  assertEquals(
    requests.map((r) => [
      r.headers.get(WRITE_SEQ_HEADER),
      r.headers.get(WRITE_OPEN_FROM_HEADER),
    ]),
    [["1", "1"], ["2", "1"], ["3", "1"], ["4", "3"]],
  );
  requests[2].reply(new Response("{}"));
  requests[3].reply(Response.json({}));
  await Promise.all([third, fourth]);
});

Deno.test("DataPlaneClient: a serve that cannot run a write once is sent it once, unnumbered, while a read is still repeated", async () => {
  const { client, requests } = heldClient({ writeOnce: false });
  const write = client.writeResource(RESOURCE);
  const read = client.queryData({ predicate: "true" });
  client.reconnected();
  assertEquals(requests.map((r) => r.path), [
    "/data/resource",
    "/data/query",
    "/data/query",
  ]);
  assertEquals(requests[0].headers.has(WRITE_SEQ_HEADER), false);
  requests[0].reply(Response.json({}));
  requests[2].reply(new Response('{"count":0}\n'));
  await Promise.all([write, read]);
});

Deno.test("DataPlaneClient: an upload whose reply was lost ends with the file serve saved, and is never sent again (swamp-club#6430)", async () => {
  const { client, requests } = heldClient({ uploadCheckMs: 1 });
  const upload = client.writeContent("w", "content");
  client.reconnected();
  assertEquals(requests.map((r) => [r.method, r.path]), [
    ["POST", "/data/writers/w/content"],
    ["GET", "/data/writers/w"],
  ]);
  requests[1].reply(
    Response.json({ state: "saved", receivedBytes: 7, handle: { version: 3 } }),
  );
  assertEquals((await upload).version, 3);
  assertEquals(requests[0].signal.aborted, true);
});

Deno.test("DataPlaneClient: an upload that stopped arriving is discarded, and the error says it was not saved (swamp-club#6430)", async () => {
  const { client, requests } = heldClient({
    uploadCheckMs: 1,
    uploadStallMs: 1,
  });
  const upload = client.writeContent("w", "content");
  upload.catch(() => {});
  client.reconnected();
  let answered = 1;
  await waitFor(() => {
    for (; answered < requests.length; answered++) {
      requests[answered].reply(
        Response.json(
          requests[answered].method === "DELETE"
            ? { state: "failed", receivedBytes: 2, error: "discarded" }
            : { state: "receiving", receivedBytes: 2 },
        ),
      );
    }
    return requests.at(-1)!.method === "DELETE";
  }, "the upload was discarded");
  await assertRejects(() => upload, Error, "the file was not saved");
  assertEquals(
    requests.filter((r) => r.path.endsWith("/content")).length,
    1,
  );
});

Deno.test("DataPlaneClient: an upload still getting through after a reconnect finishes by its own reply", async () => {
  const { client, requests } = heldClient({ uploadCheckMs: 1 });
  const upload = client.writeContent("w", "content");
  client.reconnected();
  requests[1].reply(Response.json({ state: "saving", receivedBytes: 7 }));
  requests[0].reply(Response.json({ version: 9 }));
  assertEquals((await upload).version, 9);
});

Deno.test("DataPlaneClient: a cancel ends an upload being checked with the caller's reason", async () => {
  const cancel = new AbortController();
  const { client } = heldClient();
  const upload = client.writeContent("w", "content", cancel.signal);
  client.reconnected();
  cancel.abort(new DOMException("step cancelled", "AbortError"));
  await assertRejects(() => upload, DOMException, "step cancelled");
});

Deno.test("DataPlaneClient: an upload serve no longer knows of ends instead of being checked for good (swamp-club#6430)", async () => {
  const { client, requests } = heldClient({ uploadCheckMs: 1 });
  const upload = client.writeContent("w", "content");
  upload.catch(() => {});
  client.reconnected();
  requests[1].reply(new Response("Unknown writer 'w'", { status: 404 }));
  await assertRejects(() => upload, Error, "whether it was saved is unknown");
  assertEquals(requests.length, 2);
});

Deno.test("DataPlaneClient: writes that fall silent are sent again under their numbers on one new connection, with one repeat of each open at a time (swamp-club#6444)", async () => {
  const { client, requests } = heldClient({
    writeSilentMs: 1,
    writeResendMs: 1,
  });
  const writes = [client.writeResource(RESOURCE), client.writeLine("w", "x")];
  await waitFor(() => requests.length >= 8, "each was sent again repeatedly");
  const seqs = requests.map((r) => r.headers.get(WRITE_SEQ_HEADER));
  assertEquals([...new Set(seqs)].sort(), ["1", "2"]);
  // the two first repeats share the connection that replaced the silent one
  assertEquals(requests.slice(0, 4).map((r) => r.fetch), [0, 0, 1, 1]);
  for (const seq of ["1", "2"]) {
    const open = requests.filter((r) =>
      r.headers.get(WRITE_SEQ_HEADER) === seq && !r.signal.aborted
    );
    assertEquals(open.length, 2);
  }
  // the slow original still wins
  requests[0].reply(Response.json({ version: 5 }));
  requests[1].reply(new Response("{}"));
  const [saved] = await Promise.all(writes);
  assertEquals((saved as { version: number }).version, 5);
  assertEquals(requests.every((r, i) => i < 2 || r.signal.aborted), true);
});

Deno.test("DataPlaneClient: silence repeats no read, and no write serve cannot run once", async () => {
  const silence = { writeSilentMs: 1, writeResendMs: 1 };
  const old = heldClient({ ...silence, writeOnce: false });
  const write = old.client.writeResource(RESOURCE);
  const current = heldClient(silence);
  const read = current.client.queryData({ predicate: "true" });
  const other = current.client.writeResource(RESOURCE);
  // the numbered write's repeats show that the silence has passed
  await waitFor(() => current.requests.length >= 4, "the write was repeated");
  assertEquals(old.requests.length, 1);
  assertEquals(
    current.requests.filter((r) => r.path === "/data/query").length,
    1,
  );
  old.requests[0].reply(Response.json({}));
  current.requests[0].reply(new Response('{"count":0}\n'));
  current.requests[1].reply(Response.json({}));
  await Promise.all([write, read, other]);
});

Deno.test("DataPlaneClient: an upload that falls silent is checked on a new connection, and is never sent again (swamp-club#6444)", async () => {
  const { client, requests } = heldClient({ writeSilentMs: 1 });
  const upload = client.writeContent("w", "content");
  await waitFor(() => requests.length === 2, "the upload was checked");
  assertEquals(requests.map((r) => [r.method, r.fetch]), [
    ["POST", 0],
    ["GET", 1],
  ]);
  requests[1].reply(
    Response.json({ state: "saved", receivedBytes: 7, handle: { version: 3 } }),
  );
  assertEquals((await upload).version, 3);
});

Deno.test("DataPlaneClient: loadSourceConfig posts the run's credential, and a refusal leaves the reply's text out", async () => {
  const requests: [string, string, string | null][] = [];
  let reply = () => Response.json({ config: { a: 1 }, secrets: ["zq"] });
  const client = new DataPlaneClient({
    baseUrl: "http://serve.test",
    credential: () => "run-credential",
    fetchImpl: (input, init) => {
      const request = new Request(input, init);
      requests.push([
        request.method,
        new URL(request.url).pathname,
        request.headers.get("authorization"),
      ]);
      return Promise.resolve(reply());
    },
  });
  assertEquals(await client.loadSourceConfig(), {
    config: { a: 1 },
    secrets: ["zq"],
  });
  assertEquals(requests, [
    ["POST", "/data/source-config", "Bearer run-credential"],
  ]);
  for (
    const refused of [
      () => new Response("zq-text", { status: 403 }),
      () => Response.json({ config: "zq-text" }),
    ]
  ) {
    reply = refused;
    const error = await assertRejects(() => client.loadSourceConfig(), Error);
    assertEquals(error.message.includes("zq-text"), false);
  }
});

Deno.test("DataPlaneClient.streamArtifact: yields the body in chunks without caching it", async () => {
  const parts = ['{"a":', "[1,2", "]}"].map((p) => new TextEncoder().encode(p));
  const { client, requests } = clientWith(() =>
    new Response(ReadableStream.from(parts))
  );
  const chunks: Uint8Array[] = [];
  for await (const chunk of client.streamArtifact("/data/t/m/n/1")) {
    chunks.push(chunk);
  }
  assertEquals(chunks.length, 3);
  assertEquals(
    chunks.map((c) => new TextDecoder().decode(c)).join(""),
    '{"a":[1,2]}',
  );
  assertEquals(client.cachedArtifactCount, 0);
  for await (const _ of client.streamArtifact("/data/t/m/n/1")) {
    // drain
  }
  assertEquals(requests.length, 2);
});

Deno.test("DataPlaneClient.streamArtifact: a body that fails mid-stream rejects, never ends short", async () => {
  const failure = new Error("connection reset");
  let reads = 0;
  const { client } = clientWith(() =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads++ === 0) controller.enqueue(new Uint8Array([0x7b]));
          else controller.error(failure);
        },
      }),
    )
  );
  const error = await assertRejects(async () => {
    for await (const _ of client.streamArtifact("/data/t/m/n/1")) {
      // drain
    }
  });
  assertEquals(error, failure);
});

Deno.test("DataPlaneClient.streamArtifact: serves an already cached artifact from the cache", async () => {
  const { client, requests } = clientWith(() =>
    new Response(new TextEncoder().encode("cached"))
  );
  await client.readArtifact("/data/t/m/n/1");
  const chunks: Uint8Array[] = [];
  for await (const chunk of client.streamArtifact("/data/t/m/n/1")) {
    chunks.push(chunk);
  }
  assertEquals(new TextDecoder().decode(chunks[0]), "cached");
  assertEquals(requests.length, 1);
});

function streamingClient(options: {
  timeoutMs: number;
  body: () => ReadableStream<Uint8Array>;
}): DataPlaneClient {
  return new DataPlaneClient({
    baseUrl: "http://orchestrator.test",
    credential: () => "cred-1",
    timeoutMs: options.timeoutMs,
    fetchImpl: ((_input: URL | Request | string, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      const body = options.body();
      signal?.addEventListener(
        "abort",
        () => body.cancel(signal.reason).catch(() => {}),
        { once: true },
      );
      return Promise.resolve(new Response(body));
    }) as typeof fetch,
  });
}

Deno.test("DataPlaneClient.streamArtifact: a consumer slower than the read bound still gets every chunk", async () => {
  const parts = ["a", "b", "c"].map((p) => new TextEncoder().encode(p));
  const client = streamingClient({
    timeoutMs: 200,
    body: () => ReadableStream.from(parts),
  });
  const seen: string[] = [];
  for await (const chunk of client.streamArtifact("/data/t/m/n/1")) {
    seen.push(new TextDecoder().decode(chunk));
    // the caller holds each chunk past the bound before asking for the next
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assertEquals(seen, ["a", "b", "c"]);
});

Deno.test("DataPlaneClient.streamArtifact: serve going quiet mid-body fails at the read bound with a named error", async () => {
  const client = streamingClient({
    timeoutMs: 200,
    body: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x7b]));
        },
      }),
  });
  const error = await assertRejects(async () => {
    for await (const _ of client.streamArtifact("/data/t/m/n/1")) {
      // drain
    }
  }, Error);
  assertEquals(
    error.message,
    "Serve sent no data for GET /data/t/m/n/1 within 0.2s; set SWAMP_WORKER_QUERY_TIMEOUT_MS on the worker to wait longer",
  );
});

Deno.test("DataPlaneClient.streamArtifact: a caller that stops early cancels the body", async () => {
  let cancelled = false;
  const client = streamingClient({
    timeoutMs: 60_000,
    body: () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
        cancel() {
          cancelled = true;
        },
      }),
  });
  for await (const _ of client.streamArtifact("/data/t/m/n/1")) break;
  assertEquals(cancelled, true);
});
