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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { ServeUpstreamTarget } from "../src/domain/datastore_v3/serve_upstream.ts";
import { serveDatastoreClientFor } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import {
  closeSharedServeHttp,
  serveHealthUrl,
  sharedServeHttpFor,
} from "../src/infrastructure/datastore_v3/serve_shared_http.ts";
import {
  closeServeLockClients,
  createServeLock,
} from "../src/infrastructure/datastore_v3/serve_lock.ts";
import {
  registerServeUpstream,
  resetServeUpstreamBindingsForTesting,
} from "../src/infrastructure/datastore_v3/serve_upstream_registry.ts";
import { TEST_CA_PEM } from "./serve_host_tls_fixture.ts";
import { type Handler, type Server, startServer } from "./serve_tls_relay.ts";

const ok: Handler = () => new Response(null, { status: 200 });

function targetOf(server: Server): ServeUpstreamTarget {
  return ServeUpstreamTarget.create({
    serverUrl: server.url,
    token: "tok",
    caCerts: [TEST_CA_PEM],
  });
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function opened(server: Server): number {
  return server.connections.h1 + server.connections.h2;
}

Deno.test("serveDatastoreClientFor: a command's clients for one serve share one connection", async () => {
  await using server = startServer(ok);
  const handle = serveDatastoreClientFor(targetOf(server), "_default");
  const lock = serveDatastoreClientFor(targetOf(server), "_default");
  try {
    await handle.releaseLock("a", signal());
    await lock.releaseLock("b", signal());
    await handle.releaseLock("c", signal());
    assertEquals(opened(server), 1);
  } finally {
    handle.close();
    lock.close();
    await closeSharedServeHttp();
  }
  await waitFor(() => server.connections.open === 0, "the connection closed");
});

Deno.test("serveDatastoreClientFor: a client's close leaves the shared connection to the others", async () => {
  await using server = startServer(ok);
  const probe = serveDatastoreClientFor(targetOf(server), "_default");
  const handle = serveDatastoreClientFor(targetOf(server), "_default");
  try {
    await probe.releaseLock("a", signal());
    probe.close();
    await handle.releaseLock("b", signal());
    assertEquals(opened(server), 1);
  } finally {
    handle.close();
    await closeSharedServeHttp();
  }
});

Deno.test("serveDatastoreClientFor: a client with its own connection opens one beside the shared one", async () => {
  await using server = startServer(ok);
  const handle = serveDatastoreClientFor(targetOf(server), "_default");
  const renewals = serveDatastoreClientFor(targetOf(server), "_default", {
    ownConnection: true,
  });
  try {
    await handle.releaseLock("a", signal());
    await renewals.releaseLock("b", signal());
    assertEquals(opened(server), 2);
  } finally {
    handle.close();
    renewals.close();
    await closeSharedServeHttp();
  }
});

Deno.test("serveDatastoreClientFor: a 503 naming a landed commit keeps the shared connection; one from a node not serving retires it", async () => {
  let reply: Response | undefined;
  await using server = startServer(() =>
    reply ?? new Response(null, { status: 200 })
  );
  const client = serveDatastoreClientFor(targetOf(server), "_default");
  try {
    reply = Response.json(
      { code: "datastore_v3_replication_unconfirmed", message: "m", seq: 3 },
      { status: 503 },
    );
    await assertRejects(() => client.releaseLock("a", signal()));
    reply = undefined;
    await client.releaseLock("b", signal());
    assertEquals(opened(server), 1);
    reply = Response.json(
      { code: "serve_not_leader", message: "m" },
      { status: 503 },
    );
    await assertRejects(() => client.releaseLock("c", signal()));
    reply = undefined;
    await client.releaseLock("d", signal());
    assertEquals(opened(server), 2);
  } finally {
    client.close();
    await closeSharedServeHttp();
  }
});

Deno.test("SharedServeHttp.warm: a command that ends while the warm-up waits on a serve that never answers leaves nothing pending", async () => {
  const stalled = Promise.withResolvers<void>();
  await using server = startServer(async () => {
    await stalled.promise;
    return new Response(null, { status: 200 });
  });
  const shared = sharedServeHttpFor(server.url, [TEST_CA_PEM]);
  let closing: Promise<void> | undefined;
  try {
    shared.warm(new URL("/health", server.url).href, {}, 600_000);
    await waitFor(() => server.seen.length === 1, "the warm-up reached serve");
    let closed = false;
    closing = closeSharedServeHttp().then(() => {
      closed = true;
    });
    // serve still has not answered: the teardown must not wait for it
    await waitFor(
      () => closed,
      "the teardown ended with the warm-up unanswered",
    );
  } finally {
    stalled.resolve();
    await closing;
  }
});

Deno.test("SharedServeHttp.warm: the command's first request rides the connection the warm-up opened", async () => {
  await using server = startServer(ok);
  const shared = sharedServeHttpFor(server.url, [TEST_CA_PEM]);
  const client = serveDatastoreClientFor(targetOf(server), "_default");
  try {
    shared.warm(new URL("/health", server.url).href, {}, 60_000);
    await waitFor(() => server.seen.length === 1, "the warm-up answered");
    await client.releaseLock("a", signal());
    assertEquals(opened(server), 1);
    assertEquals(server.seen.map((seen) => seen.path)[0], "/health");
  } finally {
    client.close();
    await closeSharedServeHttp();
  }
});

Deno.test("createServeLock: a lock's acquire and release ride the command's shared connection", async () => {
  await using server = startServer((req) => {
    if (req.method === "POST" && new URL(req.url).pathname.endsWith("/locks")) {
      return Response.json({
        leaseId: "lease-1",
        lockKey: "data/a/b/.lock",
        ttlMs: 30_000,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }, { status: 201 });
    }
    return new Response(null, { status: 200 });
  });
  const root = await Deno.makeTempDir({ prefix: "swamp-shared-lock-" });
  const target = targetOf(server);
  registerServeUpstream({
    root,
    target,
    namespace: "_default",
    client: () => serveDatastoreClientFor(target, "_default"),
  });
  const handle = serveDatastoreClientFor(target, "_default");
  try {
    const lock = createServeLock(root, {
      lockKey: "data/a/b/.lock",
      displayKey: "a/b",
      maxWaitMs: 5_000,
    });
    assert(lock !== undefined, "no lock for a serve-bound root");
    await lock.acquire();
    await handle.releaseLock("other", signal());
    await lock.release();
    assertEquals(
      server.seen.map((seen) => seen.method),
      ["POST", "DELETE", "DELETE"],
    );
    assertEquals(opened(server), 1);
  } finally {
    handle.close();
    closeServeLockClients();
    await closeSharedServeHttp();
    resetServeUpstreamBindingsForTesting();
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("SharedServeHttp.warm: a serve reached under a path warms its health route under that path", async () => {
  await using server = startServer(ok);
  const prefixed = `${server.url}/team-a`;
  try {
    sharedServeHttpFor(prefixed, [TEST_CA_PEM]).warm(
      serveHealthUrl(prefixed),
      {},
      60_000,
    );
    await waitFor(() => server.seen.length >= 1, "the warm-up reached serve");
    assertEquals(server.seen[0].path, "/team-a/health");
  } finally {
    await closeSharedServeHttp();
  }
});

Deno.test("serveDatastoreClientFor: a client that outlives a teardown sends on a fresh shared connection", async () => {
  await using server = startServer(ok);
  const client = serveDatastoreClientFor(targetOf(server), "_default");
  try {
    await client.releaseLock("a", signal());
    await closeSharedServeHttp();
    await client.releaseLock("b", signal());
    assertEquals(opened(server), 2);
  } finally {
    client.close();
    await closeSharedServeHttp();
  }
});
