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

/**
 * an in-process client against a port-0 server over a real v3 repository as
 * serve wires it, with helpers that write what a real client's repositories
 * write
 */

import { assert, assertEquals } from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { dataVersionOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import type { CommitStore } from "../src/domain/datastore_v3/commit_store.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  answerDatastoreRequestAs,
  handleDatastoreRequest,
  type VouchBudget,
} from "../src/serve/datastore_api.ts";
import type { HttpCaller } from "../src/serve/http_caller_auth.ts";
import type { DatastoreReadRecorder } from "../src/serve/read_transcript.ts";
import { matchDatastoreRoute } from "../src/serve/datastore_routes.ts";
import type { JoinSnapshotSource } from "../src/serve/join_snapshot_source.ts";
import { handleMessage } from "../src/serve/connection.ts";
import {
  asTryLock,
  DatastoreLockLeases,
  type LockTarget,
  type TryLock,
} from "../src/serve/datastore_locks.ts";
import {
  createModelLock,
  createWorkflowRunLock,
} from "../src/cli/repo_context.ts";
import {
  type RateCheck,
  resetRateLimitState,
} from "../src/serve/rate_limiter.ts";
import { encodeCommitBody } from "../src/infrastructure/datastore_v3/chunk_ingest.ts";
import { UploadLedger } from "../src/infrastructure/datastore_v3/upload_ledger.ts";
import type {
  V3Datastore,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  holdV3Writer,
  v3DatastoreConfigOf,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { ControlPlaneQuarantineStore } from "../src/infrastructure/datastore_v3/control_plane_quarantine_store.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { createServeCtx, grant } from "./serve_request_harness.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { currentProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";

export const TOKENS: Record<string, string> = {
  "alice-token": "user:caller",
  // a rotated token of the same principal
  "alice-rotated-token": "user:caller",
  "bob-token": "user:bob",
  // neither an admin nor any test change's author
  "carol-token": "user:carol",
};

export interface Server {
  readonly url: string;
  readonly v3: V3Datastore;
  readonly ctx: ConnectionContext;
  readonly modelType: ModelType;
  readonly model: Definition;
  readonly locks: DatastoreLockLeases;
  readonly quarantine: ControlPlaneQuarantineStore;
  readonly handle: (req: Request) => Promise<Response>;
  policyLoads: number;
  close(): Promise<void>;
}

export async function withServer(
  grants: Grant[],
  fn: (server: Server) => Promise<void>,
  ledger = new UploadLedger(),
  options: {
    managedConfig?: boolean;
    /** opens serve's repo as serve at this address, as `swamp serve` does */
    serveAddress?: string;
    /**
     * The groups each token's caller carries, as an identity provider's
     * token names them; read live, so a test may change them mid-way.
     */
    tokenGroups?: Record<string, string[]>;
    locks?: (
      createLock: (target: LockTarget) => Promise<TryLock>,
    ) => DatastoreLockLeases;
    /**
     * The budget each chunk-vouch decision gets, in place of serve's
     * defaults (swamp-club#4260).
     */
    vouchBudget?: () => VouchBudget;
    /** Serve's vouch limits, in place of its defaults (swamp-club#4260). */
    vouchLimits?: { partitions: number; commits: number };
    /** the data plane's per-principal bucket, in place of serve's */
    dataPlaneRate?: RateCheck;
    /** serve's clock, in place of Date.now */
    now?: () => number;
    /** the join templates serve offers */
    joinSnapshots?: JoinSnapshotSource;
    /** builds the join templates from serve's own answer as a caller */
    joinSnapshotsFrom?: (
      answerAs: (
        req: Request,
        caller: HttpCaller,
        recorder: DatastoreReadRecorder,
      ) => Promise<Response>,
      v3: V3Datastore,
    ) => JoinSnapshotSource;
  } = {},
): Promise<void> {
  resetRateLimitState();
  await withV3RowRepos(options, async (repos) => {
    const repo = repos.serveRepo;
    const model = Definition.create({ name: "web", globalArguments: {} });
    await runInRootUnitOfWork(
      repo.repoContext,
      { flush: undefined },
      () => repo.repoContext.definitionRepo.save(repo.modelType, model),
    );
    const location = await v3DatastoreConfigOf(
      repo.repoDir,
      repo.datastoreConfig,
    );
    assert(location !== undefined, "the fixture repository is v3");
    // serve holds the lease for its life, as swamp serve does, whatever hold
    // the fixture's own command took
    await holdV3Writer(location, repo.repoDir, { retakeLost: true });
    const v3 = v3DatastoreFor(repo.repoDir, location);
    const base = createServeCtx(repo, grants);
    const createLock = async (target: LockTarget): Promise<TryLock> =>
      asTryLock(
        target.kind === "model"
          ? await createModelLock(
            base.datastoreConfig,
            target.modelType,
            target.modelId,
          )
          : await createWorkflowRunLock(base.datastoreConfig, target.runId),
      );
    const locks = options.locks?.(createLock) ??
      new DatastoreLockLeases({ createLock });
    // Kept in the repository's own control plane, as a solo serve keeps it.
    const quarantine = new ControlPlaneQuarantineStore(
      new FileSystemControlPlaneStore(swampPath(repo.repoDir)),
    );
    const server: Server = {
      url: "",
      v3,
      ctx: base,
      modelType: repo.modelType,
      model,
      locks,
      quarantine,
      handle: () => Promise.reject(new Error("not started")),
      policyLoads: 0,
      close: () => Promise.resolve(),
    };
    const ctx = {
      ...base,
      quarantine,
      policySnapshotLoader: Object.assign(
        Object.create(base.policySnapshotLoader ?? null),
        {
          decisionService: base.policySnapshotLoader?.decisionService,
          load: () => {
            server.policyLoads++;
            return Promise.resolve();
          },
        },
      ),
    } as ConnectionContext;
    let joinSnapshots = options.joinSnapshots;
    const answerAs = (
      req: Request,
      caller: HttpCaller,
      recorder: DatastoreReadRecorder,
    ) =>
      answerDatastoreRequestAs(req, caller, {
        ctx,
        v3,
        ledger,
        locks,
        quarantine,
        authenticate: () => Promise.reject(new Error("never authenticated")),
        readRecorder: recorder,
      });
    if (options.joinSnapshotsFrom !== undefined) {
      joinSnapshots = options.joinSnapshotsFrom(answerAs, v3);
    }
    const handle = async (req: Request): Promise<Response> => {
      if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        return requestSocket(req, ctx);
      }
      const route = matchDatastoreRoute(new URL(req.url).pathname);
      if (route === undefined) return new Response("no", { status: 404 });
      return await handleDatastoreRequest(req, route, "127.0.0.1", {
        ctx,
        v3,
        ledger,
        locks,
        quarantine,
        vouchBudget: options.vouchBudget,
        vouchLimits: options.vouchLimits,
        dataPlaneRate: options.dataPlaneRate,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(joinSnapshots === undefined ? {} : { joinSnapshots }),
        authenticate: (token) => {
          const principalId = TOKENS[token];
          return Promise.resolve(
            principalId === undefined
              ? { ok: false, error: "bad token", reason: "secret-mismatch" }
              : {
                ok: true,
                principalId,
                collectives: [],
                groups: [...(options.tokenGroups?.[token] ?? [])],
                tokenName: token,
                tokenCreatedAt: "2026-01-01T00:00:00Z",
              },
          );
        },
      });
    };
    const runtime = currentProcessRuntime();
    const http = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (req) => runtime.run(() => handle(req)),
    );
    try {
      Object.assign(server, {
        url: `http://127.0.0.1:${http.addr.port}/api/v1/datastore/_default`,
        ctx,
        handle,
      });
      await fn(server);
    } finally {
      await http.shutdown();
      await locks.dispose();
    }
  });
}

function requestSocket(req: Request, ctx: ConnectionContext): Response {
  const token = (req.headers.get("authorization") ?? "").replace(
    /^Bearer /,
    "",
  );
  const id = TOKENS[token];
  if (id === undefined) return new Response("bad token", { status: 401 });
  const { socket, response } = Deno.upgradeWebSocket(req);
  const active = new Map<string, AbortController>();
  socket.onmessage = (event) =>
    handleMessage(socket, ctx, active, event, {
      kind: "user",
      id: id.replace(/^user:/, ""),
    });
  return response;
}

export function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
    .then((digest) =>
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
        .join("")
    );
}

export function commitBody(
  envelope: Record<string, unknown>,
  chunks: readonly Uint8Array[] = [],
): Uint8Array {
  return encodeCommitBody(envelope, chunks.map((bytes) => ({ bytes })));
}

export function partitionPath(server: Server, id = server.model.id): string {
  const partition = partitionOf({
    kind: "model",
    type: server.modelType,
    id,
  });
  return `${server.url}/partitions/${
    encodeURIComponent(partition.toString())
  }/commits`;
}

export function dataMetadata(
  name: string,
  version: number,
): Record<string, unknown> {
  return {
    name,
    id: crypto.randomUUID(),
    version,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
    createdAt: "2026-10-25T00:00:00.000Z",
  };
}

export function definitionYaml(
  name: string,
  type: string,
  id: string = crypto.randomUUID(),
): Uint8Array {
  return new TextEncoder().encode(
    stringifyYaml(
      JSON.parse(JSON.stringify(
        Definition.create({ id, name, type, globalArguments: {} }).toData(),
      )),
    ),
  );
}

export async function blobSaveOps(
  server: {
    readonly modelType: ModelType;
    readonly model: { readonly id: string };
  },
  name: string,
  version: number,
  bytes: Uint8Array,
  modelId = server.model.id,
): Promise<unknown[]> {
  const type = server.modelType.normalized;
  const base = `data/${type}/${modelId}/${name}/${version}`;
  const intent = {
    kind: "data.save",
    model: { type, id: modelId },
    name,
    version,
  };
  const metadata = dataMetadata(name, version);
  return [
    {
      kind: "put",
      intent,
      key: `${base}/raw`,
      blob: { sha256: await sha256Hex(bytes), size: bytes.length },
    },
    {
      kind: "put",
      intent,
      key: `${base}/metadata.yaml`,
      inline: btoa(stringifyYaml(metadata)),
    },
    {
      kind: "data-version",
      key: `${base}/metadata.yaml`,
      metadata,
    },
  ];
}

export async function post(
  url: string,
  token: string,
  body: Uint8Array,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/vnd.swamp.commit+v1",
    },
    body: body as Uint8Array<ArrayBuffer>,
  });
  return { status: response.status, json: await response.json() };
}

export async function getJson(
  url: string,
  token: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, json: await response.json() };
}

export const member = (): Grant[] => [
  grant({
    actions: ["read", "write", "run"],
    resource: { kind: "model", pattern: "*" },
  }),
  grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
];

/**
 * An admin's grants, for commits whose content the tests do not make up as
 * a real client would (a control-plane record, a definition of any type).
 */
export const writer = (): Grant[] => [
  ...member(),
  grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
];

export function modelKey(server: Server, id: string = server.model.id): string {
  return `data/${server.modelType.normalized}/${id}/.lock`;
}

export async function call(
  server: Server,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${server.url}/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

export async function fencedLease(
  server: Server,
  token: string,
  lockKey = modelKey(server),
): Promise<{ leaseId: string; fence: number; floor: unknown }> {
  const taken = await call(server, "POST", "locks", token, {
    lockKey,
    fenced: true,
  });
  assertEquals(taken.status, 201, JSON.stringify(taken.json));
  return {
    leaseId: taken.json.leaseId as string,
    fence: taken.json.fence as number,
    floor: taken.json.floor,
  };
}

export async function saveBody(
  server: Server,
  version: number,
  expectedSeq: number,
  options: { lease?: string; txnId?: string; name?: string } = {},
): Promise<Uint8Array> {
  const content = new TextEncoder().encode(`content of version ${version}`);
  return commitBody({
    expectedSeq,
    txnId: options.txnId ?? crypto.randomUUID(),
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    ops: await blobSaveOps(server, options.name ?? "vpc", version, content),
    chunks: [{ sha256: await sha256Hex(content), size: content.length }],
  }, [content]);
}

export async function save(
  server: Server,
  token: string,
  version: number,
  expectedSeq: number,
  options: { lease?: string; name?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return await post(
    partitionPath(server),
    token,
    await saveBody(server, version, expectedSeq, options),
  );
}

/** bypasses serve */
export async function seedHistory(
  server: Server,
  count: number,
): Promise<void> {
  const type = server.modelType.normalized;
  const partition = partitionOf({
    kind: "model",
    type: server.modelType,
    id: server.model.id,
  });
  const fence = server.v3.commitStore.writerFence();
  for (let seq = 1; seq <= count; seq++) {
    await server.v3.commitStore.append(Commit.create({
      seq,
      partition,
      namespace: server.v3.namespace,
      txnId: crypto.randomUUID(),
      writer: { host: "host-a", pid: 4242, instance: "cli-1" },
      at: "2026-11-04T00:00:00.000Z",
      ...(fence === undefined ? {} : { fence }),
      ops: [
        dataVersionOp({
          key: RecordKey.create(
            `data/${type}/${server.model.id}/seeded/${seq}/metadata.yaml`,
          ),
          metadata: dataMetadata("seeded", seq),
        }),
      ],
    }));
  }
  await server.v3.catchUp();
}

export interface FeedReads {
  commits: number;
  fromStart: number;
}

export async function countFeedReads(
  store: CommitStore,
  fn: () => Promise<void>,
): Promise<FeedReads> {
  const reads: FeedReads = { commits: 0, fromStart: 0 };
  const original = store.changesSince;
  store.changesSince = async (cursor, limit) => {
    if (cursor === 0) reads.fromStart++;
    const page = await original.call(store, cursor, limit);
    reads.commits += page.length;
    return page;
  };
  try {
    await fn();
  } finally {
    store.changesSince = original;
  }
  return reads;
}
