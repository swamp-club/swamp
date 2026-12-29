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

import "../src/domain/models/models.ts";
import {
  commandLanded,
  resetCommandLandedForTesting,
} from "../src/infrastructure/datastore_v3/command_landed.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { copy, walk } from "@std/fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, SEPARATOR } from "@std/path";
import { localProcess } from "../src/infrastructure/datastore_v3/process_identity.ts";
import {
  acquireModelLocks,
  assertOfflineRunAllowed,
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
  v3LocationOf,
} from "../src/cli/repo_context.ts";
import { runCommandInRootUnit } from "../src/cli/command_root_unit.ts";
import {
  OfflineConfigEditError,
  OfflineLeaseRequiredError,
} from "../src/domain/datastore_v3/offline_write_policy.ts";
import { ServeNotLeaderError } from "../src/domain/datastore_v3/serve_leader.ts";
import {
  setServeLockRefusalBudgetForTesting,
  setServeReadRefusalBudgetForTesting,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { setLockCatchUpMaxCommitsForTesting } from "../src/infrastructure/datastore_v3/serve_lock.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";
import {
  acquireExplicitLease,
  releaseExplicitLease,
} from "../src/infrastructure/datastore_v3/explicit_model_leases.ts";
import { serveUpstreamAt } from "../src/infrastructure/datastore_v3/serve_upstream_registry.ts";
import { offlineEntriesUnderCheckoutLease } from "../src/infrastructure/datastore_v3/offline_lease_entries.ts";
import { resetServeLeasesForTesting } from "../src/infrastructure/datastore_v3/serve_lease_registry.ts";
import { resetLeaseRenewalsForTesting } from "../src/infrastructure/datastore_v3/serve_upstream_binding.ts";
import { setServeTakeoverRideOutForTesting } from "../src/infrastructure/datastore_v3/serve_commit_sink.ts";
import {
  resetServeOfflineForTesting,
  type ServeOfflineNotice,
  setServeOfflineNoticeWriter,
} from "../src/infrastructure/datastore_v3/serve_offline.ts";
import { runAsUserConfigEdit } from "../src/infrastructure/datastore_v3/config_edit_scope.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { exitCodeForError } from "../src/presentation/output/error_output.ts";
import {
  type CommitOutbox,
  outboxKeyOf,
} from "../src/domain/datastore_v3/commit_outbox.ts";
import { v3DatastoreFor } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { outboxEntryStatusesOf } from "../src/libswamp/datastores/status.ts";
import {
  type Client,
  dataOf,
  endCommand,
  json,
  latestOf,
  MEMBER,
  readCommand,
  refuseServeWhile,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
  writeCommand,
} from "./serve_upstream_fixtures.ts";
import type { GrantSpec } from "./serve_upstream_server.ts";
import { startProcessHost } from "./process_host.ts";
import { keepV3WriterMarkers } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  COMMIT_OUTBOX_FILE,
  setV3DatastoreFaultsForTesting,
  v3CacheRoot,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { v3CatalogPath } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { DatabaseSync } from "node:sqlite";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import type { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { listWriterMarkerFiles } from "../src/infrastructure/datastore_v3/interrupted_writer_recovery.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { endWriterInstanceForTesting } from "../src/infrastructure/datastore_v3/writer_instance.ts";

const GONE_PID = 99_999_999;

await initializeLogging({});

type CommandContext = Awaited<
  ReturnType<typeof requireInitializedRepoUnlocked>
>;

const DATA_ID = "4f9b1f0e-2c3d-4e5f-8a6b-7c8d9e0f1a2b";

const TEAM: readonly GrantSpec[] = [
  ...MEMBER,
  {
    user: "bob",
    actions: ["read", "write", "run"],
    kind: "model",
    pattern: "*",
  },
  { user: "bob", actions: ["read", "write"], kind: "data", pattern: "*" },
];

interface OfflineProxy {
  readonly origin: string;
  dateShiftMs: number;
  answer:
    | ((
      request: Request,
      forward: () => Promise<Response>,
    ) => Promise<Response | undefined>)
    | undefined;
  down(): Promise<void>;
  up(): void;
  close(): Promise<void>;
}

function startOfflineProxy(target: string): OfflineProxy {
  let isDown = false;
  const reachedWhileDown: string[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const url = new URL(request.url);
      if (isDown) {
        reachedWhileDown.push(`${request.method} ${url.pathname}`);
        return new Response("down", { status: 502 });
      }
      const body = request.body === null
        ? undefined
        : new Uint8Array(await request.arrayBuffer());
      const forward = async () => {
        const headers = new Headers(request.headers);
        headers.delete("host");
        const response = await fetch(
          `${target}${url.pathname}${url.search}`,
          {
            method: request.method,
            headers,
            ...(body !== undefined
              ? { body: body as Uint8Array<ArrayBuffer> }
              : {}),
          },
        );
        const replyHeaders = new Headers(response.headers);
        if (proxy.dateShiftMs !== 0) {
          replyHeaders.set(
            "date",
            new Date(Date.now() + proxy.dateShiftMs).toUTCString(),
          );
        }
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: replyHeaders,
        });
      };
      return await proxy.answer?.(request, forward) ?? await forward();
    },
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const refusal = refuseServeWhile(origin);
  const proxy: OfflineProxy = {
    origin,
    dateShiftMs: 0,
    answer: undefined,
    down() {
      isDown = true;
      refusal.refuse();
      return Promise.resolve();
    },
    up() {
      isDown = false;
      refusal.admit();
    },
    async close() {
      refusal[Symbol.dispose]();
      await server.shutdown();
      // node:http chunk uploads and the WebSocket feed bypass the fetch refusal
      assertEquals(
        reachedWhileDown,
        [],
        "requests reached the proxy while down",
      );
    },
  };
  return proxy;
}

async function withProxy(
  serve: Serve,
  fn: (proxy: OfflineProxy) => Promise<void>,
): Promise<void> {
  const proxy = startOfflineProxy(serve.origin);
  try {
    await fn(proxy);
  } finally {
    await proxy.close();
  }
}

async function command<T>(
  scratch: Pick<Scratch, "configDir">,
  client: Pick<Client, "repoDir">,
  env: Record<string, string | undefined>,
  fn: (ctx: CommandContext) => Promise<T>,
): Promise<T> {
  resetServeLeasesForTesting();
  resetLeaseRenewalsForTesting();
  resetServeOfflineForTesting();
  return await withClientEnv(scratch, env, ["model", "method"], async () => {
    try {
      const ctx = await requireInitializedRepoUnlocked({
        repoDir: client.repoDir,
        outputMode: "json",
      });
      return await runInRootUnitOfWork(
        ctx.repoContext,
        { flush: undefined },
        () => fn(ctx),
      );
    } finally {
      await endCommand();
    }
  });
}

async function saveOut(
  ctx: CommandContext,
  serve: Serve,
  by: string,
  model: string = serve.models.web,
): Promise<number> {
  return (await ctx.repoContext.unifiedDataRepo.save(
    serve.modelType,
    model,
    dataOf("out", DATA_ID),
    json({ by }),
  )).version;
}

async function readKindSave(
  ctx: CommandContext,
  serve: Serve,
  by: string,
): Promise<number> {
  await assertOfflineRunAllowed(ctx.datastoreConfig, {
    modelType: serve.modelType.normalized,
    modelId: serve.models.web,
    behaviorName: "web",
    methodName: "describe",
    methodKind: "read",
  });
  return await saveOut(ctx, serve, by);
}

/**
 * `deferred`: the writer hold leaves its catch-up to the lock, as a changing
 * `model method run` does, and the run is judged again once the lock is held
 */
async function lockedSave(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
  by: string,
  options: {
    readonly deferred?: boolean;
    readonly read?: boolean;
    readonly model?: string;
  } = {},
): Promise<number> {
  const model = options.model ?? serve.models.web;
  resetServeLeasesForTesting();
  resetLeaseRenewalsForTesting();
  resetServeOfflineForTesting();
  return await withClientEnv(scratch, env, ["model", "method"], async () => {
    try {
      const ctx = await requireInitializedRepoUnlocked({
        repoDir: client.repoDir,
        outputMode: "json",
        ...(options.deferred === true ? { catchUpAtLock: true } : {}),
      });
      const run = {
        modelType: serve.modelType.normalized,
        modelId: model,
        behaviorName: "web",
        methodName: options.read === true ? "describe" : "update",
        methodKind: options.read === true ? "read" : "update",
      } as const;
      await assertOfflineRunAllowed(ctx.datastoreConfig, run);
      const locks = await acquireModelLocks(
        ctx.datastoreConfig,
        [{ modelType: serve.modelType.normalized, modelId: model }],
        client.repoDir,
        ctx.syncService,
        ctx.repoContext.catalogStore,
        () => {},
        { repoContext: ctx.repoContext },
      );
      if (options.deferred === true) {
        try {
          await assertOfflineRunAllowed(ctx.datastoreConfig, run);
        } catch (error) {
          await locks.release();
          throw error;
        }
      }
      return await runCommandInRootUnit(
        ctx.repoContext,
        // the lock's own push, as a behavior run passes it: offline work that
        // queues must still resolve
        { push: () => locks.pushWritten([]), release: locks.release },
        () => saveOut(ctx, serve, by, model),
      );
    } finally {
      await endCommand();
    }
  });
}

async function takeLease(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
  model: string = serve.models.web,
): Promise<{ leaseId: string; fence: number }> {
  return await withClientEnv(scratch, env, ["model", "lease"], async () => {
    try {
      const resolution = await resolveDatastoreForRepo(client.repoDir);
      const root = (await v3LocationOf(resolution)).path;
      const serveClient = serveUpstreamAt(root)!.client();
      try {
        const taken = await acquireExplicitLease(
          root,
          serveClient,
          `data/${serve.modelType.normalized}/${model}/.lock`,
          3_600_000,
          5_000,
          new AbortController().signal,
        );
        return { leaseId: taken.lease.leaseId, fence: taken.lease.fence! };
      } finally {
        serveClient.close();
      }
    } finally {
      await endCommand();
    }
  });
}

async function servedVersions(serve: Serve): Promise<number[]> {
  const versions: number[] = [];
  for (const entry of await serve.log()) {
    // A version's metadata key is both put and recorded: counted once.
    for (const key of new Set(entry.keys)) {
      const match = key.match(/\/out\/(\d+)\/metadata\.yaml$/);
      if (match !== null) versions.push(Number(match[1]));
    }
  }
  return versions;
}

async function latestBy(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
  model: string = serve.models.web,
): Promise<{ version: number; by: string } | null> {
  resetServeOfflineForTesting();
  const latest = await readCommand(
    scratch,
    client,
    env,
    (repos) => latestOf(repos, serve.modelType, model, "out"),
  );
  if (latest === null) return null;
  return {
    version: latest.version,
    by: (JSON.parse(latest.content) as { by: string }).by,
  };
}

async function versionBy(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
  version: number,
  model: string = serve.models.web,
): Promise<string | null> {
  resetServeOfflineForTesting();
  const content = await readCommand(
    scratch,
    client,
    env,
    (repos) =>
      repos.unifiedDataRepo.getContent(
        serve.modelType,
        model,
        "out",
        version,
      ),
  );
  return content === null
    ? null
    : (JSON.parse(new TextDecoder().decode(content)) as { by: string }).by;
}

Deno.test({
  name:
    "serve offline: under an explicit lease, two offline commands queue distinct versions and succeed, and the next writing command lands them under the lease",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        assertEquals(
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, "online"),
          ),
          1,
        );
        const lease = await takeLease(scratch, serve, alice, env);

        await proxy.down();
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "offline 1"),
            2,
          );
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "offline 2"),
            3,
          );
          assertEquals(await servedVersions(serve), [1]);
          const queued = notices.filter((notice) =>
            notice.notice === "datastore_offline_queued"
          );
          assertEquals(
            queued.map((notice) =>
              notice.notice === "datastore_offline_queued" ? notice.queued : 0
            ),
            [1, 1],
          );

          proxy.up();
          await command(scratch, alice, env, () => Promise.resolve());
          assertEquals(await servedVersions(serve), [1, 2, 3]);
          const flushed = notices.find((notice) =>
            notice.notice === "datastore_offline_flush"
          );
          assertEquals(
            flushed?.notice === "datastore_offline_flush"
              ? flushed.landed
              : undefined,
            2,
          );
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/[23]\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 3,
          by: "offline 2",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a command under an explicit lease that loses serve before its commit stops with nothing landed, and the next command queues offline under the lease and flushes once serve is back",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        assertEquals(
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, "online"),
          ),
          1,
        );
        await takeLease(scratch, serve, alice, env);

        resetCommandLandedForTesting();
        // the wait for serve to come back is not what this pins
        setServeTakeoverRideOutForTesting(0);
        const cut = await assertRejects(() =>
          command(scratch, alice, env, async (ctx) => {
            await proxy.down();
            return await saveOut(ctx, serve, "cut");
          })
        ).finally(() => setServeTakeoverRideOutForTesting(undefined));
        assertEquals(commandLanded(), false);
        assertEquals(exitCodeForError(cut, { commandLanded: false }), 75);
        assertEquals(await servedVersions(serve), [1]);

        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline"),
          2,
        );
        assertEquals(await servedVersions(serve), [1]);

        proxy.up();
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 2,
          by: "offline",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a second offline command never reuses the version a queued one holds, even once the checkout's files of it are gone",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline 1"),
          2,
        );
        // As the interrupted-writer recovery leaves a killed command's
        // checkout: the queued version's files are gone.
        const queued: string[] = [];
        for await (
          const entry of walk(alice.repoDir, { includeFiles: false })
        ) {
          if (entry.path.endsWith(`${SEPARATOR}out${SEPARATOR}2`)) {
            queued.push(entry.path);
          }
        }
        assert(queued.length > 0);
        for (const path of queued) await Deno.remove(path, { recursive: true });
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline 2"),
          3,
        );
        proxy.up();
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2, 3]);
      });
    });
  },
});

/**
 * answers a partition read as a follower whose copy lags: with serve's head, or
 * `head` when given, and none of the commits past `through`
 */
async function laggingCommitReads(
  request: Request,
  forward: () => Promise<Response>,
  lag: { readonly through: number; readonly head?: number },
): Promise<Response | undefined> {
  if (
    request.method !== "GET" ||
    !/\/partitions\/.*\/commits$/.test(new URL(request.url).pathname)
  ) {
    return undefined;
  }
  const reply = await forward();
  const real = await reply.json() as {
    head: number;
    commits: { seq: number }[];
  };
  return Response.json({
    ...real,
    head: lag.head ?? real.head,
    commits: real.commits.filter((commit) => commit.seq <= lag.through),
  }, { status: reply.status, headers: reply.headers });
}

Deno.test({
  name:
    "serve offline flush: an offline write queued after a may-land commit that landed lands past it, flushed through a copy behind serve's head, never rejected",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await takeLease(scratch, serve, alice, env);

        // The commit lands, but the client hears a follower that lost its
        // leader in flight, and cannot read whether it landed.
        let forwarded = false;
        let sends = 0;
        proxy.answer = async (request, forward) => {
          const path = new URL(request.url).pathname;
          const write = request.method === "POST" && /\/commits$/.test(path);
          const read = request.method === "GET" &&
            /\/partitions\/.*\/commits$/.test(path);
          if (!write && !read) return undefined;
          if (write) sends++;
          if (write && !forwarded) {
            forwarded = true;
            await forward();
          }
          return Response.json(
            {
              code: "serve_not_leader",
              message: "This serve node lost its leader; try again",
              ...(write ? { inFlight: true } : {}),
            },
            { status: 503, headers: { "retry-after": "1" } },
          );
        };
        setServeReadRefusalBudgetForTesting(300);
        // not 0, which would skip sending the commit again
        setServeTakeoverRideOutForTesting(300);
        try {
          await assertRejects(() =>
            lockedSave(scratch, serve, alice, env, "may land", {
              deferred: true,
            })
          );
        } finally {
          setServeReadRefusalBudgetForTesting(undefined);
          setServeTakeoverRideOutForTesting(undefined);
        }
        assert(sends > 1, `the commit was sent ${sends} time(s)`);
        assertEquals(await servedVersions(serve), [1, 2]);

        // Allocated above the unconfirmed version, not on it.
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline", {
            deferred: true,
          }),
          3,
        );
        assertEquals(await servedVersions(serve), [1, 2]);

        proxy.up();
        proxy.answer = (request, forward) =>
          laggingCommitReads(request, forward, { through: 1 });
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const flush = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assert(flush?.notice === "datastore_offline_flush");
        assertEquals([flush.rejected, flush.rejectedWrites], [0, []]);
        assertEquals(await servedVersions(serve), [1, 2, 3]);
        proxy.answer = undefined;
        assertEquals(
          await versionBy(scratch, serve, alice, env, 3),
          "offline",
        );
      });
    });
  },
});

async function withOutbox<T>(
  scratch: Scratch,
  client: Client,
  env: Record<string, string | undefined>,
  fn: (outbox: CommitOutbox) => Promise<T>,
): Promise<T> {
  return await withClientEnv(
    scratch,
    env,
    ["datastore", "status"],
    async () => {
      try {
        await requireInitializedRepoUnlocked({
          repoDir: client.repoDir,
          outputMode: "json",
        });
        const location = await v3LocationOf(
          await resolveDatastoreForRepo(client.repoDir),
        );
        return await fn(v3DatastoreFor(client.repoDir, location).outbox);
      } finally {
        await endCommand();
      }
    },
  );
}

Deno.test({
  name:
    "serve offline flush: a change an older flush stranded as rejected for a live version is queued again by the next flush and lands, renumbered past what serve holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await proxy.down();
        assertEquals(
          await command(
            scratch,
            alice,
            env,
            (ctx) => readKindSave(ctx, serve, "stranded"),
          ),
          2,
        );
        // As an older swamp left it: rejected with serve's message, no code.
        const listed = await withOutbox(scratch, alice, env, async (box) => {
          const { entries } = await box.entries();
          await box.markState(
            entries.map((entry) => outboxKeyOf(entry.commit)),
            "rejected",
            "Data out version 2 is already live; only an append re-records it",
          );
          return outboxEntryStatusesOf((await box.entries()).entries);
        });
        assertEquals(listed.length, 1);
        assertEquals(listed[0].retryable, true);
        assertEquals(
          listed[0].writes?.map((write) => [write.name, write.version]),
          [["out", 2]],
        );
        // Version 2 is live at serve, as the old message said.
        assertEquals(
          await writeCommand(
            scratch,
            bob,
            serveEnv(serve, "bob-token"),
            async (repos) =>
              (await repos.unifiedDataRepo.save(
                serve.modelType,
                serve.models.web,
                dataOf("out", DATA_ID),
                json({ by: "bob" }),
              )).version,
          ),
          2,
        );
        proxy.up();

        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const flush = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assert(flush?.notice === "datastore_offline_flush");
        assertEquals([flush.landed, flush.rejected], [1, 0]);
        // above bob's 2; a restatement of bob's version may take one number
        const served = await servedVersions(serve);
        assertEquals(served.slice(0, 2), [1, 2]);
        const by = await Promise.all(
          served.slice(2).map((version) =>
            versionBy(scratch, serve, alice, env, version)
          ),
        );
        assert(by.includes("stranded"));
        assertEquals(
          await versionBy(scratch, serve, alice, env, 2),
          "bob",
        );
        assertEquals(
          await withOutbox(
            scratch,
            alice,
            env,
            async (box) => (await box.entries()).entries.length,
          ),
          0,
        );
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: without a lease a changing run is refused with the code before it starts, a read-kind run and reads work, locked or not, a definition edit is refused, and a read-only command never flushes",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );

        await proxy.down();
        const refused = await command(scratch, alice, env, async (ctx) => {
          const error = await assertRejects(
            () =>
              assertOfflineRunAllowed(ctx.datastoreConfig, {
                modelType: serve.modelType.normalized,
                modelId: serve.models.web,
                behaviorName: "web",
                methodName: "update",
                methodKind: undefined,
              }),
            OfflineLeaseRequiredError,
          );
          await assertRejects(
            () => runAsUserConfigEdit(() => Promise.resolve()),
            OfflineConfigEditError,
          );
          return error;
        });
        assertEquals(exitCodeForError(refused), 75);
        assertEquals(
          await command(
            scratch,
            alice,
            env,
            (ctx) => readKindSave(ctx, serve, "read offline"),
          ),
          2,
        );
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 2,
          by: "read offline",
        });
        // the behavior's local lock only, as the lock a team-mode read takes
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "locked read offline", {
            read: true,
          }),
          3,
        );

        proxy.up();
        await latestBy(scratch, serve, alice, env);
        assertEquals(await servedVersions(serve), [1]);
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2, 3]);
      });
    });
  },
});

for (
  const { label, shiftMs, latest } of [
    {
      label: "clearly later becomes latest",
      shiftMs: 10 * 60_000,
      latest: { version: 3, by: "alice offline" },
    },
    {
      label: "clearly earlier leaves latest, restated",
      shiftMs: -10 * 60_000,
      latest: { version: 4, by: "bob online" },
    },
    {
      label: "within the window leaves latest, restated",
      shiftMs: 2 * 60_000,
      latest: { version: 4, by: "bob online" },
    },
  ] as const
) {
  Deno.test({
    name:
      `serve offline: a rebased offline write that was observed ${label}, by serve's clock`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await withScratch(async (scratch) => {
        const serve = await scratch.serve({ grants: TEAM });
        const alice = await scratch.client("a");
        const bob = await scratch.client("b");
        const bobEnv = serveEnv(serve, "bob-token");
        await withProxy(serve, async (proxy) => {
          proxy.dateShiftMs = shiftMs;
          const env = serveEnv(proxy, "alice-token");
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, "first"),
          );

          await proxy.down();
          assertEquals(
            await command(
              scratch,
              alice,
              env,
              (ctx) => readKindSave(ctx, serve, "alice offline"),
            ),
            2,
          );
          assertEquals(
            await writeCommand(
              scratch,
              bob,
              bobEnv,
              async (repos) =>
                (await repos.unifiedDataRepo.save(
                  serve.modelType,
                  serve.models.web,
                  dataOf("out", DATA_ID),
                  json({ by: "bob online" }),
                )).version,
            ),
            2,
          );

          proxy.up();
          await command(scratch, alice, env, () => Promise.resolve());
          const served = await servedVersions(serve);
          assertEquals(served.slice(0, 3), [1, 2, 3]);
          assertEquals(await latestBy(scratch, serve, bob, bobEnv), latest);
          assertEquals(await latestBy(scratch, serve, alice, env), latest);
          assertEquals(
            await versionBy(scratch, serve, alice, env, 2),
            "bob online",
          );
        });
      });
    },
  });
}

Deno.test({
  name:
    "serve offline: entries queued under a lease an admin force-released meanwhile land rebased, after the newer data, never over it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: [
          ...TEAM,
          { user: "bob", actions: ["admin"], kind: "access", pattern: "*" },
        ],
      });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        const lease = await takeLease(scratch, serve, alice, env);

        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "alice offline"),
          2,
        );
        // Bob, an admin, force-releases alice's lease at serve, as
        // `datastore lock release --force --behavior` does; alice's
        // checkout still records it.
        await withClientEnv(
          scratch,
          bobEnv,
          ["datastore", "lock"],
          async () => {
            try {
              const resolution = await resolveDatastoreForRepo(bob.repoDir);
              const root = (await v3LocationOf(resolution)).path;
              const client = serveUpstreamAt(root)!.client();
              try {
                const ended = await client.forceReleaseLock(
                  `data/${serve.modelType.normalized}/${serve.models.web}/.lock`,
                  new AbortController().signal,
                );
                assertEquals([ended.released, ended.heldBy], [
                  true,
                  "user:caller",
                ]);
                assert(lease.leaseId.length > 0);
              } finally {
                client.close();
              }
            } finally {
              await endCommand();
            }
          },
        );
        assertEquals(
          await writeCommand(
            scratch,
            bob,
            bobEnv,
            async (repos) =>
              (await repos.unifiedDataRepo.save(
                serve.modelType,
                serve.models.web,
                dataOf("out", DATA_ID),
                json({ by: "bob online" }),
              )).version,
          ),
          2,
        );

        proxy.up();
        await command(scratch, alice, env, () => Promise.resolve());
        const served = await servedVersions(serve);
        assertEquals(served.slice(0, 3), [1, 2, 3]);
        const landed = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => key.endsWith("/out/3/metadata.yaml"))
        );
        assertEquals(landed.length, 1);
        assertEquals(landed[0].leaseFence, undefined);
        assertEquals(await latestBy(scratch, serve, bob, bobEnv), {
          version: 4,
          by: "bob online",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a flush cut off after serve took its batch of commits resumes without landing any twice",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        await lockedSave(scratch, serve, alice, env, "offline 1");
        await lockedSave(scratch, serve, alice, env, "offline 2");

        proxy.up();
        let commits = 0;
        proxy.answer = async (request, forward) => {
          if (
            request.method !== "POST" ||
            !new URL(request.url).pathname.endsWith("/commits")
          ) {
            return undefined;
          }
          commits++;
          const reply = await forward();
          // both queued entries go in one request
          if (commits !== 1) return reply;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("cut off"));
              },
            }),
            { status: reply.status, headers: reply.headers },
          );
        };
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(commits, 1);
        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());

        const log = await serve.log();
        const txnIds = log.map((entry) => entry.txnId);
        assertEquals(new Set(txnIds).size, txnIds.length);
        assertEquals(await servedVersions(serve), [1, 2, 3]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a later command reads what an earlier one queued, by name, by version, in its model's listing and in the catalog, and still does after a read-only command reaches serve",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        await lockedSave(scratch, serve, alice, env, "queued");

        const reads = async () => {
          resetServeOfflineForTesting();
          return await readCommand(scratch, alice, env, async (repos) => {
            const latest = await repos.unifiedDataRepo.findByName(
              serve.modelType,
              serve.models.web,
              "out",
            );
            const versions = await repos.unifiedDataRepo.listVersions(
              serve.modelType,
              serve.models.web,
              "out",
            );
            const listed = await repos.unifiedDataRepo.findAllForModel(
              serve.modelType,
              serve.models.web,
            );
            // The fixture's saves carry no modelName tag, so the catalog
            // row's model name is empty.
            const row = repos.catalogStore.findLatestRow("", "out");
            return {
              latest: latest?.version,
              versions,
              listed: listed.filter((data) => data.name === "out")
                .map((data) => data.version),
              catalog: row?.version,
            };
          });
        };
        const expected = {
          latest: 2,
          versions: [1, 2],
          listed: [2],
          catalog: 2,
        };
        assertEquals(await reads(), expected);
        proxy.up();
        assertEquals(await reads(), expected);
        assertEquals(await servedVersions(serve), [1]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: three offline writes observed within five minutes before a version that landed meanwhile all leave that version latest after one flush",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        // Serve's clock, as alice last saw it, runs two minutes behind
        // hers: her offline work is observed two minutes before Bob's.
        proxy.dateShiftMs = -2 * 60_000;
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );

        await proxy.down();
        for (const by of ["offline 1", "offline 2", "offline 3"]) {
          await command(
            scratch,
            alice,
            env,
            (ctx) => readKindSave(ctx, serve, by),
          );
        }
        await writeCommand(
          scratch,
          bob,
          bobEnv,
          (repos) =>
            repos.unifiedDataRepo.save(
              serve.modelType,
              serve.models.web,
              dataOf("out", DATA_ID),
              json({ by: "bob online" }),
            ),
        );

        proxy.up();
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          (await latestBy(scratch, serve, bob, bobEnv))?.by,
          "bob online",
        );
        assertEquals(
          (await latestBy(scratch, serve, alice, env))?.by,
          "bob online",
        );
        const served = await servedVersions(serve);
        assertEquals(served.slice(0, 2), [1, 2]);
        const contents: (string | null)[] = [];
        for (const version of served) {
          contents.push(await versionBy(scratch, serve, bob, bobEnv, version));
        }
        for (const by of ["offline 1", "offline 2", "offline 3"]) {
          assert(contents.includes(by), `${by} landed`);
        }
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a writing command offline leaves the repo's existing config for a later online command to adopt, without a warning",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM, managedConfig: true });
      const alice = await scratch.client("a", { managedConfig: true });
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        // Read online first, so the copy has read the feed; a read-only
        // command adopts nothing.
        await readCommand(scratch, alice, env, () => Promise.resolve());
        const vaultId = crypto.randomUUID();
        const vaultDir = join(alice.repoDir, "vaults", "local_encryption");
        await Deno.mkdir(vaultDir, { recursive: true });
        await Deno.writeTextFile(
          join(vaultDir, `${vaultId}.yaml`),
          `id: ${vaultId}\nname: default\ntype: local_encryption\n`,
        );
        await proxy.down();
        const logs = await captureLogs(async () => {
          await command(
            scratch,
            alice,
            env,
            (ctx) => readKindSave(ctx, serve, "offline"),
          );
        });
        const adoption = logs.filter((log) =>
          log.level === "warning" && log.text.includes("config tier")
        );
        assertEquals(adoption, []);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a read-only command says in json mode that it reads the copy as last seen, as a writing command says it works offline",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await proxy.down();
        const notices: ServeOfflineNotice[] = [];
        try {
          resetServeOfflineForTesting();
          setServeOfflineNoticeWriter((notice) => notices.push(notice));
          await readCommand(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        assertEquals(notices.map((notice) => notice.notice), [
          "datastore_offline",
        ]);
        const [notice] = notices;
        assert(notice.notice === "datastore_offline");
        assertEquals(notice.serveUrl, proxy.origin);
        assert(notice.lastContactAt !== undefined);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, catch-up left to the lock: a lock that finds serve unreachable takes the checkout offline; under an explicit lease the command queues, and the next lands it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        assertEquals(
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, "online"),
          ),
          1,
        );
        const lease = await takeLease(scratch, serve, alice, env);

        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline", {
            deferred: true,
          }),
          2,
        );
        assertEquals(await servedVersions(serve), [1]);

        proxy.up();
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/2\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, catch-up left to the lock: without a lease a changing run is refused with the code once its lock finds serve unreachable, before it changes anything",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await proxy.down();
        const refused = await assertRejects(
          () =>
            lockedSave(scratch, serve, alice, env, "offline", {
              deferred: true,
            }),
          OfflineLeaseRequiredError,
        );
        assertEquals(exitCodeForError(refused), 75);
        proxy.up();
        assertEquals(await servedVersions(serve), [1]);
      });
    });
  },
});

/**
 * serve grants locks, answered without their catch-up, but a read of its
 * changes feed loses the connection after its headers
 */
function dropChangesReads(proxy: OfflineProxy): string[] {
  const dropped: string[] = [];
  proxy.answer = async (request, forward) => {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && /\/locks$/.test(path)) {
      const granted = await forward();
      const body = await granted.json();
      delete body.catchUp;
      return Response.json(body, {
        status: granted.status,
        headers: granted.headers,
      });
    }
    if (request.method !== "GET" || !/\/changes$/.test(path)) {
      return undefined;
    }
    dropped.push(path);
    const answered = await forward();
    await answered.body?.cancel();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("connection lost"));
        },
      }),
      { status: answered.status, headers: answered.headers },
    );
  };
  return dropped;
}

Deno.test({
  name:
    "serve offline at the lock's catch-up: under a live explicit lease a lock granted whose catch-up loses serve takes the checkout offline, the command queues, and the next lands it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const lease = await takeLease(scratch, serve, alice, env);

        const dropped = dropChangesReads(proxy);
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline", {
            deferred: true,
          }),
          2,
        );
        assert(dropped.length > 0);
        assertEquals(await servedVersions(serve), [1]);

        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/2\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
      });
    });
  },
});

Deno.test({
  name:
    "serve offline at the lock's catch-up: without an explicit lease a lock granted whose catch-up loses serve exits 75 as unreachable, before it changes anything",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const dropped = dropChangesReads(proxy);
        const refused = await assertRejects(() =>
          lockedSave(scratch, serve, alice, env, "offline", {
            deferred: true,
          })
        );
        assert(dropped.length > 0);
        assertEquals(exitCodeForError(refused), 75);
        assertEquals(
          (refused as { code?: string }).code,
          "datastore_v3_serve_unreachable",
        );
        proxy.answer = undefined;
        assertEquals(await servedVersions(serve), [1]);
      });
    });
  },
});

Deno.test({
  name:
    "serve online, catch-up at the lock: a copy further behind than a lock may catch up releases the lock, catches up outside it and takes it again",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "alice"),
        );
        for (let i = 0; i < 3; i++) {
          await writeCommand(scratch, bob, bobEnv, async (repos) => {
            await repos.unifiedDataRepo.save(
              serve.modelType,
              serve.models.web,
              dataOf("out", DATA_ID),
              json({ by: `bob ${i}` }),
            );
          });
        }
        const locks: string[] = [];
        proxy.answer = (request) => {
          const path = new URL(request.url).pathname;
          if (/\/locks(\/|$)/.test(path)) {
            locks.push(request.method);
          }
          return Promise.resolve(undefined);
        };
        setLockCatchUpMaxCommitsForTesting(1);
        try {
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "alice again", {
              deferred: true,
            }),
            5,
          );
        } finally {
          setLockCatchUpMaxCommitsForTesting();
        }
        const asks = locks.filter((method) => method === "POST");
        assertEquals(asks.length, 2);
        assert(locks.indexOf("DELETE") < locks.lastIndexOf("POST"));
        assertEquals(await servedVersions(serve), [1, 2, 3, 4, 5]);
      });
    });
  },
});

/**
 * a command lease granted at serve and recorded as a command of this checkout
 * held it, in a process that no longer runs
 */
async function leaseLeftByDeadCommand(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
): Promise<{ leaseId: string; record: string }> {
  return await withClientEnv(scratch, env, ["model", "method"], async () => {
    try {
      const resolution = await resolveDatastoreForRepo(client.repoDir);
      const root = (await v3LocationOf(resolution)).path;
      const binding = serveUpstreamAt(root)!;
      const serveClient = binding.client();
      try {
        const lockKey =
          `data/${serve.modelType.normalized}/${serve.models.web}/.lock`;
        const reply = await serveClient.acquireLock(
          lockKey,
          30_000,
          0,
          new AbortController().signal,
        );
        assert(reply.acquired);
        const leaseId = reply.lease.leaseId;
        const record = join(root, "command_leases", `${leaseId}.json`);
        await Deno.mkdir(join(root, "command_leases"), { recursive: true });
        await Deno.writeTextFile(
          record,
          JSON.stringify({
            leaseId,
            lockKey,
            serverUrl: binding.target.serverUrl,
            caller: createHash("sha256").update(binding.target.token ?? "")
              .digest("hex"),
            // no process has this pid
            pid: 2_000_000_000,
            process: (await localProcess()).identity,
          }),
        );
        return { leaseId, record };
      } finally {
        serveClient.close();
      }
    } finally {
      await endCommand();
    }
  });
}

Deno.test({
  name:
    "serve online, a killed command's lock: the next command of the checkout releases the lease its dead predecessor held and takes the lock without waiting out its TTL",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        const dead = await leaseLeftByDeadCommand(scratch, serve, alice, env);
        const locks: string[] = [];
        proxy.answer = (request) => {
          const path = new URL(request.url).pathname;
          if (/\/locks(\/|$)/.test(path)) {
            locks.push(`${request.method} ${path.split("/").at(-1)}`);
          }
          return Promise.resolve(undefined);
        };
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "after the kill"),
          2,
        );
        assertEquals(locks[0], `DELETE ${dead.leaseId}`);
        assertEquals(locks[1], "POST locks");
        assertEquals(
          await Deno.stat(dead.record).catch(() => undefined),
          undefined,
        );
        assertEquals(await servedVersions(serve), [1, 2]);
      });
    });
  },
});

/** a follower with no leader: reads pass, a lock or commit is refused */
function refuseWritesWithoutLeader(
  proxy: OfflineProxy,
  options: { readonly inFlight?: boolean } = {},
): string[] {
  const refused: string[] = [];
  proxy.answer = (request) => {
    const path = new URL(request.url).pathname;
    if (
      request.method === "GET" || !/\/(locks|commits)(\/|$)/.test(path)
    ) {
      return Promise.resolve(undefined);
    }
    refused.push(`${request.method} ${path}`);
    return Promise.resolve(Response.json(
      {
        code: "serve_not_leader",
        message: "This serve node does not lead the datastore; try again",
        ...(options.inFlight === true ? { inFlight: true } : {}),
      },
      { status: 503, headers: { "retry-after": "5" } },
    ));
  };
  return refused;
}

Deno.test({
  name:
    "serve offline, no leader: under an explicit lease a lock refused as not the leader takes the checkout offline at once, the command queues, and the next lands it under the lease",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const lease = await takeLease(scratch, serve, alice, env);

        const refused = refuseWritesWithoutLeader(proxy);
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        const started = performance.now();
        try {
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "no leader", {
              deferred: true,
            }),
            2,
          );
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        assert(performance.now() - started < 15_000);
        // the bind's renewal only: the lock goes offline on its refusal
        assertEquals(leaseRenewals(refused), 1);
        assertEquals(await servedVersions(serve), [1]);
        const offline = notices.find((notice) =>
          notice.notice === "datastore_offline"
        );
        assert(
          offline?.notice === "datastore_offline" &&
            offline.message.includes("no leader"),
        );
        assert(
          notices.some((notice) =>
            notice.notice === "datastore_offline_queued"
          ),
        );

        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/2\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 2,
          by: "no leader",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, no leader: without a lease a lock refused as not the leader is not queued and fails as serve_not_leader with exit 75",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const refused = refuseWritesWithoutLeader(proxy);
        setServeReadRefusalBudgetForTesting(300);
        setServeLockRefusalBudgetForTesting(300);
        let error: Error;
        try {
          error = await assertRejects(
            () =>
              lockedSave(scratch, serve, alice, env, "no leader", {
                deferred: true,
              }),
            ServeNotLeaderError,
          );
        } finally {
          setServeReadRefusalBudgetForTesting(undefined);
          setServeLockRefusalBudgetForTesting(undefined);
        }
        assert(
          refused.filter((call) => /^POST .*\/locks$/.test(call)).length > 1,
          refused.join(", "),
        );
        assertEquals(exitCodeForError(error), 75);
        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1]);
      });
    });
  },
});

/** counts the lease renewals (PUT locks/{id}) the proxy saw */
function leaseRenewals(refused: readonly string[]): number {
  return refused.filter((call) => /^PUT .*\/locks\/[^/]+$/.test(call))
    .length;
}

Deno.test({
  name:
    "serve offline, no leader: under an explicit lease a renewal refused as forwarded in flight takes the checkout offline after one renewal, and the command queues",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const lease = await takeLease(scratch, serve, alice, env);
        const refused = refuseWritesWithoutLeader(proxy, { inFlight: true });
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "in flight", {
              deferred: true,
            }),
            2,
          );
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        // the bind's renewal only: the lock goes offline on its refusal
        assertEquals(leaseRenewals(refused), 1);
        assert(
          notices.some((notice) =>
            notice.notice === "datastore_offline_queued"
          ),
        );
        assertEquals(await servedVersions(serve), [1]);

        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/2\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, no leader: without a lease a lock refused as forwarded in flight is not queued and fails with exit 75",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const refused = refuseWritesWithoutLeader(proxy, { inFlight: true });
        setServeReadRefusalBudgetForTesting(300);
        // this budget starts before the first cancel, so a slow host needs room
        setServeLockRefusalBudgetForTesting(2_000);
        let error: ServeNotLeaderError;
        try {
          error = await assertRejects(
            () =>
              lockedSave(scratch, serve, alice, env, "in flight", {
                deferred: true,
              }),
            ServeNotLeaderError,
          );
        } finally {
          setServeReadRefusalBudgetForTesting(undefined);
          setServeLockRefusalBudgetForTesting(undefined);
        }
        assert(
          refused.filter((call) => /^DELETE .*\/locks\/requests\//.test(call))
            .length > 1,
          refused.join(", "),
        );
        assert(error.inFlight);
        assertEquals(exitCodeForError(error), 75);
        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, frozen leader: under an explicit lease a renewal serve never answers takes the checkout offline within 15 s after one renewal, and the command queues",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        const lease = await takeLease(scratch, serve, alice, env);
        // a leader stopped mid-reply: the renewal is accepted, never answered
        const hung: string[] = [];
        const unhang: Array<() => void> = [];
        proxy.answer = (request) => {
          const path = new URL(request.url).pathname;
          if (request.method !== "PUT" || !/\/locks\/[^/]+$/.test(path)) {
            return Promise.resolve(undefined);
          }
          hung.push(`${request.method} ${path}`);
          return new Promise((resolve) =>
            unhang.push(() => resolve(new Response(null, { status: 503 })))
          );
        };
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        let outcome:
          | { readonly version: number }
          | { readonly error: unknown }
          | undefined;
        const saving = lockedSave(scratch, serve, alice, env, "frozen", {
          deferred: true,
        }).then(
          (version) => outcome = { version },
          (error) => outcome = { error },
        );
        try {
          await waitFor(
            () => outcome !== undefined,
            "the leased write to go offline and queue",
            { timeoutMs: 15_000 },
          );
        } finally {
          for (const release of unhang) release();
          await saving;
          setServeOfflineNoticeWriter(undefined);
        }
        assertEquals(outcome, { version: 2 });
        assertEquals(leaseRenewals(hung), 1);
        assert(
          notices.some((notice) =>
            notice.notice === "datastore_offline_queued"
          ),
        );
        assertEquals(await servedVersions(serve), [1]);

        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2]);
        const fenced = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => /\/out\/2\//.test(key))
        );
        assert(fenced.every((entry) => entry.leaseFence === lease.fence));
      });
    });
  },
});

Deno.test({
  name:
    "serve offline, frozen leader: a command whose bind-time renewal times out never sends the entries it inherited, and queues its own write within 15 s",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "online"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "inherited"),
          2,
        );
        proxy.up();
        // a leader stopped mid-reply: renewals and commits are accepted, never
        // answered
        const hung: string[] = [];
        const unhang: Array<() => void> = [];
        proxy.answer = (request) => {
          const path = new URL(request.url).pathname;
          const renewal = request.method === "PUT" &&
            /\/locks\/[^/]+$/.test(path);
          const commit = request.method === "POST" && /\/commits$/.test(path);
          if (!renewal && !commit) return Promise.resolve(undefined);
          hung.push(`${request.method} ${path}`);
          return new Promise((resolve) =>
            unhang.push(() => resolve(new Response(null, { status: 503 })))
          );
        };
        let outcome:
          | { readonly version: number }
          | { readonly error: unknown }
          | undefined;
        const saving = lockedSave(scratch, serve, alice, env, "frozen", {
          deferred: true,
        }).then(
          (version) => outcome = { version },
          (error) => outcome = { error },
        );
        try {
          await waitFor(
            () => outcome !== undefined,
            "the leased write to go offline and queue",
            { timeoutMs: 15_000 },
          );
        } finally {
          for (const release of unhang) release();
          await saving;
        }
        assertEquals(outcome, { version: 3 });
        assertEquals(
          hung.filter((call) => call.startsWith("POST ")),
          [],
          "no inherited entry was sent",
        );
        assertEquals(leaseRenewals(hung), 1);
        assertEquals(await servedVersions(serve), [1]);

        proxy.answer = undefined;
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await servedVersions(serve), [1, 2, 3]);
      });
    });
  },
});

for (const inFlight of [false, true]) {
  Deno.test({
    name:
      `serve offline, no leader: a command whose bind-time renewal is refused as not the leader${
        inFlight ? ", forwarded in flight," : ""
      } never sends the entries it inherited, and queues its own write`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await withScratch(async (scratch) => {
        const serve = await scratch.serve({ grants: TEAM });
        const alice = await scratch.client("a");
        await withProxy(serve, async (proxy) => {
          const env = serveEnv(proxy, "alice-token");
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, "online"),
          );
          await takeLease(scratch, serve, alice, env);
          await proxy.down();
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "inherited"),
            2,
          );
          proxy.up();
          const refused = refuseWritesWithoutLeader(proxy, { inFlight });
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "no leader", {
              deferred: true,
            }),
            3,
          );
          assertEquals(
            refused.filter((call) => call.startsWith("POST ")),
            [],
            "no inherited entry was sent",
          );
          assertEquals(leaseRenewals(refused), 1);
          assertEquals(await servedVersions(serve), [1]);

          proxy.answer = undefined;
          await command(scratch, alice, env, () => Promise.resolve());
          assertEquals(await servedVersions(serve), [1, 2, 3]);
        });
      });
    },
  });
}

async function releaseLease(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
  model: string = serve.models.web,
): Promise<number> {
  return await withClientEnv(scratch, env, ["model", "unlock"], async () => {
    try {
      const resolution = await resolveDatastoreForRepo(client.repoDir);
      const root = (await v3LocationOf(resolution)).path;
      const lockKey = `data/${serve.modelType.normalized}/${model}/.lock`;
      const queued = await offlineEntriesUnderCheckoutLease(
        root,
        client.repoDir,
        lockKey,
      );
      const serveClient = serveUpstreamAt(root)!.client();
      try {
        assert(
          await releaseExplicitLease(
            root,
            serveClient,
            `data/${serve.modelType.normalized}/${model}/.lock`,
            new AbortController().signal,
          ),
        );
        return queued;
      } finally {
        serveClient.close();
      }
    } finally {
      await endCommand();
    }
  });
}

Deno.test({
  name:
    "serve offline: an entry queued under a lease released before the flush lands under the checkout's newer lease, and so does the one queued behind it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline one"),
          2,
        );
        proxy.up();
        assertEquals(await releaseLease(scratch, serve, alice, env), 1);
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline two"),
          3,
        );
        proxy.up();
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await lockedSave(scratch, serve, alice, env, "online");
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const flush = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assertEquals(
          [flush?.landed, flush?.waiting],
          [2, 0],
          JSON.stringify(notices),
        );
        assertEquals(
          await withOutbox(
            scratch,
            alice,
            env,
            async (box) => (await box.entries()).entries.length,
          ),
          0,
        );
        assertEquals((await servedVersions(serve)).slice(0, 4), [1, 2, 3, 4]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: an entry another member's lease covers waits with a warning naming why, and lands on the first command after that lease is released",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "offline"),
          2,
        );
        proxy.up();
        await releaseLease(scratch, serve, alice, env);
        await takeLease(scratch, serve, bob, bobEnv);

        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const waited = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assert(waited?.notice === "datastore_offline_flush");
        assertEquals([waited.landed, waited.waiting], [0, 1]);
        assertEquals(
          waited.waitingWrites.map((write) => write.reason),
          ["lease-held-elsewhere"],
        );

        await releaseLease(scratch, serve, bob, bobEnv);
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          await withOutbox(
            scratch,
            alice,
            env,
            async (box) => (await box.entries()).entries.length,
          ),
          0,
        );
        assertEquals(await versionBy(scratch, serve, alice, env, 2), "offline");
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: an entry whose flush reply was cut off after it landed, its lease released since, is settled once by the next command, never landed twice",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        await lockedSave(scratch, serve, alice, env, "offline");
        proxy.up();
        let cut = false;
        proxy.answer = async (request, forward) => {
          if (
            cut || request.method !== "POST" ||
            !new URL(request.url).pathname.endsWith("/commits")
          ) {
            return undefined;
          }
          cut = true;
          const reply = await forward();
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("cut off"));
              },
            }),
            { status: reply.status, headers: reply.headers },
          );
        };
        await command(scratch, alice, env, () => Promise.resolve());
        assert(cut);
        proxy.answer = undefined;
        await releaseLease(scratch, serve, alice, env);
        await takeLease(scratch, serve, alice, env);
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          await withOutbox(
            scratch,
            alice,
            env,
            async (box) => (await box.entries()).entries.length,
          ),
          0,
        );
        assertEquals(await servedVersions(serve), [1, 2]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: an entry sent under the checkout's newer lease is judged on its own base, so a version another member wrote after the old lease ended stays, and the entry lands past it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "alice offline"),
          2,
        );
        proxy.up();
        await releaseLease(scratch, serve, alice, env);
        assertEquals(
          await writeCommand(
            scratch,
            bob,
            bobEnv,
            async (repos) =>
              (await repos.unifiedDataRepo.save(
                serve.modelType,
                serve.models.web,
                dataOf("out", DATA_ID),
                json({ by: "bob online" }),
              )).version,
          ),
          2,
        );
        await takeLease(scratch, serve, alice, env);
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const flush = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assert(flush?.notice === "datastore_offline_flush");
        assertEquals([flush.landed, flush.waiting], [1, 0]);
        assertEquals(
          await versionBy(scratch, serve, bob, bobEnv, 2),
          "bob online",
        );
        const served = await servedVersions(serve);
        assertEquals(new Set(served).size, served.length);
        const landed = (await serve.log()).filter((entry) =>
          entry.keys.some((key) => key.endsWith("/out/3/metadata.yaml"))
        );
        assertEquals(landed.length, 1);
        assertEquals(
          await versionBy(scratch, serve, alice, env, 3),
          "alice offline",
        );
      });
    });
  },
});

async function versionsOf(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  env: Record<string, string | undefined>,
): Promise<number[]> {
  resetServeOfflineForTesting();
  return await readCommand(
    scratch,
    client,
    env,
    (repos) =>
      repos.unifiedDataRepo.listVersions(
        serve.modelType,
        serve.models.web,
        "out",
      ),
  );
}

/** as a separate swamp process: its writer instance and journal rows are its own */
async function inOtherProcess(fn: () => Promise<unknown>): Promise<void> {
  const replies: string[] = [];
  const host = startProcessHost<"go", string>(
    "offline-writer",
    (post) => () => {
      // once its work is done the process has ended, as a CLI command's has
      fn().then(() => {
        endWriterInstanceForTesting();
        post("done");
      }, (error) => post(`failed: ${error}`));
    },
    (message) => void replies.push(message),
  );
  try {
    host.postMessage("go");
    await waitFor(() => replies.length > 0, "the other process to finish", {
      timeoutMs: 60_000,
    });
  } finally {
    host.terminate();
  }
  assertEquals(replies, ["done"]);
}

interface OrphanRun {
  readonly queuedAs: number[];
  readonly alice: number[];
  readonly bob: number[];
  readonly served: number[];
}

interface LeftoverRun {
  before?: (string | null)[];
  held?: (string | null)[];
  swept: (string | null)[];
  sweptAgain: number;
  catalog?: number[];
}

/**
 * as days of use leave a checkout: dirty tracking started long ago and every
 * file written before the command now starting
 */
async function ageCheckout(repoDir: string): Promise<void> {
  const catalog = new DatabaseSync(v3CatalogPath(repoDir));
  try {
    catalog.prepare(
      "UPDATE catalog_meta SET value = '0' WHERE key = 'dirty_tracking_since'",
    ).run();
  } finally {
    catalog.close();
  }
  const old = new Date(Date.now() - 60 * 60 * 1000);
  const walk = async (dir: string): Promise<void> => {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) await walk(path);
      else if (entry.isFile && !/\.db(-wal|-shm)?$/.test(entry.name)) {
        await Deno.utime(path, old, old);
      }
    }
  };
  await walk(repoDir);
}

/** as the outbox's retention does once a landing is old enough */
async function pruneLanded(repoDir: string): Promise<void> {
  let pruned = 0;
  const walk = async (dir: string): Promise<void> => {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) await walk(path);
      else if (entry.name === COMMIT_OUTBOX_FILE) {
        const outbox = new DatabaseSync(path);
        try {
          pruned += Number(
            outbox.prepare("DELETE FROM outbox_landed_offline").run().changes,
          );
        } finally {
          outbox.close();
        }
      }
    }
  };
  await walk(repoDir);
  assert(pruned > 0, "the outbox recorded the landing");
}

/**
 * alice queues offline under a lease, which ends; bob writes meanwhile; the
 * flush renumbers alice's versions past bob's, leaving some queued numbers free
 */
async function renumberedFlush(
  queued: number,
  bobWrites: number,
  options: {
    readonly offlineElsewhere?: boolean;
    readonly landFrom?: "copy";
    readonly keepMarker?: boolean;
    /** the outbox still holds every queued number when the teardown retires */
    readonly outboxHolds?: boolean;
    readonly abortRetire?: boolean;
    /** the landing skips the retire; the sweep then runs as named */
    readonly leftovers?: "sweep" | "held" | "unreachable";
    /**
     * before the recovering command, the checkout is as a real one is by
     * then: its dirty tracking and its files older than the flush
     */
    readonly aged?: boolean;
    /** the queued number the outbox still holds in the recovering command */
    readonly stillHeld?: number;
    /** the outbox has pruned its record of the landing by then */
    readonly pruneLanded?: boolean;
  } = {},
): Promise<
  & OrphanRun
  & LeftoverRun
  & {
    readonly aliceAt: (string | null)[];
    readonly midway?: (string | null)[];
  }
> {
  let midway: (string | null)[] | undefined;
  let result:
    | (OrphanRun & LeftoverRun & { aliceAt: (string | null)[] })
    | undefined;
  await withScratch(async (scratch) => {
    const serve = await scratch.serve({ grants: TEAM });
    const alice = await scratch.client("a");
    const bob = await scratch.client("b");
    const bobEnv = serveEnv(serve, "bob-token");
    await withProxy(serve, async (proxy) => {
      const env = serveEnv(proxy, "alice-token");
      await command(scratch, alice, env, (ctx) => saveOut(ctx, serve, "first"));
      await takeLease(scratch, serve, alice, env);
      await proxy.down();
      const queuedAs: number[] = [];
      const queue = async () => {
        for (let i = 0; i < queued; i++) {
          queuedAs.push(
            await lockedSave(scratch, serve, alice, env, `alice offline ${i}`),
          );
        }
      };
      if (options.offlineElsewhere === true) await inOtherProcess(queue);
      else await queue();
      proxy.up();
      await releaseLease(scratch, serve, alice, env);
      for (let i = 0; i < bobWrites; i++) {
        await writeCommand(
          scratch,
          bob,
          bobEnv,
          async (repos) =>
            (await repos.unifiedDataRepo.save(
              serve.modelType,
              serve.models.web,
              dataOf("out", DATA_ID),
              json({ by: `bob ${i}` }),
            )).version,
        );
      }
      if (options.landFrom === "copy") {
        // another copy of the checkout lands the entries; this one settles them
        const elsewhere = { ...alice, repoDir: `${alice.repoDir}-copy` };
        await copy(alice.repoDir, elsewhere.repoDir);
        await command(scratch, elsewhere, env, () => Promise.resolve());
      }
      let aborting: AbortController | undefined;
      const faults = () =>
        setV3DatastoreFaultsForTesting({
          ...(options.leftovers === undefined ? {} : { retireNothing: true }),
          wrapOutbox: (outbox) =>
            new Proxy(outbox, {
              get(target, property) {
                if (
                  property === "holdsQueuedVersion" &&
                  options.outboxHolds === true
                ) {
                  return () => Promise.resolve(true);
                }
                if (
                  property === "holdsQueuedVersion" && aborting !== undefined
                ) {
                  return () => {
                    aborting!.abort();
                    return Promise.reject(
                      new DOMException("aborted", "AbortError"),
                    );
                  };
                }
                const value = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }) as SqliteCommitOutbox,
        });
      // set in the process that flushes, whose state is its own
      const flush = () => (faults(),
        command(scratch, alice, env, async () => {
          if (options.keepMarker === true) keepV3WriterMarkers();
          if (options.abortRetire !== true) return;
          const handle = v3DatastoreFor(
            alice.repoDir,
            await v3LocationOf(await resolveDatastoreForRepo(alice.repoDir)),
          );
          assert(handle.hasQueuedRetirements?.() === true);
          aborting = new AbortController();
          try {
            await assertRejects(() =>
              handle.retireQueuedVersions!(aborting!.signal)
            );
          } finally {
            aborting = undefined;
          }
          assertEquals(handle.hasQueuedRetirements?.(), true);
        }).finally(() => setV3DatastoreFaultsForTesting(undefined)));
      const marked = options.keepMarker === true ||
        options.outboxHolds === true;
      // a kept marker is recovered by the next swamp process, not its own
      if (marked) await inOtherProcess(flush);
      else await flush();
      if (marked) {
        // the kept marker's process has ended, as a CLI command's has by the
        // next one; that command recovers what the teardown left
        const markers = await listWriterMarkerFiles(alice.repoDir);
        assert(markers.length > 0, "the teardown kept its marker");
        for (const { path, file } of markers) {
          if (file.kind !== "marker") continue;
          await Deno.writeTextFile(
            path,
            JSON.stringify({
              ...file.marker,
              pid: GONE_PID,
              ...(file.marker.process === undefined ? {} : {
                process: { ...file.marker.process, startTime: "gone:0" },
              }),
            }),
          );
        }
        if (options.aged === true) await ageCheckout(alice.repoDir);
        if (options.pruneLanded === true) await pruneLanded(alice.repoDir);
        const held = options.stillHeld === undefined
          ? undefined
          : queuedAs[options.stillHeld];
        if (held !== undefined) {
          setV3DatastoreFaultsForTesting({
            wrapOutbox: (outbox) =>
              new Proxy(outbox, {
                get(target, property) {
                  if (property === "holdsQueuedVersion") {
                    return (
                      _ns: string,
                      _partition: string,
                      _name: string,
                      version: number,
                    ) => Promise.resolve(version === held);
                  }
                  const value = Reflect.get(target, property);
                  return typeof value === "function"
                    ? value.bind(target)
                    : value;
                },
              }) as SqliteCommitOutbox,
          });
        }
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          if (held !== undefined) setV3DatastoreFaultsForTesting(undefined);
        }
        if (held !== undefined) {
          midway = [];
          for (const version of queuedAs) {
            midway.push(await versionBy(scratch, serve, alice, env, version));
          }
          // the number is free now: the next writer's teardown sweeps it
          await command(scratch, alice, env, () => Promise.resolve());
        }
      }
      const at = async () => {
        const found: (string | null)[] = [];
        for (const version of queuedAs) {
          found.push(await versionBy(scratch, serve, alice, env, version));
        }
        return found;
      };
      const leftover: LeftoverRun = { swept: [], sweptAgain: 0 };
      if (options.leftovers !== undefined) {
        leftover.before = await at();
        // a read model an earlier build kept carries no sweep marker
        const state = new DatabaseSync(
          join(swampPath(alice.repoDir), "_read_model_v3", "_read_model_v3.db"),
        );
        try {
          state.prepare(
            "DELETE FROM meta WHERE key = ? OR key LIKE ?",
          ).run("queued_leftovers_swept", "queued_leftovers_swept:%");
        } finally {
          state.close();
        }
        const sweep = () =>
          command(scratch, alice, env, () => Promise.resolve());
        if (options.leftovers === "held") {
          setV3DatastoreFaultsForTesting({
            wrapOutbox: (outbox) =>
              new Proxy(outbox, {
                get(target, property) {
                  if (property === "holdsQueuedVersion") {
                    return () => Promise.resolve(true);
                  }
                  const value = Reflect.get(target, property);
                  return typeof value === "function"
                    ? value.bind(target)
                    : value;
                },
              }) as SqliteCommitOutbox,
          });
          try {
            await sweep();
          } finally {
            setV3DatastoreFaultsForTesting(undefined);
          }
          leftover.held = await at();
        } else if (options.leftovers === "unreachable") {
          await proxy.down();
          await sweep().catch(() => {});
          proxy.up();
          leftover.held = await at();
        }
        await sweep();
        leftover.swept = await at();
        leftover.catalog = await readCommand(
          scratch,
          alice,
          env,
          (repos) =>
            Promise.resolve(
              [...repos.catalogStore.iterate()]
                .filter((row) => row.data_name === "out")
                .map((row) => Number(row.version))
                .sort((a, b) => a - b),
            ),
        );
        setV3DatastoreFaultsForTesting({
          wrapOutbox: (outbox) =>
            new Proxy(outbox, {
              get(target, property) {
                if (property === "renumberedAway") leftover.sweptAgain++;
                const value = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }) as SqliteCommitOutbox,
        });
        try {
          await sweep();
        } finally {
          setV3DatastoreFaultsForTesting(undefined);
        }
      }
      const aliceAt = await at();
      result = {
        ...leftover,
        queuedAs,
        alice: await versionsOf(scratch, serve, alice, env),
        bob: await versionsOf(scratch, serve, bob, bobEnv),
        served: [...new Set(await servedVersions(serve))].sort((a, b) => a - b),
        aliceAt,
        ...(midway === undefined ? {} : { midway }),
      };
    });
  });
  return result!;
}

for (
  const shape of [
    { queued: 2, bobWrites: 1, freed: [3] },
    { queued: 3, bobWrites: 2, freed: [4] },
    { queued: 1, bobWrites: 1, freed: [] },
  ]
) {
  Deno.test({
    name:
      `serve offline: ${shape.queued} write(s) queued offline that land renumbered past ${shape.bobWrites} written meanwhile leave the queuing checkout's versions equal to serve's, and a version another member wrote at a queued number stays (swamp-club#5321)`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const run = await renumberedFlush(shape.queued, shape.bobWrites);
      const report = JSON.stringify(run);
      assertEquals(run.alice, run.bob, report);
      assertEquals(run.bob, run.served, report);
      for (const [index, version] of run.queuedAs.entries()) {
        if (shape.freed.includes(version)) {
          assertEquals(run.aliceAt[index], null, report);
        } else if (version <= shape.bobWrites + 1) {
          assertEquals(run.aliceAt[index], `bob ${version - 2}`, report);
        }
      }
    },
  });
}

Deno.test({
  name:
    "serve offline: writes another swamp process queued offline, flushed renumbered by this one, leave no version at their queued numbers (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, { offlineElsewhere: true });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: writes another copy of the checkout landed renumbered are settled here with no version at their queued numbers (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, { landFrom: "copy" });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: a flush whose teardown kept its writer marker leaves the renumbered queued versions to the next command's recovery, which removes them (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, {
      keepMarker: true,
      offlineElsewhere: true,
    });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: a retirement skipped because the outbox still holds its number keeps the teardown's writer marker, and the next command's recovery leaves no version at its queued numbers (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, {
      offlineElsewhere: true,
      outboxHolds: true,
    });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: in a checkout aged as a real one is, a retirement the outbox held back is swept by the next writer, so recovery's targeted scan leaves no version at a queued number (swamp-club#5449)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, {
      offlineElsewhere: true,
      outboxHolds: true,
      aged: true,
    });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
    assertEquals(run.aliceAt, ["bob 0", null], JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: versions left at queued numbers while another queued entry still holds one are retired in turn, each once the outbox lets its number go (swamp-club#5449)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(3, 1, {
      offlineElsewhere: true,
      outboxHolds: true,
      aged: true,
      stillHeld: 2,
    });
    // queued at 2, 3 and 4; bob took 2; 4 is still held at the first sweep
    assertEquals(
      run.midway,
      ["bob 0", null, "alice offline 2"],
      JSON.stringify(run),
    );
    assertEquals(run.aliceAt, ["bob 0", null, null], JSON.stringify(run));
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: a version left at a queued number is still retired after the outbox prunes its record of the landing (swamp-club#5449)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, {
      offlineElsewhere: true,
      outboxHolds: true,
      aged: true,
      pruneLanded: true,
    });
    assertEquals(run.aliceAt, ["bob 0", null], JSON.stringify(run));
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: retirements an abort cut short stay due, and the teardown retires them (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const run = await renumberedFlush(2, 1, {
      landFrom: "copy",
      abortRetire: true,
    });
    assertEquals(run.alice, run.bob, JSON.stringify(run));
  },
});

Deno.test({
  name:
    "serve offline: retiring the versions an entry landed renumbered leaves a sibling entry that still waits untouched, its version and latest as queued (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM, models: ["db"] });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      const web = serve.models.web;
      const db = serve.models.db;
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(scratch, alice, env, async (ctx) => {
          await saveOut(ctx, serve, "first web", web);
          await saveOut(ctx, serve, "first db", db);
        });
        await takeLease(scratch, serve, alice, env, web);
        await takeLease(scratch, serve, alice, env, db);
        await proxy.down();
        // queued by an earlier command, a process that has ended since
        await inOtherProcess(async () => {
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "A", { model: web }),
            2,
          );
          assertEquals(
            await lockedSave(scratch, serve, alice, env, "B", { model: db }),
            2,
          );
        });
        proxy.up();
        await releaseLease(scratch, serve, alice, env, web);
        await releaseLease(scratch, serve, alice, env, db);
        await takeLease(scratch, serve, bob, bobEnv, db);
        await writeCommand(
          scratch,
          bob,
          bobEnv,
          async (repos) =>
            (await repos.unifiedDataRepo.save(
              serve.modelType,
              web,
              dataOf("out", DATA_ID),
              json({ by: "bob web" }),
            )).version,
        );
        const notices: ServeOfflineNotice[] = [];
        setServeOfflineNoticeWriter((notice) => notices.push(notice));
        try {
          await command(scratch, alice, env, () => Promise.resolve());
        } finally {
          setServeOfflineNoticeWriter(undefined);
        }
        const flush = notices.find((notice) =>
          notice.notice === "datastore_offline_flush"
        );
        assert(flush?.notice === "datastore_offline_flush");
        assertEquals([flush.landed, flush.waiting], [1, 1]);
        assertEquals(await versionBy(scratch, serve, alice, env, 2, db), "B");
        assertEquals(await latestBy(scratch, serve, alice, env, db), {
          version: 2,
          by: "B",
        });
        assertEquals(
          await versionsOf(scratch, serve, alice, env),
          await versionsOf(scratch, serve, bob, bobEnv),
        );
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: retiring a version freed by a renumbered landing leaves a later queued version of the same name, its send cut off, listed with its queued bytes (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        // one lease each, so each entry is sent alone
        for (const by of ["A0", "A1", "A2"]) {
          await takeLease(scratch, serve, alice, env);
          await proxy.down();
          await lockedSave(scratch, serve, alice, env, by);
          proxy.up();
          await releaseLease(scratch, serve, alice, env);
        }
        await writeCommand(
          scratch,
          bob,
          bobEnv,
          async (repos) =>
            (await repos.unifiedDataRepo.save(
              serve.modelType,
              serve.models.web,
              dataOf("out", DATA_ID),
              json({ by: "bob" }),
            )).version,
        );
        let posts = 0;
        let headers: Headers | undefined;
        proxy.answer = async (request, forward) => {
          if (
            request.method !== "POST" ||
            !new URL(request.url).pathname.endsWith("/commits")
          ) {
            return undefined;
          }
          posts++;
          // a lease-lost entry costs two sends: its own lease, then none
          if (posts <= 4) {
            const reply = await forward();
            headers = reply.headers;
            return reply;
          }
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("cut off"));
              },
            }),
            { status: 200, ...(headers === undefined ? {} : { headers }) },
          );
        };
        await command(scratch, alice, env, () => Promise.resolve());
        proxy.answer = undefined;
        // read-only commands, which never flush what is still queued
        const mine = await versionsOf(scratch, serve, alice, env);
        assert(mine.includes(4), JSON.stringify(mine));
        assert(!mine.includes(3), JSON.stringify(mine));
        assertEquals(await versionBy(scratch, serve, alice, env, 4), "A2");
        assertEquals(await versionBy(scratch, serve, alice, env, 2), "bob");
      });
    });
  },
});

/** a recovery of alice's read model as a full rebuild runs it */
async function rebuildReadModel(
  scratch: Scratch,
  client: Client,
  env: Record<string, string | undefined>,
): Promise<void> {
  await withClientEnv(scratch, env, ["datastore", "status"], async () => {
    try {
      await requireInitializedRepoUnlocked({
        repoDir: client.repoDir,
        outputMode: "json",
      });
      const location = await v3LocationOf(
        await resolveDatastoreForRepo(client.repoDir),
      );
      const handle = v3DatastoreFor(client.repoDir, location);
      await handle.readModel.recover(location.namespace ?? "", {
        since: 0,
        admits: () => true,
        signal: AbortSignal.timeout(60_000),
        entry: "view_change",
      });
    } finally {
      await endCommand();
    }
  });
}

Deno.test({
  name:
    "serve offline: a write queued offline stays readable, latest included, when the next command recovers the checkout a dropped unit left while the write still waits, and lands as queued (swamp-club#5331)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM, models: ["db"] });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      const web = serve.models.web;
      const db = serve.models.db;
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(scratch, alice, env, async (ctx) => {
          await saveOut(ctx, serve, "first web", web);
          await saveOut(ctx, serve, "first db", db);
        });
        await takeLease(scratch, serve, alice, env, web);
        await takeLease(scratch, serve, alice, env, db);
        await proxy.down();
        await inOtherProcess(async () => {
          resetServeLeasesForTesting();
          resetLeaseRenewalsForTesting();
          resetServeOfflineForTesting();
          await withClientEnv(scratch, env, ["model", "method"], async () => {
            try {
              const ctx = await requireInitializedRepoUnlocked({
                repoDir: alice.repoDir,
                outputMode: "json",
              });
              let release!: () => void;
              const gate = new Promise<void>((resolve) => release = resolve);
              const x = runInRootUnitOfWork(
                ctx.repoContext,
                { flush: undefined },
                async () => {
                  await gate;
                  await saveOut(ctx, serve, "X dropped", web);
                  throw new Error("X fails");
                },
              );
              await runInRootUnitOfWork(
                ctx.repoContext,
                { flush: undefined },
                () => saveOut(ctx, serve, "Q queued", db),
              );
              release();
              await assertRejects(() => x);
            } finally {
              await endCommand();
            }
          });
        });
        for (
          const { path, file } of await listWriterMarkerFiles(alice.repoDir)
        ) {
          if (file.kind !== "marker") continue;
          await Deno.writeTextFile(
            path,
            JSON.stringify({
              ...file.marker,
              pid: GONE_PID,
              ...(file.marker.process === undefined ? {} : {
                process: { ...file.marker.process, startTime: "gone:0" },
              }),
            }),
          );
        }
        proxy.up();
        await releaseLease(scratch, serve, alice, env, web);
        await releaseLease(scratch, serve, alice, env, db);
        await takeLease(scratch, serve, bob, bobEnv, db);
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          await versionBy(scratch, serve, alice, env, 2, db),
          "Q queued",
        );
        assertEquals(await latestBy(scratch, serve, alice, env, db), {
          version: 2,
          by: "Q queued",
        });
        await releaseLease(scratch, serve, bob, bobEnv, db);
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          await versionBy(scratch, serve, alice, env, 2, db),
          "Q queued",
        );
        assertEquals(await latestBy(scratch, serve, alice, env, db), {
          version: 2,
          by: "Q queued",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a write queued offline stays readable, latest included, through a full rebuild of the read model (swamp-club#5331)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(
          await lockedSave(scratch, serve, alice, env, "queued"),
          2,
        );
        await rebuildReadModel(scratch, alice, env);
        assertEquals(await versionBy(scratch, serve, alice, env, 2), "queued");
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 2,
          by: "queued",
        });
        assertEquals(await versionsOf(scratch, serve, alice, env), [1, 2]);
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a rebuild never shows a queued write at a version number another member's applied commit holds, and keeps that commit's bytes (swamp-club#5331)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        assertEquals(await lockedSave(scratch, serve, alice, env, "alice"), 2);
        proxy.up();
        await releaseLease(scratch, serve, alice, env);
        assertEquals(
          await writeCommand(
            scratch,
            bob,
            bobEnv,
            async (repos) =>
              (await repos.unifiedDataRepo.save(
                serve.modelType,
                serve.models.web,
                dataOf("out", DATA_ID),
                json({ by: "bob" }),
              )).version,
          ),
          2,
        );
        // read-only, so alice's queued write is not flushed
        assertEquals(await versionsOf(scratch, serve, alice, env), [1, 2]);
        await proxy.down();
        await rebuildReadModel(scratch, alice, env);
        assertEquals(await versionBy(scratch, serve, alice, env, 2), "bob");
        assertEquals(await latestBy(scratch, serve, alice, env), {
          version: 2,
          by: "bob",
        });
      });
    });
  },
});

Deno.test({
  name:
    "serve offline: a checkout behind serve's compaction that sends again an offline write another copy landed renumbered gets serve's 409, reads on past the compaction, and settles it with no version at its queued number (swamp-club#5321)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const bob = await scratch.client("b");
      const bobEnv = serveEnv(serve, "bob-token");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        await proxy.down();
        await lockedSave(scratch, serve, alice, env, "alice offline");
        proxy.up();
        await releaseLease(scratch, serve, alice, env);
        await writeCommand(
          scratch,
          bob,
          bobEnv,
          async (repos) =>
            (await repos.unifiedDataRepo.save(
              serve.modelType,
              serve.models.web,
              dataOf("out", DATA_ID),
              json({ by: "bob" }),
            )).version,
        );
        // another copy of the checkout lands it, and serve compacts past it
        const elsewhere = { ...alice, repoDir: `${alice.repoDir}-copy` };
        await copy(alice.repoDir, elsewhere.repoDir);
        await command(scratch, elsewhere, env, () => Promise.resolve());
        await serve.compact();
        const before = new Set(await servedVersions(serve));
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(
          await withOutbox(
            scratch,
            alice,
            env,
            async (outbox) => (await outbox.entries()).entries.length,
          ),
          0,
        );
        assertEquals(new Set(await servedVersions(serve)), before);
        assertEquals(
          await versionsOf(scratch, serve, alice, env),
          await versionsOf(scratch, serve, bob, bobEnv),
        );
      });
    });
  },
});

for (const mode of ["sweep", "held", "unreachable"] as const) {
  Deno.test({
    name:
      `serve offline: versions an earlier build left at offline writes' queued numbers are removed by the one-time sweep${
        mode === "sweep"
          ? ", once"
          : mode === "held"
          ? " only once no queued entry holds them"
          : " only once serve is reachable"
      }, and a number serve holds keeps its version (swamp-club#5370)`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      // queued 2 and 3; bob took 2; they landed past him, leaving 3 free
      const run = await renumberedFlush(2, 1, {
        offlineElsewhere: true,
        leftovers: mode,
      });
      const report = JSON.stringify(run);
      const free = run.queuedAs.indexOf(3);
      assert(free >= 0, report);
      assertNotEquals(run.before?.[free], null, report);
      if (mode !== "sweep") assertNotEquals(run.held?.[free], null, report);
      assertEquals(run.swept[free], null, report);
      assertEquals(run.swept[run.queuedAs.indexOf(2)], "bob 0", report);
      assertEquals(run.catalog, run.bob, report);
      assertEquals(run.alice, run.bob, report);
      assertEquals(run.sweptAgain, 0, report);
    },
  });
}

Deno.test({
  name:
    "serve offline: a checkout that never landed an offline write marks the one-time sweep done at its first writing command and never looks again (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      const env = serveEnv(serve, "alice-token");
      let looked = 0;
      setV3DatastoreFaultsForTesting({
        wrapOutbox: (outbox) =>
          new Proxy(outbox, {
            get(target, property) {
              if (property === "renumberedAway") looked++;
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }) as SqliteCommitOutbox,
      });
      try {
        await command(scratch, alice, env, (ctx) => saveOut(ctx, serve, "one"));
        await command(scratch, alice, env, (ctx) => saveOut(ctx, serve, "two"));
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "three"),
        );
      } finally {
        setV3DatastoreFaultsForTesting(undefined);
      }
      assertEquals(looked, 1);
    });
  },
});

Deno.test({
  name:
    "a writer's teardown removes, once, a version a commit removed whose file stayed on disk; an offline command removes nothing (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        const first = await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        const second = await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "second"),
        );
        await command(
          scratch,
          alice,
          env,
          (ctx) =>
            ctx.repoContext.unifiedDataRepo.delete(
              serve.modelType,
              serve.models.web,
              "out",
              first,
            ),
        );
        // the next command's catch-up applies the delete to the read model
        await command(scratch, alice, env, () => Promise.resolve());
        const segments = [
          "data",
          ...serve.modelType.normalized.split("/"),
          serve.models.web,
          "out",
          String(first),
        ];
        const dir = join(v3CacheRoot(alice.repoDir, ""), ...segments);
        const meta = join(dir, "metadata.yaml");
        const stateFile = join(
          swampPath(alice.repoDir),
          "_read_model_v3",
          "_read_model_v3.db",
        );
        const state = new DatabaseSync(stateFile);
        try {
          const row = state.prepare(
            "SELECT present FROM materialised_keys WHERE namespace = '' AND record_key = ?",
          ).get(`${segments.join("/")}/metadata.yaml`) as
            | { present: number }
            | undefined;
          assertEquals(row?.present, 0, "the delete recorded the file removed");
          // a read model an earlier build kept carries no sweep flag
          state.prepare("DELETE FROM meta WHERE key = ?").run(
            "tombstoned_versions_swept:",
          );
        } finally {
          state.close();
        }
        const leaveBehind = async () => {
          await Deno.mkdir(dir, { recursive: true });
          await Deno.writeTextFile(meta, "left on disk\n");
        };
        await leaveBehind();
        assertEquals(await versionsOf(scratch, serve, alice, env), [
          first,
          second,
        ]);

        await proxy.down();
        await command(scratch, alice, env, () => Promise.resolve()).catch(
          () => {},
        );
        proxy.up();
        assert(await exists(meta), "an offline command removes nothing");

        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(meta), false);
        assertEquals(await versionsOf(scratch, serve, alice, env), [second]);

        // swept once: a file left again stays until something else clears it
        await leaveBehind();
        await command(scratch, alice, env, () => Promise.resolve());
        assert(await exists(meta), "the sweep ran once");
      });
    });
  },
});

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test({
  name:
    "a walk for versions a commit removed that its budget cuts short sets no flag, and the next teardown resumes it (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        const versions: number[] = [];
        for (const by of ["first", "second", "third"]) {
          versions.push(
            await command(
              scratch,
              alice,
              env,
              (ctx) => saveOut(ctx, serve, by),
            ),
          );
        }
        const removed = versions.slice(0, 2);
        await command(scratch, alice, env, async (ctx) => {
          for (const version of removed) {
            await ctx.repoContext.unifiedDataRepo.delete(
              serve.modelType,
              serve.models.web,
              "out",
              version,
            );
          }
        });
        await command(scratch, alice, env, () => Promise.resolve());
        const metaOf = (version: number) =>
          join(
            v3CacheRoot(alice.repoDir, ""),
            "data",
            ...serve.modelType.normalized.split("/"),
            serve.models.web,
            "out",
            String(version),
            "metadata.yaml",
          );
        for (const version of removed) {
          await Deno.mkdir(dirname(metaOf(version)), { recursive: true });
          await Deno.writeTextFile(metaOf(version), "left\n");
        }
        const stateFile = join(
          swampPath(alice.repoDir),
          "_read_model_v3",
          "_read_model_v3.db",
        );
        const flagged = () => {
          const state = new DatabaseSync(stateFile, { readOnly: true });
          try {
            return state.prepare("SELECT 1 FROM meta WHERE key = ?").get(
              "tombstoned_versions_swept:",
            ) !== undefined;
          } finally {
            state.close();
          }
        };
        const state = new DatabaseSync(stateFile);
        try {
          state.prepare("DELETE FROM meta WHERE key = ?").run(
            "tombstoned_versions_swept:",
          );
        } finally {
          state.close();
        }
        await command(scratch, alice, env, async () => {
          const handle = v3DatastoreFor(
            alice.repoDir,
            await v3LocationOf(await resolveDatastoreForRepo(alice.repoDir)),
          );
          // a budget already spent stops the walk after its first directory
          await handle.queueTombstonedRetirements!(Date.now() - 1);
          await handle.retireQueuedVersions!();
          assertEquals(await exists(metaOf(removed[0])), false);
          assert(
            await exists(metaOf(removed[1])),
            "the cut walk left the rest",
          );
          assertEquals(flagged(), false, "an unfinished walk sets no flag");
        });
        // this command's own teardown resumed the walk and finished it
        assertEquals(await exists(metaOf(removed[1])), false);
        assertEquals(flagged(), true);
        assertEquals(await versionsOf(scratch, serve, alice, env), [
          versions[2],
        ]);
      });
    });
  },
});

Deno.test({
  name:
    "a version a queued write holds in one part of a walk for versions a commit removed keeps the sweep unflagged after a later part finishes, and the next walk removes it (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        const versions: number[] = [];
        for (const by of ["first", "second", "third"]) {
          versions.push(
            await command(
              scratch,
              alice,
              env,
              (ctx) => saveOut(ctx, serve, by),
            ),
          );
        }
        const [held, freed] = versions;
        await command(scratch, alice, env, async (ctx) => {
          for (const version of [held, freed]) {
            await ctx.repoContext.unifiedDataRepo.delete(
              serve.modelType,
              serve.models.web,
              "out",
              version,
            );
          }
        });
        await command(scratch, alice, env, () => Promise.resolve());
        const metaOf = (version: number) =>
          join(
            v3CacheRoot(alice.repoDir, ""),
            "data",
            ...serve.modelType.normalized.split("/"),
            serve.models.web,
            "out",
            String(version),
            "metadata.yaml",
          );
        for (const version of [held, freed]) {
          await Deno.mkdir(dirname(metaOf(version)), { recursive: true });
          await Deno.writeTextFile(metaOf(version), "left\n");
        }
        const stateFile = join(
          swampPath(alice.repoDir),
          "_read_model_v3",
          "_read_model_v3.db",
        );
        const flagged = () => {
          const state = new DatabaseSync(stateFile, { readOnly: true });
          try {
            return state.prepare("SELECT 1 FROM meta WHERE key = ?").get(
              "tombstoned_versions_swept:",
            ) !== undefined;
          } finally {
            state.close();
          }
        };
        const state = new DatabaseSync(stateFile);
        try {
          state.prepare("DELETE FROM meta WHERE key = ?").run(
            "tombstoned_versions_swept:",
          );
        } finally {
          state.close();
        }
        setV3DatastoreFaultsForTesting({
          wrapOutbox: (outbox) =>
            new Proxy(outbox, {
              get(target, property) {
                if (property === "holdsQueuedVersion") {
                  return (
                    _namespace: string,
                    _partition: string,
                    _name: string,
                    version: number,
                  ) => Promise.resolve(version === held);
                }
                const value = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }) as SqliteCommitOutbox,
        });
        try {
          await command(scratch, alice, env, async () => {
            const handle = v3DatastoreFor(
              alice.repoDir,
              await v3LocationOf(await resolveDatastoreForRepo(alice.repoDir)),
            );
            // the first part of the walk: the held version is kept
            await handle.queueTombstonedRetirements!(Date.now() - 1);
            await handle.retireQueuedVersions!();
          });
        } finally {
          setV3DatastoreFaultsForTesting(undefined);
        }
        // that command's teardown finished the walk, removing the free one
        assertEquals(await exists(metaOf(freed)), false);
        assert(await exists(metaOf(held)), "a held version stays");
        assertEquals(flagged(), false, "a walk that kept one is not done");

        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(metaOf(held)), false);
        assertEquals(flagged(), true);
      });
    });
  },
});

/** a checkout whose versions after the first have files a commit removed, its sweep unflagged */
async function withRemovedLeftovers(
  removedCount: number,
  fn: (fixture: {
    readonly scratch: Scratch;
    readonly serve: Serve;
    readonly alice: Client;
    readonly env: Record<string, string | undefined>;
    readonly removed: readonly number[];
    readonly metaOf: (version: number) => string;
    readonly flagged: () => boolean;
  }) => Promise<void>,
): Promise<void> {
  await withScratch(async (scratch) => {
    const serve = await scratch.serve({ grants: TEAM });
    const alice = await scratch.client("a");
    await withProxy(serve, async (proxy) => {
      const env = serveEnv(proxy, "alice-token");
      const versions: number[] = [];
      for (let i = 0; i <= removedCount; i++) {
        versions.push(
          await command(
            scratch,
            alice,
            env,
            (ctx) => saveOut(ctx, serve, `v${i}`),
          ),
        );
      }
      const removed = versions.slice(0, removedCount);
      await command(scratch, alice, env, async (ctx) => {
        for (const version of removed) {
          await ctx.repoContext.unifiedDataRepo.delete(
            serve.modelType,
            serve.models.web,
            "out",
            version,
          );
        }
      });
      await command(scratch, alice, env, () => Promise.resolve());
      const metaOf = (version: number) =>
        join(
          v3CacheRoot(alice.repoDir, ""),
          "data",
          ...serve.modelType.normalized.split("/"),
          serve.models.web,
          "out",
          String(version),
          "metadata.yaml",
        );
      for (const version of removed) {
        await Deno.mkdir(dirname(metaOf(version)), { recursive: true });
        await Deno.writeTextFile(metaOf(version), "left\n");
      }
      const stateFile = join(
        swampPath(alice.repoDir),
        "_read_model_v3",
        "_read_model_v3.db",
      );
      const state = new DatabaseSync(stateFile);
      try {
        state.prepare("DELETE FROM meta WHERE key = ?").run(
          "tombstoned_versions_swept:",
        );
      } finally {
        state.close();
      }
      const flagged = () => {
        const db = new DatabaseSync(stateFile, { readOnly: true });
        try {
          return db.prepare("SELECT 1 FROM meta WHERE key = ?").get(
            "tombstoned_versions_swept:",
          ) !== undefined;
        } finally {
          db.close();
        }
      };
      await fn({ scratch, serve, alice, env, removed, metaOf, flagged });
    });
  });
}

Deno.test({
  name:
    "candidates of a walk whose retire never ran keep the sweep unflagged after the walk finishes elsewhere, and a later walk removes them (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRemovedLeftovers(
      2,
      async ({ scratch, alice, env, removed, metaOf, flagged }) => {
        // a teardown that keeps its marker retires nothing, as a killed one does
        await inOtherProcess(() =>
          command(scratch, alice, env, async () => {
            keepV3WriterMarkers();
            const handle = v3DatastoreFor(
              alice.repoDir,
              await v3LocationOf(await resolveDatastoreForRepo(alice.repoDir)),
            );
            await handle.queueTombstonedRetirements!(Date.now() - 1);
          })
        );
        for (
          const { path, file } of await listWriterMarkerFiles(alice.repoDir)
        ) {
          if (file.kind !== "marker") continue;
          await Deno.writeTextFile(
            path,
            JSON.stringify({
              ...file.marker,
              pid: GONE_PID,
              ...(file.marker.process === undefined ? {} : {
                process: { ...file.marker.process, startTime: "gone:0" },
              }),
            }),
          );
        }
        assert(await exists(metaOf(removed[0])), "its retire never ran");
        // the next command's walk finishes; the flag never stands over a
        // candidate still on disk
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(metaOf(removed[1])), false);
        const held = await exists(metaOf(removed[0]));
        assert(!(held && flagged()), "a candidate never retired holds it");
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(metaOf(removed[0])), false);
        assertEquals(flagged(), true);
      },
    );
  },
});

Deno.test({
  name:
    "a version every walk keeps is given up after three walks, so the sweep is flagged and stops costing commands (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRemovedLeftovers(
      1,
      async ({ scratch, alice, env, removed, metaOf, flagged }) => {
        setV3DatastoreFaultsForTesting({
          wrapOutbox: (outbox) =>
            new Proxy(outbox, {
              get(target, property) {
                if (property === "holdsQueuedVersion") {
                  return () => Promise.resolve(true);
                }
                const value = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }) as SqliteCommitOutbox,
        });
        try {
          for (const expected of [false, false, true]) {
            await command(scratch, alice, env, () => Promise.resolve());
            assertEquals(flagged(), expected);
          }
        } finally {
          setV3DatastoreFaultsForTesting(undefined);
        }
        assert(await exists(metaOf(removed[0])), "a held version stays");
      },
    );
  },
});

Deno.test({
  name:
    "a candidate a lost retire left pending keeps the sweep unflagged when a resumed walk finishes, and the next walk from the top removes it (swamp-club#5370)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRemovedLeftovers(
      2,
      async ({ scratch, serve, alice, env, removed, metaOf, flagged }) => {
        // what a teardown that lost its retire leaves: the walk past the first
        // candidate, which is still due
        const dir = [
          "data",
          ...serve.modelType.normalized.split("/"),
          serve.models.web,
          "out",
          String(removed[0]),
        ];
        const state = new DatabaseSync(
          join(swampPath(alice.repoDir), "_read_model_v3", "_read_model_v3.db"),
        );
        try {
          const set = state.prepare(
            "INSERT INTO rebuild_progress (key, value) VALUES (?, ?)",
          );
          set.run("tombstoned_walk_after:", JSON.stringify(dir));
          set.run(`tombstoned_walk_pending::${dir.join("/")}`, "1");
        } finally {
          state.close();
        }
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(metaOf(removed[1])), false);
        assert(await exists(metaOf(removed[0])), "the resumed walk passed it");
        assertEquals(flagged(), false, "a pending candidate holds the flag");
        await command(scratch, alice, env, () => Promise.resolve());
        assertEquals(await exists(metaOf(removed[0])), false);
        assertEquals(flagged(), true);
      },
    );
  },
});

async function copyTree(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory) await copyTree(source, target);
    else if (entry.isFile) await Deno.copyFile(source, target);
  }
}

Deno.test({
  name:
    "serve offline: a command that starts with serve down does not wait to land what a killed command finished under an explicit lease (swamp-club#6230)",
  // the checkout is swapped while SQLite may still map the old one
  ignore: Deno.build.os === "windows",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: TEAM });
      const alice = await scratch.client("a");
      await withProxy(serve, async (proxy) => {
        const env = serveEnv(proxy, "alice-token");
        await command(
          scratch,
          alice,
          env,
          (ctx) => saveOut(ctx, serve, "first"),
        );
        await takeLease(scratch, serve, alice, env);
        // the checkout as a kill after the save would leave it
        const killed = `${alice.repoDir}-killed`;
        await inOtherProcess(() =>
          assertRejects(() =>
            command(scratch, alice, env, async (ctx) => {
              await saveOut(ctx, serve, "finished");
              await copyTree(alice.repoDir, killed);
              // its writer lease ended, so the next command need not wait it out
              const root = (await v3LocationOf(
                await resolveDatastoreForRepo(alice.repoDir),
              )).path;
              const copied = join(
                killed,
                relative(
                  await Deno.realPath(alice.repoDir),
                  await Deno.realPath(root),
                ),
              );
              const lease = await plantV3WriterLease(copied, { pid: GONE_PID });
              await lease.release();
              throw new Error("killed");
            })
          )
        );
        await Deno.remove(alice.repoDir, { recursive: true });
        await Deno.rename(killed, alice.repoDir);
        for (
          const { path, file } of await listWriterMarkerFiles(alice.repoDir)
        ) {
          if (file.kind !== "marker") continue;
          await Deno.writeTextFile(
            path,
            JSON.stringify({
              ...file.marker,
              pid: GONE_PID,
              ...(file.marker.process === undefined ? {} : {
                process: { ...file.marker.process, startTime: "gone:0" },
              }),
            }),
          );
        }

        const sends: string[] = [];
        const before = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (init?.method === "POST" && url.pathname.endsWith("/commits")) {
            sends.push(url.pathname);
          }
          return before(input, init);
        };
        try {
          await proxy.down();
          await command(scratch, alice, env, () => Promise.resolve())
            .catch(() => {});
          assertEquals(sends.length, 1, "sent once, never waited for");
        } finally {
          globalThis.fetch = before;
          proxy.up();
        }
      });
    });
  },
});
