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
import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { Data } from "../src/domain/data/data.ts";
import type { CommitStore } from "../src/domain/datastore_v3/commit_store.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../src/domain/vaults/control_plane_vault_provider.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { hostLitestreamProcesses } from "../src/infrastructure/datastore_v3/litestream/litestream_processes.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import type { V3CopyRefresh } from "../src/infrastructure/datastore_v3/litestream/v3_copy.ts";
import { setV3ReplicationForTesting } from "../src/infrastructure/datastore_v3/litestream/v3_replication.ts";
import { ReadModelState } from "../src/infrastructure/datastore_v3/read_model_state.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { READ_MODEL_STATE_FILE } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { setV3DatastoreFaultsForTesting } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  ensureV3CopyCurrent,
  refreshV3FollowerCopy,
  setV3CopyRefreshForTesting,
  v3DatastoreFor,
  v3ReadModelStanding,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  createServerTokenCreateDeps,
  serverTokenCreate,
} from "../src/libswamp/access/token_create.ts";
import {
  createServerTokenRevokeDeps,
  serverTokenRevoke,
} from "../src/libswamp/access/token_revoke.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { FollowerHold } from "../src/serve/follower_hold.ts";
import type { FollowerGate } from "../src/serve/follower_requests.ts";
import { authenticateHttpCaller } from "../src/serve/http_caller_auth.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import {
  readinessRefusal,
  replayAwareGate,
  ServeAdmission,
} from "../src/serve/serve_admission.ts";
import { authenticateServerToken } from "../src/serve/token_auth.ts";
import {
  runThenTearDown,
  stopSidecarsAtTeardown,
} from "./datastore_v3_litestream_helpers.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

function steerableCommits() {
  let pauseWhen: (() => boolean) | undefined;
  let failNext = false;
  let reached: (() => void) | undefined;
  let release: (() => void) | undefined;
  const pages: (() => void)[] = [];
  return {
    wrap: (commits: CommitStore): CommitStore =>
      new Proxy(commits, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property !== "changesSince" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (...args: unknown[]) => {
            for (const page of pages) page();
            if (failNext) {
              failNext = false;
              throw new Error("a page could not be read");
            }
            if (pauseWhen?.()) {
              pauseWhen = undefined;
              reached?.();
              await new Promise<void>((resolve) => release = resolve);
            }
            return await value.apply(target, args);
          };
        },
      }),
    /** resolves once a page read finds `when` true; that read waits */
    pause(when: () => boolean = () => true): Promise<void> {
      pauseWhen = when;
      return new Promise<void>((resolve) => reached = resolve);
    },
    release: () => release?.(),
    /** for teardown: a pause armed but never reached must not hold a later read */
    stop: () => {
      pauseWhen = undefined;
      failNext = false;
      release?.();
    },
    failOnce: () => failNext = true,
    onPage: (observe: () => void) => pages.push(observe),
  };
}

interface Follower {
  readonly repos: RowRepos;
  readonly config: { type: "filesystem"; path: string };
  readonly commits: ReturnType<typeof steerableCommits>;
  readonly kept: string;
  readonly revoked: string;
  /** minted after the compacted base, when the fixture compacts */
  readonly late: string | undefined;
  readonly hold: FollowerHold;
  readonly admission: ServeAdmission;
  /** copy work the body starts; teardown waits for it before the repo goes */
  track<T>(work: Promise<T>): Promise<T>;
  /** what the next copy refresh restores, or the error it fails with */
  restore(refresh: V3CopyRefresh | Error): void;
  /** authenticateServerToken over this repo: "ok" or the refusal reason */
  check(token: string): Promise<string>;
  /** serve's HTTP caller check with this node's admission */
  caller(token: string): Promise<number | "ok">;
  probe(): Promise<string>;
}

/**
 * a repo that wrote a kept and a revoked token and a record changed after
 * `fillers` commits, then follows another serve that holds the lease
 */
async function withFollower(
  fillers: number,
  fn: (follower: Follower) => Promise<void>,
  options: { compact?: boolean } = {},
): Promise<void> {
  resetRateLimitState();
  // Litestream's control socket path must stay short, so not under TMPDIR
  const scratch = await Deno.realPath(
    await Deno.makeTempDir({
      ...(Deno.build.os === "windows" ? {} : { dir: "/tmp" }),
      prefix: "swamp-5216-",
    }),
  );
  const commits = steerableCommits();
  setV3DatastoreFaultsForTesting({ wrapReadModelCommits: commits.wrap });
  const sidecars = new Set<number>();
  setV3ReplicationForTesting({
    privateRoot: join(scratch, "priv"),
    processes: {
      ...hostLitestreamProcesses,
      launch: (launch) => {
        const pid = hostLitestreamProcesses.launch(launch);
        sidecars.add(pid);
        return pid;
      },
    },
  });
  // a sidecar outlives the close and writes into the repo dir the fixture is
  // about to remove
  const withRepos = (body: Parameters<typeof withV3RowRepos>[1]) =>
    withV3RowRepos(
      {},
      (repos, datastorePath) =>
        runThenTearDown(() => body(repos, datastorePath), async () => {
          await closeV3Datastores();
          await stopSidecarsAtTeardown(sidecars);
        }),
    );
  try {
    await withMockedEnv({
      [V3_REPLICA_ENV]: JSON.stringify({
        type: "file",
        path: join(scratch, "replica"),
      }),
    }, async () => {
      await withRepos(async (repos, datastorePath) => {
        const ctx = repos.a.repoContext;
        const provider = new ControlPlaneVaultProvider(
          new FileSystemControlPlaneStore(swampPath(repos.repoA)),
        );
        await provider.initialize();
        VaultService.registerGlobalProvider(
          TOKEN_SECRETS_VAULT_NAME,
          "control_plane",
          provider,
        );
        const libCtx = createLibSwampContext();
        const inRoot = <T>(work: () => Promise<T>) =>
          runInRootUnitOfWork(ctx, { flush: undefined }, work);
        const mint = async (name: string) => {
          const events = await inRoot(async () =>
            await collect(
              serverTokenCreate(
                libCtx,
                await createServerTokenCreateDeps(libCtx, repos.repoA, ctx),
                {
                  name,
                  principalId: `user:${name}`,
                  principalEmail: `${name}@example.com`,
                  durationMs: 60 * 60 * 1000,
                  vaultName: TOKEN_SECRETS_VAULT_NAME,
                },
              ),
            )
          );
          const done = events.find((event) => event.kind === "completed");
          assertExists(done, JSON.stringify(events));
          if (done.kind !== "completed") throw new Error("not minted");
          const secret = await VaultService.fromRepository(repos.repoA)
            .then((vault) =>
              vault.get(
                done.data.vaultRef.vaultName,
                done.data.vaultRef.secretKey,
                "test:follower-replay",
              )
            );
          return `${name}.${secret}`;
        };
        const modelId = crypto.randomUUID();
        const save = (name: string, text: string) =>
          inRoot(() =>
            ctx.unifiedDataRepo.save(
              repos.modelType,
              modelId,
              Data.create({
                name,
                contentType: "text/plain",
                lifetime: "infinite",
                garbageCollection: 10,
                tags: { type: "resource", modelName: "probe-model" },
                ownerDefinition: {
                  ownerType: "model-method",
                  ownerRef: `${repos.modelType.normalized}:${modelId}`,
                },
              }),
              new TextEncoder().encode(text),
            )
          );
        const kept = await mint(`keep-${crypto.randomUUID().slice(0, 8)}`);
        const revokedName = `revoked-${crypto.randomUUID().slice(0, 8)}`;
        const revoked = await mint(revokedName);
        await save("probe", "before");
        for (let filler = 0; filler < fillers; filler++) {
          await save(`filler-${filler}`, String(filler));
        }
        await save("probe", "after");
        const revokedEvents = await inRoot(async () =>
          await collect(
            serverTokenRevoke(
              libCtx,
              await createServerTokenRevokeDeps(libCtx, repos.repoA, ctx),
              { name: revokedName },
            ),
          )
        );
        assertEquals(
          revokedEvents.some((event) => event.kind === "error"),
          false,
          JSON.stringify(revokedEvents),
        );

        let late: string | undefined;
        if (options.compact === true) {
          const run = await v3DatastoreFor(repos.repoA, {
            type: "filesystem",
            path: datastorePath,
          }).compactHistoryNow(new AbortController().signal);
          assert(run.due, "the history is long enough to compact");
          late = await mint(`late-${crypto.randomUUID().slice(0, 8)}`);
        }

        // this repo wrote as the writer; it now follows another serve, which
        // leads, so its restore cannot take the lease. A closing compaction
        // folds what its time budget allows, which would move the replay's pause
        await closeV3Datastores({ skipCompaction: true });
        const leader = await plantV3WriterLease(datastorePath, {
          pid: Deno.ppid,
        });
        let next: V3CopyRefresh | Error = {};
        using _refresh = setV3CopyRefreshForTesting(() =>
          next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
        );
        const config = { type: "filesystem" as const, path: datastorePath };
        // as serve's boot does: a current copy with its handle open
        await ensureV3CopyCurrent(repos.repoA, config, "read");
        v3DatastoreFor(repos.repoA, config);
        const hold = new FollowerHold({
          role: () => "follower",
          followsAtBoot: true,
          settlingCause: () => v3ReadModelStanding(repos.repoA, config).cause,
          policySuspect: () => false,
        });
        const admission = new ServeAdmission({
          rebuilding: () => hold.holding(),
        });
        admission.open();
        const tracked: Promise<unknown>[] = [];
        const check = async (token: string) => {
          const result = await authenticateServerToken(
            token,
            repos.repoA,
            ctx,
            null,
          );
          return result.ok ? "ok" : result.reason;
        };
        try {
          await fn({
            repos,
            config,
            commits,
            kept,
            revoked,
            late,
            hold,
            admission,
            restore: (refresh) => next = refresh,
            track: (work) => {
              tracked.push(work);
              return work;
            },
            check,
            caller: async (token) => {
              const response = await authenticateHttpCaller(
                new Request("https://serve.test/api/v1/request", {
                  method: "POST",
                  headers: { authorization: `Bearer ${token}` },
                }),
                `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
                {
                  authMode: "token",
                  authenticate: (presented) =>
                    authenticateServerToken(
                      presented,
                      repos.repoA,
                      ctx,
                      null,
                    ),
                  authorizes: () => admission.authorizes(),
                  notReadyCause: () => admission.notReadyCause(),
                },
              );
              if (!(response instanceof Response)) return "ok";
              await response.body?.cancel();
              return response.status;
            },
            probe: async () => {
              const data = await ctx.unifiedDataRepo.findByName(
                repos.modelType,
                modelId,
                "probe",
              );
              if (data === null) return "missing";
              const content = await ctx.unifiedDataRepo.getContent(
                repos.modelType,
                modelId,
                "probe",
                data.version,
              );
              return content === null
                ? "no content"
                : new TextDecoder().decode(content);
            },
          });
        } finally {
          commits.stop();
          // a replay left running by a failed assertion writes into the repo
          // dir the fixture is about to remove
          await Promise.allSettled(tracked);
          await leader.release();
        }
      });
    });
  } finally {
    setV3DatastoreFaultsForTesting(undefined);
    setV3ReplicationForTesting(undefined);
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
}

const MOVED: V3CopyRefresh = {
  restored: { exactTxid: true, truncated: 0, readModelMoved: true },
};

const fresh: FollowerGate = {
  role: "follower",
  leader: () => undefined,
  isStale: () => false,
};

function test(name: string, fn: () => Promise<void>): void {
  Deno.test({
    name: `follower replay hold: ${name}`,
    // v3 replication is off on Windows (LITESTREAM_WINDOWS_ENABLED)
    ignore: Deno.build.os === "windows",
    sanitizeResources: false,
    sanitizeOps: false,
    fn,
  });
}

test("between two replay pages a follower answers not_ready, never its rolled-back state, and answers again once the replay ends", async () => {
  // past the 5,000 commits a full replay nets in one go, so it applies page
  // by page
  await withFollower(5_200, async (f) => {
    assertEquals(await f.caller(f.kept), "ok");
    assertEquals(await f.caller(f.revoked), 401);
    assertEquals(await f.probe(), "after");

    f.restore(MOVED);
    const handle = v3DatastoreFor(f.repos.repoA, f.config);
    assertEquals(
      await handle.commitStore.compactionPoint(),
      0,
      "the replay pages from the first commit, not from a compacted base",
    );
    const paused = f.commits.pause(() => handle.readModel.cursor() > 0);
    const refreshing = f.track(
      refreshV3FollowerCopy(f.repos.repoA, f.config),
    );
    const ended = await Promise.race([
      paused.then(() => "paused" as const),
      refreshing.then(() => "ended" as const),
    ]);
    assertEquals(ended, "paused", "the replay reaches a second page");

    // what the node would answer: the state as of the replay's cursor
    assertEquals(await f.check(f.revoked), "ok");
    assertEquals(await f.probe(), "before");
    assertEquals(await f.caller(f.revoked), 503);
    assertEquals(await f.caller(f.kept), 503);
    assertEquals(readinessRefusal(f.admission), "read_model_replaying");
    assertEquals(replayAwareGate(fresh, f.admission).isStale(), true);
    assertEquals(f.admission.notReadyCause(), "rebuilding");

    f.commits.release();
    await refreshing;
    assertEquals(f.hold.holding(), false);
    assertEquals(readinessRefusal(f.admission), undefined);
    assertEquals(replayAwareGate(fresh, f.admission).isStale(), false);
    assertEquals(await f.caller(f.kept), "ok");
    assertEquals(await f.caller(f.revoked), 401);
    assertEquals(await f.probe(), "after");
  });
});

test("a replay that throws part way leaves the follower held until a later catch-up finishes it", async () => {
  await withFollower(40, async (f) => {
    f.restore(MOVED);
    f.commits.failOnce();
    await assertRejects(() => refreshV3FollowerCopy(f.repos.repoA, f.config));
    assertEquals(f.hold.holding(), true);
    assertEquals(await f.caller(f.revoked), 503);

    f.restore({});
    await refreshV3FollowerCopy(f.repos.repoA, f.config);
    await waitFor(() => !f.hold.holding(), "the replay completes");
    assertEquals(await f.caller(f.kept), "ok");
    assertEquals(await f.caller(f.revoked), 401);
  });
});

test("a replay entered through the lease take's follow path is held too", async () => {
  await withFollower(40, async (f) => {
    // a refresh that failed leaves the copy not current, which the next
    // lease take's follow path restores
    f.restore(new Error("the lineage could not be read"));
    await assertRejects(() => refreshV3FollowerCopy(f.repos.repoA, f.config));
    f.restore(MOVED);
    const paused = f.commits.pause();
    const following = f.track(
      ensureV3CopyCurrent(f.repos.repoA, f.config, "read", {
        following: true,
      }),
    );
    const ended = await Promise.race([
      paused.then(() => "paused" as const),
      following.then(() => "ended" as const),
    ]);
    assertEquals(ended, "paused", "the follow path replays");
    assertEquals(f.hold.holding(), true);
    assertEquals(await f.caller(f.kept), 503);
    f.commits.release();
    await following;
    await waitFor(() => !f.hold.holding(), "the replay completes");
    assertEquals(await f.caller(f.kept), "ok");
  });
});

test("a refresh that moved no read model never holds the follower", async () => {
  await withFollower(40, async (f) => {
    assertEquals(await f.caller(f.kept), "ok");
    const before = v3ReadModelStanding(f.repos.repoA, f.config);
    let heldDuring = false;
    f.commits.onPage(() => {
      if (f.hold.holding()) heldDuring = true;
    });
    f.restore({});
    await refreshV3FollowerCopy(f.repos.repoA, f.config);
    const after = v3ReadModelStanding(f.repos.repoA, f.config);
    assertEquals(heldDuring, false);
    assertEquals(after.settling, false);
    assertEquals(after.resets, before.resets);
    assertEquals(f.hold.holding(), false);
  });
});

test("a complete read model with a rebuild flag left behind is not held, and a closed one reads as settling without throwing", async () => {
  await withFollower(0, async (f) => {
    assertEquals(await f.caller(f.kept), "ok");
    const state = ReadModelState.open(
      join(readModelStateDir(f.repos.repoA), READ_MODEL_STATE_FILE),
    );
    try {
      state.markRebuildStarted(false, 0);
    } finally {
      state.close();
    }
    assertEquals(v3ReadModelStanding(f.repos.repoA, f.config).cause, undefined);
    assertEquals(f.hold.holding(), false);

    const handle = v3DatastoreFor(f.repos.repoA, f.config);
    await closeV3Datastores();
    assertEquals(handle.readModel.settlingCause(), "closed");
    assert(
      v3ReadModelStanding(f.repos.repoA, f.config).settling,
      "a checkout with no open handle and no current copy is settling",
    );
  });
});

test("a replay that loads a compacted base holds the follower until it has applied the tail past the base", async () => {
  // past the 2,500 commits compaction keeps and the 500 it folds at least
  await withFollower(3_100, async (f) => {
    const late = f.late!;
    assertEquals(await f.caller(late), "ok");
    assertEquals(await f.caller(f.kept), "ok");

    f.restore(MOVED);
    const handle = v3DatastoreFor(f.repos.repoA, f.config);
    const point = await handle.commitStore.compactionPoint();
    assert(point > 0, "the log is compacted");
    // the base is loaded: the tail past it is read next
    const paused = f.commits.pause(() => handle.readModel.cursor() >= point);
    const refreshing = f.track(
      refreshV3FollowerCopy(f.repos.repoA, f.config),
    );
    const ended = await Promise.race([
      paused.then(() => "paused" as const),
      refreshing.then(() => "ended" as const),
    ]);
    assertEquals(ended, "paused", "the replay loads the base, then the tail");

    assertEquals(await f.caller(late), 503);
    assertEquals(await f.caller(f.kept), 503);
    assertEquals(readinessRefusal(f.admission), "read_model_replaying");

    f.commits.release();
    await refreshing;
    await waitFor(() => !f.hold.holding(), "the replay completes");
    assertEquals(await f.caller(late), "ok");
    assertEquals(await f.caller(f.kept), "ok");
    assertEquals(await f.caller(f.revoked), 401);
  }, { compact: true });
});
