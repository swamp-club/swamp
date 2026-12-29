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
import { assert, assertEquals } from "@std/assert";
import { walk } from "@std/fs";
import { basename, join } from "@std/path";
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import {
  type AnchorVerdict,
  SERVE_COMMIT_RESPONSE_BASE_MS,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import {
  COMMIT_OUTBOX_FILE,
  COMMITS_DB_FILE,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";
import {
  type Client,
  dataOf,
  json,
  refuseServeWhile,
  type Scratch,
  serveEnv,
  startProxy,
  withScratch,
  writeCommand,
} from "./serve_upstream_fixtures.ts";
import type { StoredCommit } from "./serve_v3_team_fenced_leader_node_worker.ts";
import { acquireExplicitLease } from "../src/infrastructure/datastore_v3/explicit_model_leases.ts";
import { serveUpstreamAt } from "../src/infrastructure/datastore_v3/serve_upstream_registry.ts";
import { resetServeLeasesForTesting } from "../src/infrastructure/datastore_v3/serve_lease_registry.ts";
import { resetLeaseRenewalsForTesting } from "../src/infrastructure/datastore_v3/serve_upstream_binding.ts";
import { resetServeOfflineForTesting } from "../src/infrastructure/datastore_v3/serve_offline.ts";
import {
  resolveDatastoreForRepo,
  v3LocationOf,
} from "../src/cli/repo_context.ts";
import { endCommand, withClientEnv } from "./serve_upstream_fixtures.ts";
import {
  anchorAt,
  clientError,
  oldLeaderSeesLoss,
  partitionRead,
  refusalOf,
  REQUEST_TIMEOUT_MS,
  sidecar,
  storedAt,
  takeOverDuringStall,
  type Team,
  withTeam,
} from "./serve_v3_team_fenced_leader_helpers.ts";

await initializeLogging({});

const MEMBER_DATA_ID = "6a1f3c2e-8b4d-4e7f-9a0b-1c2d3e4f5a6b";

type Outcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

async function outcomeOf(work: Promise<unknown>): Promise<Outcome> {
  try {
    await work;
    return { ok: true };
  } catch (error) {
    return { ok: false, error: refusalOf(error) };
  }
}

interface MemberFiles {
  readonly commitsDb: string;
  readonly outbox: string;
}

/** the member's serve-mode copy, under its checkout's local copies */
async function memberFiles(client: Client): Promise<MemberFiles> {
  const found: string[] = [];
  for await (const entry of walk(client.repoDir, { includeDirs: false })) {
    if (basename(entry.path) === COMMITS_DB_FILE) found.push(entry.path);
  }
  assertEquals(found.length, 1, JSON.stringify(found));
  return {
    commitsDb: found[0],
    outbox: join(found[0], "..", COMMIT_OUTBOX_FILE),
  };
}

async function outboxTxns(files: MemberFiles): Promise<string[]> {
  const outbox = new SqliteCommitOutbox(files.outbox);
  try {
    const listing = await outbox.entries();
    return [
      ...listing.entries.map((entry) => entry.commit.txnId),
      ...listing.unreadable.map(({ key }) => key.txnId),
    ];
  } finally {
    await outbox.close();
  }
}

interface CopyRow {
  readonly seq: number;
  readonly txnId: string;
  readonly fence?: number;
}

async function copyRows(files: MemberFiles, team: Team): Promise<CopyRow[]> {
  const store = SqliteCommitStore.open(files.commitsDb, { follower: true });
  try {
    const changes = await store.readPartition(
      "",
      partitionOf({ kind: "model", type: team.modelType, id: team.modelId }),
      1,
      100,
    );
    return changes.map(({ commit }) => ({
      seq: commit.seq,
      txnId: commit.txnId,
      ...(commit.fence !== undefined ? { fence: commit.fence } : {}),
    }));
  } finally {
    await store.close();
  }
}

/** a commit POST the proxy forwarded, with the node that answered */
interface ProxiedCommit {
  readonly to: "a" | "b";
  readonly status: number;
  readonly code?: string;
  readonly seq?: number;
  readonly txnId?: string;
  /** the error the member's client maps a refusal to */
  readonly error?: string;
}

interface MemberObserved {
  readonly aFence: number;
  readonly first: Outcome;
  readonly mayLandTxn: string;
  readonly mayLand: Outcome;
  readonly copyAfterMayLand: CopyRow[];
  readonly outboxAfterMayLand: string[];
  readonly settle: Outcome;
  readonly further: Outcome;
  readonly outboxAfterFurther: string[];
  readonly bRows: { seq: number; txnId: string }[] | string;
  readonly bAt2?: StoredCommit;
  readonly copyRows: CopyRow[];
  readonly anchorAtB: AnchorVerdict | string;
  readonly commits: ProxiedCommit[];
  readonly warnings: string[];
}

/**
 * a takeover waits out nearly as long as a member waits for a commit's reply,
 * so on a slow host the member would stop waiting before the old leader answers
 */
function patientCommitReplies(): Disposable {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    // the deadline grows by the commit's upload time, milliseconds here
    const forReply = ms !== undefined && ms >= SERVE_COMMIT_RESPONSE_BASE_MS &&
      ms < SERVE_COMMIT_RESPONSE_BASE_MS + 1_000;
    return original(fn, forReply ? REQUEST_TIMEOUT_MS : ms, ...args);
  }) as typeof globalThis.setTimeout;
  return { [Symbol.dispose]: () => globalThis.setTimeout = original };
}

/**
 * a member checkout writes through a proxy that follows the leader, as a load
 * balancer would; its second save is held at confirm_replicated on a, b takes
 * over, and a's fenced reply reaches the member's real commit sink
 */
async function memberMayLand(): Promise<MemberObserved> {
  let observed: MemberObserved | undefined;
  await withTeam(async (team) => {
    // the member's repositories resolve the type in this thread
    modelRegistry.register({
      type: team.modelType,
      version: "2026.01.01.1",
      methods: {
        noop: {
          description: "does nothing",
          kind: "read",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
    });
    let upstream = team.aOrigin;
    const commits: ProxiedCommit[] = [];
    const proxy = startProxy(() => upstream, async (request, forward) => {
      const to = upstream === team.aOrigin ? "a" : "b";
      const response = await forward();
      if (
        request.method === "POST" &&
        new URL(request.url).pathname.endsWith("/commits")
      ) {
        const body = await response.clone().json() as Record<
          string,
          unknown
        >;
        const commit = body.commit as { txnId?: string } | undefined;
        commits.push({
          to,
          status: response.status,
          ...(typeof body.code === "string" ? { code: body.code } : {}),
          ...(typeof body.seq === "number" ? { seq: body.seq } : {}),
          ...(commit?.txnId !== undefined ? { txnId: commit.txnId } : {}),
          ...(response.status !== 200
            ? {
              error: clientError(
                { status: response.status, json: body },
                proxy.origin,
              ),
            }
            : {}),
        });
      }
      return response;
    });
    try {
      await withScratch(async (scratch: Scratch) => {
        const member = await scratch.client("member");
        const env = {
          ...serveEnv(proxy, "alice-token"),
          SWAMP_SERVE_TIMEOUT_MS: String(REQUEST_TIMEOUT_MS),
        };
        const save = (version: number) =>
          writeCommand(
            scratch,
            member,
            env,
            (repos) =>
              repos.unifiedDataRepo.save(
                team.modelType,
                team.modelId,
                dataOf("vpc", MEMBER_DATA_ID),
                json({ version }),
              ),
          );
        let partial: Omit<MemberObserved, "warnings"> | undefined;
        const logs = await captureLogs(async () => {
          using _patient = patientCommitReplies();
          const first = await outcomeOf(save(1));
          const aFence = (await team.a.state()).fence!;
          await team.a.send({ kind: "hold", stage: "confirm_replicated" });
          const held = outcomeOf(save(2));
          await waitFor(
            async () =>
              await team.a.send({
                kind: "held",
                stage: "confirm_replicated",
              }) === true,
            "the member's commit to reach confirm_replicated",
          );
          const mayLandTxn = (await storedAt(team.a, team, 2))!.txnId;
          await takeOverDuringStall(team);
          upstream = team.bOrigin;
          await oldLeaderSeesLoss(team);
          await team.a.send({ kind: "release", stage: "confirm_replicated" });
          const mayLand = await held;
          const files = await memberFiles(member);
          const copyAfterMayLand = await copyRows(files, team);
          const outboxAfterMayLand = await outboxTxns(files);
          const settle = await outcomeOf(
            writeCommand(scratch, member, env, () => Promise.resolve()),
          );
          const further = await outcomeOf(save(3));
          const rows = await copyRows(files, team);
          const at2 = rows.find((row) => row.seq === 2);
          const bAt2 = await storedAt(team.b, team, 2);
          partial = {
            aFence,
            first,
            mayLandTxn,
            mayLand,
            copyAfterMayLand,
            outboxAfterMayLand,
            settle,
            further,
            outboxAfterFurther: await outboxTxns(files),
            bRows: await partitionRead(team.bOrigin, team),
            ...(bAt2 !== undefined ? { bAt2 } : {}),
            copyRows: rows,
            anchorAtB: at2 === undefined
              ? "the copy holds no seq 2"
              : await anchorAt(team.bOrigin, team, {
                seq: at2.seq,
                txnId: at2.txnId,
                namespace: "",
              }),
            commits: [...commits],
          };
        });
        observed = {
          ...partial!,
          warnings: logs.filter((log) =>
            log.level === "warning" || log.level === "error"
          ).map((log) => `${log.category}: ${log.text}`),
        };
      });
    } finally {
      await proxy.close();
      modelRegistry.invalidateType(team.modelType);
    }
  });
  return observed!;
}

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member checkout's save that the old leader answers as may-land lands exactly once at the new leader through the real commit sink, and the member's copy matches the new leader (swamp-club#4581, step 4)",
  fn: async () => {
    const observed = await memberMayLand();
    const report = JSON.stringify(observed, null, 2);
    assertEquals(observed.first, { ok: true }, report);
    // the fenced old leader answered the held commit with a seq, which the
    // member's client maps to may-land
    assertEquals(
      observed.commits.filter((commit) => commit.to === "a").at(-1),
      {
        to: "a",
        status: 503,
        code: "datastore_v3_writer_fenced",
        seq: 2,
        error: "ServeCommitMayLandError:datastore_v3_commit_may_land",
      },
      report,
    );
    // the save's own command lands it at the new leader under the same txnId
    assertEquals(observed.mayLand, { ok: true }, report);
    assertEquals(
      observed.commits.filter((commit) => commit.txnId === observed.mayLandTxn),
      [{ to: "b", status: 200, seq: 2, txnId: observed.mayLandTxn }],
      report,
    );
    // never the old leader's stamping, which the 503 reply carried no copy of
    assert(observed.bAt2 !== undefined, report);
    assertEquals(observed.bAt2.txnId, observed.mayLandTxn, report);
    assert(observed.bAt2.fence! > observed.aFence, report);
    assertEquals(
      observed.copyAfterMayLand.find((row) => row.seq === 2),
      { seq: 2, txnId: observed.mayLandTxn, fence: observed.bAt2.fence },
      report,
    );
    assertEquals(observed.outboxAfterMayLand, [], report);
    // further commands land nothing again
    assertEquals(observed.settle, { ok: true }, report);
    assertEquals(observed.further, { ok: true }, report);
    assertEquals(observed.outboxAfterFurther, [], report);
    assert(typeof observed.bRows !== "string", report);
    assertEquals(
      observed.bRows.filter((row) => row.txnId === observed.mayLandTxn),
      [{ seq: 2, txnId: observed.mayLandTxn }],
      report,
    );
    assertEquals(observed.bRows.map((row) => row.seq), [1, 2, 3], report);
    // the copy is b's partition, seq for seq
    assertEquals(
      observed.copyRows.map(({ seq, txnId }) => ({ seq, txnId })),
      observed.bRows,
      report,
    );
    assertEquals(observed.anchorAtB, { verdict: "held" }, report);
    assertEquals(
      observed.warnings.filter((warning) =>
        /serve_upstream_diverged|no longer holds the commits/.test(warning)
      ),
      [],
      report,
    );
  },
});

function jsonOf(bytes: ArrayBuffer): Record<string, unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

function startCuttableProxy(target: () => string, aOrigin: string): {
  readonly origin: string;
  readonly commits: ProxiedCommit[];
  /** commits sent on whose reply the proxy still waits */
  inFlight(): number;
  down(): Promise<void>;
  up(): void;
  close(): Promise<void>;
} {
  let isDown = false;
  const reachedWhileDown: string[] = [];
  const commits: ProxiedCommit[] = [];
  let inFlight = 0;
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const url = new URL(request.url);
      if (isDown) {
        reachedWhileDown.push(`${request.method} ${url.pathname}`);
        return new Response("down", { status: 502 });
      }
      const origin = target();
      const to = origin === aOrigin ? "a" : "b";
      const isCommit = request.method === "POST" &&
        url.pathname.endsWith("/commits");
      if (isCommit) inFlight++;
      try {
        const body = request.body === null
          ? undefined
          : new Uint8Array(await request.arrayBuffer());
        const headers = new Headers(request.headers);
        headers.delete("host");
        const response = await fetch(
          `${origin}${url.pathname}${url.search}`,
          {
            method: request.method,
            headers,
            ...(body !== undefined
              ? { body: body as Uint8Array<ArrayBuffer> }
              : {}),
          },
        );
        const bytes = await response.arrayBuffer();
        if (isCommit) {
          const reply = jsonOf(bytes);
          const commit = reply.commit as { txnId?: string } | undefined;
          const txnId = commit?.txnId;
          commits.push({
            to,
            status: response.status,
            ...(typeof reply.code === "string" ? { code: reply.code } : {}),
            ...(txnId !== undefined ? { txnId } : {}),
          });
        }
        return new Response(bytes, {
          status: response.status,
          headers: response.headers,
        });
      } finally {
        if (isCommit) inFlight--;
      }
    },
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const refusal = refuseServeWhile(origin);
  return {
    origin,
    commits,
    inFlight: () => inFlight,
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
}

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): an offline write the member flushes to a leader stalled past a takeover is never settled by that old leader, and the next command lands it exactly once at the new leader (swamp-club#5313)",
  fn: async () => {
    await withTeam(async (team) => {
      modelRegistry.register({
        type: team.modelType,
        version: "2026.01.01.1",
        methods: {
          noop: {
            description: "does nothing",
            kind: "read",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
      });
      let upstream = team.aOrigin;
      const proxy = startCuttableProxy(() => upstream, team.aOrigin);
      try {
        await withScratch(async (scratch: Scratch) => {
          const client = await scratch.client("member");
          const env = serveEnv(proxy, "alice-token");
          const fresh = () => {
            resetServeLeasesForTesting();
            resetLeaseRenewalsForTesting();
            resetServeOfflineForTesting();
          };
          const save = (version: number) => {
            fresh();
            return writeCommand(
              scratch,
              client,
              env,
              (repos) =>
                repos.unifiedDataRepo.save(
                  team.modelType,
                  team.modelId,
                  dataOf("vpc", MEMBER_DATA_ID),
                  json({ version }),
                ),
            );
          };
          const noop = () => {
            fresh();
            return outcomeOf(
              writeCommand(scratch, client, env, () => Promise.resolve()),
            );
          };
          await save(1);
          await withClientEnv(scratch, env, ["model", "lease"], async () => {
            try {
              const root = (await v3LocationOf(
                await resolveDatastoreForRepo(client.repoDir),
              ))
                .path;
              const serveClient = serveUpstreamAt(root)!.client();
              try {
                await acquireExplicitLease(
                  root,
                  serveClient,
                  `data/${team.modelType.normalized}/${team.modelId.toLowerCase()}/.lock`,
                  3_600_000,
                  5_000,
                  new AbortController().signal,
                );
              } finally {
                serveClient.close();
              }
            } finally {
              await endCommand();
            }
          });
          await proxy.down();
          await save(2);
          const files = await memberFiles(client);
          const queued = await outboxTxns(files);
          assertEquals(queued.length, 1);
          const [offlineTxn] = queued;

          proxy.up();
          const aFence = (await team.a.state()).fence!;
          await team.a.send({ kind: "hold", stage: "confirm_replicated" });
          const flushed = noop();
          await waitFor(
            async () =>
              await team.a.send({
                kind: "held",
                stage: "confirm_replicated",
              }) === true,
            "the flushed commit to reach confirm_replicated",
          );
          await takeOverDuringStall(team);
          upstream = team.bOrigin;
          await oldLeaderSeesLoss(team);
          await team.a.send({ kind: "release", stage: "confirm_replicated" });
          const first = await flushed;
          const report = () => JSON.stringify(proxy.commits, null, 2);
          assertEquals(first, { ok: true }, report());
          // a member that stopped waiting past its deadline is still answered
          await waitFor(
            () => proxy.inFlight() === 0,
            "the old leader to answer the flushed commit",
            { timeoutMs: 30_000 },
          );
          assertEquals(
            proxy.commits.filter((commit) => commit.to === "a").at(-1)
              ?.code,
            "datastore_v3_writer_fenced",
            report(),
          );
          // a's only 2xx was the online save before the cut
          assertEquals(
            proxy.commits.filter((commit) =>
              commit.to === "a" && commit.status === 200
            ).length,
            1,
            report(),
          );

          assertEquals(await noop(), { ok: true }, report());
          assertEquals(await outboxTxns(files), [], report());
          const bRows = await partitionRead(team.bOrigin, team);
          assert(typeof bRows !== "string", report());
          assertEquals(
            bRows.filter((row) => row.txnId === offlineTxn).length,
            1,
            report(),
          );
          const landedAt = bRows.find((row) => row.txnId === offlineTxn)!;
          const stored = await storedAt(team.b, team, landedAt.seq);
          assert(stored!.fence! > aFence, report());
        });
      } finally {
        try {
          await proxy.close();
        } finally {
          modelRegistry.invalidateType(team.modelType);
        }
      }
    });
  },
});
