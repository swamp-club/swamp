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

import {
  locatorsOverlap,
  type MigrationLocator,
  migrationLocatorOf,
} from "./migration_locator.ts";
import { dirname, join, SEPARATOR } from "@std/path";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { V3ReplicationError } from "../../../domain/datastore_v3/litestream_replication.ts";
import type { CustomDatastoreConfig } from "../../../domain/datastore/datastore_config.ts";
import type { DatastoreStorage } from "../../../domain/datastore/datastore_storage.ts";
import { UNNAMESPACED_STORAGE_NAMESPACE } from "../../../domain/datastore_v3/chunk_store.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { resolveCustomProvider } from "../../persistence/datastore_global_lock.ts";
import {
  initializeV3BucketDatastore,
  inspectV3SeedTarget,
} from "../v3_bucket_setup.ts";
import {
  allowV3SeededDatastore,
  v3BucketBindingAt,
} from "../v3_datastore_binding.ts";
import { v3CommitsDbPath } from "../v3_datastore.ts";
import {
  closeV3Datastores,
  confirmV3ReplicatedWithin,
  ensureV3CopyCurrent,
  holdV3Writer,
  type V3DatastoreConfig,
  v3DatastoreConfigOf,
  v3DatastoreFor,
  v3ServeControlPlaneAt,
} from "../v3_repo_context.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";
import type { LeftInV3Summary } from "./left_in_v3.ts";
import { CLOCK_SKEW_MARGIN_MS, serveHeartbeatFresh } from "./bucket_freeze.ts";
import { v3WriterFence } from "../v3_writer_lock.ts";
import { v3ReplicaCheckOf } from "../litestream/v3_copy.ts";
import { v3Replicator } from "../litestream/v3_replication.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { openGatedDatabase } from "../commits_db_gate.ts";
import { runBounded } from "../../persistence/bounded_pool.ts";
import { TOKEN_SECRETS_KEY } from "../../../domain/datastore/control_plane_carry.ts";
import {
  CARRY_PROGRESS_STEP,
  progressEvery,
} from "../../persistence/control_plane_copy.ts";

const logger = getSwampLogger(["datastore", "v3", "migration", "seed"]);

export type V3SeedStep =
  | "marker"
  | "chunks"
  | "control_plane"
  | "installed"
  | "published"
  | "verified";

export const V3_SEED_REFUSED_CODE = "datastore_v3_seed_refused";
export const V3_SEED_VERIFICATION_CODE = "datastore_v3_seed_unverified";

export class V3SeedRefusedError extends UserError {
  constructor(message: string) {
    super(message, V3_SEED_REFUSED_CODE);
    this.name = "V3SeedRefusedError";
  }
}

export class V3SeedVerificationError extends UserError {
  readonly differences: readonly string[];

  constructor(differences: readonly string[]) {
    super(
      `The published v3 datastore does not match the migrated one (${differences.length} differences): ${
        differences.slice(0, 10).join("; ")
      }. Nothing points at it yet; run the migration again.`,
      V3_SEED_VERIFICATION_CODE,
    );
    this.name = "V3SeedVerificationError";
    this.differences = [...differences];
  }
}

/** a test stops after a step, as if the process died there */
export class V3SeedStoppedForTesting extends Error {
  constructor(readonly step: V3SeedStep) {
    super(`seed stopped after ${step}`);
    this.name = "V3SeedStoppedForTesting";
  }
}

export interface V3SeedInput {
  /**
   * private to this run: the seed and verify checkouts and seed.json live
   * there, so the operator's checkout is never touched
   */
  readonly seedDir: string;
  /** the v3 target, beside the v2 datastore */
  readonly target: CustomDatastoreConfig;
  /** the v2 datastore being migrated, so a target inside it is refused */
  readonly source: CustomDatastoreConfig;
  /** where each is, for a backend whose config names no bucket */
  readonly places?: {
    readonly source: MigrationLocator;
    readonly target: MigrationLocator;
  };
  readonly built: {
    readonly stagingDir: string;
    readonly commitsDbPath: string;
  };
  readonly seedId: string;
  readonly writtenBy: string;
  readonly signal: AbortSignal;
  /** the freeze's check; refuses once the v2 lock was lost */
  readonly assertHeld: (step: string) => Promise<void>;
  /** how long the first image may take to reach the replica */
  readonly syncTimeoutMs: number;
  readonly chunkConcurrency?: number;
  readonly stopAfterForTesting?: V3SeedStep;
  /** runs once the hold has published, given the seed checkout's copy */
  readonly afterHoldForTesting?: (copyPath: string) => Promise<void>;
}

export interface V3SeedResult {
  readonly logId: string;
  /** the last commit of the migrated log: what lands after it is v3's own */
  readonly cursor: number;
  readonly commits: number;
  /** absent for a source with no records, which publishes no lineage */
  readonly lineageFence?: number;
  readonly writerFence?: number;
  readonly chunks: { readonly uploaded: number; readonly present: number };
  readonly timingsMs: {
    readonly chunks: number;
    readonly publish: number;
    readonly verify: number;
  };
}

export interface V3SeedProgress {
  readonly v: 1;
  readonly seedId: string;
  /** a digest of the bucket and prefix, never the config: it may hold credentials */
  readonly target: {
    readonly type: string;
    readonly configSha256: string;
    readonly namespace?: string;
  };
  readonly step?: V3SeedStep;
  readonly result?: V3SeedResult;
}

const SEED_FILE = "seed.json";
const CHUNK_CONCURRENCY = 16;
const HAS_PAGE = 500;
const COMPARE_PAGE = 2_000;

export function seedProgressPath(seedDir: string): string {
  return join(seedDir, SEED_FILE);
}

export async function readV3SeedProgress(
  seedDir: string,
): Promise<V3SeedProgress | undefined> {
  const path = seedProgressPath(seedDir);
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const progress = value as Partial<V3SeedProgress> | undefined;
  if (
    progress?.v !== 1 || typeof progress.seedId !== "string" ||
    typeof progress.target?.type !== "string" ||
    typeof progress.target?.configSha256 !== "string"
  ) {
    throw markErrorPaths(
      new V3SeedRefusedError(
        `${path} is not a seed record swamp wrote. Remove the seed directory to start the seed again. Nothing was changed.`,
      ),
      [path],
    );
  }
  return progress as V3SeedProgress;
}

/**
 * publishes a locally built v3 target as a new v3 datastore through the normal
 * first-writer path: no lineage, fence or copy-state rule is special-cased.
 * Every step can be run again with the same seed id
 */
export async function seedV3BucketDatastore(
  input: V3SeedInput,
): Promise<V3SeedResult> {
  const { target, seedId, signal } = input;
  const namespace = namespaceOf(target);
  refuseNestedTarget(input.source, target, input.places);
  await Deno.mkdir(input.seedDir, { recursive: true, mode: 0o700 });
  const prior = await readV3SeedProgress(input.seedDir);
  const configSha256 = digestOf(
    target.config.bucket === undefined && input.places !== undefined
      ? { place: input.places.target.id }
      : { bucket: target.config.bucket, prefix: target.config.prefix },
  );
  if (prior !== undefined && prior.seedId !== seedId) {
    throw markErrorPaths(
      new V3SeedRefusedError(
        `${input.seedDir} belongs to migration run ${prior.seedId}, not ${seedId}. Nothing was changed.`,
      ),
      [input.seedDir],
    );
  }
  if (
    prior !== undefined &&
    (prior.target.type !== target.type ||
      prior.target.configSha256 !== configSha256 ||
      prior.target.namespace !== namespace)
  ) {
    throw new V3SeedRefusedError(
      `Migration run ${seedId} was seeding another target; seed it again with the same target. Nothing was changed.`,
    );
  }
  const built = inspectBuilt(input.built.commitsDbPath);
  if (built.namespaces.some((ns) => ns !== (namespace ?? ""))) {
    throw new V3SeedRefusedError(
      `The migrated log commits under namespace(s) ${
        built.namespaces.map((ns) => JSON.stringify(ns)).join(", ")
      }, but the target's namespace is ${
        JSON.stringify(namespace ?? "")
      }. Nothing was changed.`,
    );
  }
  const progress = async (step: V3SeedStep, result?: V3SeedResult) => {
    await writeProgress(input.seedDir, {
      v: 1,
      seedId,
      target: {
        type: target.type,
        configSha256,
        ...(namespace !== undefined ? { namespace } : {}),
      },
      step,
      ...(result !== undefined ? { result } : {}),
    });
    if (input.stopAfterForTesting === step) {
      throw new V3SeedStoppedForTesting(step);
    }
  };
  using _seeding = allowV3SeededDatastore(seedId);
  if (prior?.step === "verified" && prior.result !== undefined) {
    // a rebuild after a retry is another log: what was verified is not it
    if (prior.result.logId !== built.logId) {
      throw markErrorPaths(
        new V3SeedRefusedError(
          `${input.seedDir} verified a seed of log ${prior.result.logId}, but this build is log ${built.logId}; publish it to a new prefix. Nothing was changed.`,
        ),
        [input.seedDir],
      );
    }
    await input.assertHeld("seed:verified");
    return prior.result;
  }

  const checkout = join(input.seedDir, "checkout");
  await Deno.mkdir(checkout, { recursive: true, mode: 0o700 });
  const provider = await resolveCustomProvider(target);

  await input.assertHeld("seed:marker");
  const state = await inspectV3SeedTarget(
    provider,
    target.type,
    checkout,
    namespace,
    seedId,
  );
  if (state.kind === "refused") {
    const reverted = state.seededBy === undefined
      ? undefined
      : await revertedSeedRun(input.seedDir, state.seededBy);
    if (reverted !== undefined) {
      const where = migrationLocatorOf(provider, target.type)?.display ??
        "this target";
      throw new V3SeedRefusedError(
        `Migration run ${reverted} seeded ${where} and was reverted, so it still holds that run's v3 copy, which swamp never deletes itself. Cut over to another place (--to …), or delete the copy at ${where} deliberately and cut over again. Nothing was changed.`,
      );
    }
    throw new V3SeedRefusedError(
      `The v3 target cannot be seeded: ${state.reason}. Nothing was changed.`,
    );
  }
  if (state.kind === "new") {
    await initializeV3BucketDatastore(provider, target.type, input.writtenBy, {
      seed: seedId,
    });
    // a seed that lost the race to mark the prefix must not build on it
    const marked = await inspectV3SeedTarget(
      provider,
      target.type,
      checkout,
      namespace,
      seedId,
    );
    if (marked.kind !== "resume") {
      throw new V3SeedRefusedError(
        `The v3 target cannot be seeded: ${
          marked.kind === "refused"
            ? marked.reason
            : "its marker could not be confirmed"
        }. Nothing was changed.`,
      );
    }
  }
  await progress("marker");

  const location = await v3DatastoreConfigOf(checkout, target);
  const binding = v3BucketBindingAt(location.path);
  if (binding === undefined) {
    throw new Error(`Internal error: ${target.type} is not bound as v3`);
  }

  const chunksStarted = performance.now();
  const chunks = await copyChunks(
    input.built.stagingDir,
    binding.storage,
    signal,
    input.chunkConcurrency ?? CHUNK_CONCURRENCY,
  );
  const chunksMs = performance.now() - chunksStarted;
  await progress("chunks");

  await copyControlPlane(
    input.built.stagingDir,
    binding.controlPlane,
    input.chunkConcurrency ?? CHUNK_CONCURRENCY,
    signal,
  );
  await progress("control_plane");

  const copyPath = v3CommitsDbPath(location.path, checkout);
  await installCopy(input.built.commitsDbPath, copyPath, built.logId);
  await progress("installed");

  const publishStarted = performance.now();
  let lineageFence: number | undefined;
  let writerFence: number | undefined;
  try {
    if (built.commits > 0) {
      await input.assertHeld("seed:publish");
      await ensureV3CopyCurrent(checkout, location, "write", { signal });
      await holdV3Writer(location, checkout);
      v3DatastoreFor(checkout, location);
      await input.afterHoldForTesting?.(copyPath);
      try {
        await confirmV3ReplicatedWithin(location.path, input.syncTimeoutMs);
      } catch (error) {
        if (!(error instanceof V3ReplicationError)) throw error;
        const where = migrationLocatorOf(provider, target.type)?.display ??
          "the v3 target";
        throw markErrorPaths(
          new V3SeedRefusedError(
            `The first v3 image did not reach ${where} within ${
              Math.round(input.syncTimeoutMs / 1000)
            }s: ${error.detail}. Nothing was switched. That target may hold part of this run's upload, so cut over again with a new --run, a new --to prefix and a longer --timeout.`,
          ),
          [input.seedDir],
        );
      }
      writerFence = v3WriterFence(location.path);
      lineageFence = (await v3ReplicaCheckOf({
        datastorePath: location.path,
        repoDir: checkout,
        commitsDb: copyPath,
      }))?.lineageFence;
    }
  } catch (error) {
    // the close's own sync fails the same way and would hide why it stopped
    await closeV3Datastores({ skipCompaction: true }).catch(() => {});
    await stopSidecarOf(copyPath);
    throw error;
  }
  await closeV3Datastores({ skipCompaction: true });
  await stopSidecarOf(copyPath);
  const publishMs = performance.now() - publishStarted;
  // a freeze lost while the hold published must not end in a verified seed
  await input.assertHeld("seed:published");
  await progress("published");

  const verifyStarted = performance.now();
  await verifySeed(input, built, binding.storage, namespace);
  const verifyMs = performance.now() - verifyStarted;

  const result: V3SeedResult = {
    logId: built.logId,
    cursor: built.cursor,
    commits: built.commits,
    ...(lineageFence !== undefined ? { lineageFence } : {}),
    ...(writerFence !== undefined ? { writerFence } : {}),
    chunks,
    timingsMs: { chunks: chunksMs, publish: publishMs, verify: verifyMs },
  };
  await input.assertHeld("seed:verified");
  await progress("verified", result);
  return result;
}

/** key order does not change it, so a re-read config matches */
function digestOf(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v !== null && typeof v === "object"
      ? Object.fromEntries(
        Object.keys(v as Record<string, unknown>).sort().map((k) => [
          k,
          canonical((v as Record<string, unknown>)[k]),
        ]),
      )
      : v;
  return createHash("sha256").update(JSON.stringify(canonical(value)))
    .digest("hex");
}

function namespaceOf(config: CustomDatastoreConfig): string | undefined {
  const ns = (config as { readonly namespace?: string }).namespace;
  return ns === undefined || ns === "" ? undefined : ns;
}

/**
 * v2 discovery indexes every key under its prefix, so a target there would be
 * read back into v2; told from the bucket and prefix the config names
 */
function refuseNestedTarget(
  source: CustomDatastoreConfig,
  target: CustomDatastoreConfig,
  places?: V3SeedInput["places"],
): void {
  const bucketOf = (c: CustomDatastoreConfig) => c.config.bucket;
  const prefixOf = (c: CustomDatastoreConfig) =>
    typeof c.config.prefix === "string"
      ? c.config.prefix.replace(/^\/+|\/+$/g, "")
      : "";
  const sourceBucket = bucketOf(source);
  const targetBucket = bucketOf(target);
  if (
    (typeof sourceBucket !== "string" || typeof targetBucket !== "string") &&
    places !== undefined
  ) {
    if (locatorsOverlap(places.source, places.target)) {
      throw new V3SeedRefusedError(
        `The v3 target ${places.target.display} and the v2 datastore ${places.source.display} overlap, so v2 would read v3 back as its own; move v3 elsewhere. Nothing was changed.`,
      );
    }
    return;
  }
  if (typeof sourceBucket !== "string" || typeof targetBucket !== "string") {
    throw new V3SeedRefusedError(
      `The ${target.type} config names no bucket, so swamp cannot tell whether the v3 target lies inside the v2 datastore. Nothing was changed.`,
    );
  }
  if (sourceBucket !== targetBucket) return;
  const from = prefixOf(source);
  const to = prefixOf(target);
  if (
    from === "" || to === "" || to === from || to.startsWith(`${from}/`) ||
    from.startsWith(`${to}/`)
  ) {
    throw new V3SeedRefusedError(
      from === ""
        ? `The v2 datastore has no prefix, so a v3 target in bucket ${targetBucket} would lie inside it; use a new bucket. Nothing was changed.`
        : `The v3 target prefix ${
          to === "" ? "(the bucket root)" : to
        } and the v2 datastore's prefix ${from} overlap; use a sibling prefix. Nothing was changed.`,
    );
  }
}

interface BuiltLog {
  readonly logId: string;
  readonly cursor: number;
  readonly commits: number;
  readonly namespaces: readonly string[];
}

/**
 * the build closes its store, which folds the WAL into the main file; a WAL
 * left beside it means pages the copy would lack
 */
function inspectBuilt(commitsDbPath: string): BuiltLog {
  let wal = 0;
  try {
    wal = Deno.statSync(`${commitsDbPath}-wal`).size;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (wal > 0) {
    throw markErrorPaths(
      new V3SeedRefusedError(
        `The migrated log ${commitsDbPath} was not closed: its write-ahead log still holds pages. Build it again. Nothing was changed.`,
      ),
      [commitsDbPath],
    );
  }
  const connection = openGatedDatabase(commitsDbPath);
  const db = connection.db;
  try {
    const check = (db.prepare("PRAGMA quick_check").get() as {
      quick_check: string;
    }).quick_check;
    if (check !== "ok") {
      throw markErrorPaths(
        new V3SeedRefusedError(
          `The migrated log ${commitsDbPath} fails SQLite's quick check (${check}). Nothing was changed.`,
        ),
        [commitsDbPath],
      );
    }
    const logId = (db.prepare(
      "SELECT log_id FROM log_identity WHERE id = 1",
    ).get() as { log_id: string }).log_id;
    const row = db.prepare(
      "SELECT COUNT(*) AS n, COALESCE(MAX(cursor), 0) AS cursor FROM commits",
    ).get() as { n: number; cursor: number };
    const namespaces = (db.prepare(
      "SELECT DISTINCT namespace FROM commits",
    ).all() as { namespace: string }[]).map((r) => r.namespace);
    return { logId, cursor: row.cursor, commits: row.n, namespaces };
  } finally {
    connection.close();
  }
}

async function copyChunks(
  stagingDir: string,
  storage: DatastoreStorage,
  signal: AbortSignal,
  concurrency: number,
): Promise<{ uploaded: number; present: number }> {
  const local = new FileSystemStorage(stagingDir);
  const maxChunkBytes = storage.capabilities().maxChunkBytes;
  let blobs: string[];
  try {
    blobs = [];
    for await (const entry of Deno.readDir(join(stagingDir, "_blobs"))) {
      if (entry.isDirectory) blobs.push(entry.name);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { uploaded: 0, present: 0 };
    }
    throw error;
  }
  let uploaded = 0;
  let present = 0;
  for (const ns of blobs.sort()) {
    let page: string[] = [];
    const flush = async () => {
      if (page.length === 0) return;
      const held = await storage.has(ns, page, signal);
      const missing = page.filter((sha) => !held.has(sha));
      present += page.length - missing.length;
      let next = 0;
      let failed = false;
      const worker = async () => {
        while (next < missing.length && !failed) {
          const sha = missing[next++];
          const bytes = await local.get(ns, sha, signal);
          if (bytes === null) {
            throw markErrorPaths(
              new Error(`Chunk ${sha} vanished from ${stagingDir}`),
              [stagingDir],
            );
          }
          if (bytes.byteLength > maxChunkBytes) {
            throw new V3SeedRefusedError(
              `Chunk ${sha} is ${bytes.byteLength} bytes, larger than the ${maxChunkBytes} the target's storage accepts. Nothing was published.`,
            );
          }
          await storage.put(ns, sha, bytes, signal);
          uploaded++;
        }
      };
      // every worker settles before the first failure is thrown
      const settled = await Promise.allSettled(
        Array.from(
          { length: Math.min(concurrency, missing.length) },
          () =>
            worker().catch((error) => {
              failed = true;
              throw error;
            }),
        ),
      );
      const rejected = settled.find((r) => r.status === "rejected");
      if (rejected !== undefined) throw rejected.reason;
      page = [];
    };
    for await (const chunk of local.list(ns, signal)) {
      page.push(chunk.sha256);
      if (page.length >= HAS_PAGE) await flush();
    }
    await flush();
  }
  return { uploaded, present };
}

class StagedKeyConflict extends Error {}

/** an equal key already there is this seed's own; a different one refuses */
async function copyControlPlane(
  stagingDir: string,
  store: {
    putIfAbsent(key: string, data: Uint8Array): Promise<boolean>;
    get(key: string): Promise<Uint8Array | null>;
  },
  concurrency: number,
  signal: AbortSignal,
): Promise<void> {
  const root = join(stagingDir, "_control");
  const keys: string[] = [];
  for await (const file of walk(root)) {
    keys.push(file.slice(root.length + 1).split(SEPARATOR).join("/"));
  }
  if (keys.length === 0) return;
  logger.info`Carrying ${keys.length} control-plane keys to the v3 target, ${
    Math.min(concurrency, keys.length)
  } at a time`;
  const report = progressEvery(
    CARRY_PROGRESS_STEP,
    ({ done, total }) =>
      logger.info`Carried ${done} of ${total} control-plane keys`,
  );
  let done = 0;
  const copy = async (key: string) => {
    const bytes = await Deno.readFile(join(root, ...key.split("/")));
    if (!(await store.putIfAbsent(key, bytes))) {
      const existing = await store.get(key);
      if (existing === null || !equalBytes(existing, bytes)) {
        throw new StagedKeyConflict(key);
      }
    }
    report({ stage: "writing", done: ++done, total: keys.length });
  };
  // staged keys sit under a namespace, so the token key is matched as a suffix
  const isTokenKey = (key: string) =>
    key === TOKEN_SECRETS_KEY || key.endsWith(`/${TOKEN_SECRETS_KEY}`);
  try {
    // the key alone first, so values never land beside another key
    for (const key of keys.filter(isTokenKey)) {
      signal.throwIfAborted();
      await copy(key);
    }
    await runBounded(
      keys.filter((key) => !isTokenKey(key)),
      concurrency,
      copy,
      signal,
    );
  } catch (error) {
    if (!(error instanceof StagedKeyConflict)) throw error;
    throw new V3SeedRefusedError(
      `The target's control plane already holds ${error.message} with other content. Nothing was published.`,
    );
  }
  logger.info`Carried ${keys.length} control-plane keys`;
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile && !entry.name.endsWith(".tmp")) yield path;
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * a copy left by a run that stopped is kept only when it is the same log; the
 * writer path then continues or restarts its lineage by its own rules
 */
async function installCopy(
  builtPath: string,
  copyPath: string,
  logId: string,
): Promise<void> {
  try {
    await Deno.stat(copyPath);
    const existing = logIdOf(copyPath);
    if (existing !== logId) {
      throw markErrorPaths(
        new V3SeedRefusedError(
          `${copyPath} holds another log (${existing}) than the migrated one (${logId}). Nothing was published.`,
        ),
        [copyPath],
      );
    }
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await Deno.mkdir(dirname(copyPath), { recursive: true, mode: 0o700 });
  const temp = join(dirname(copyPath), `.seed-${crypto.randomUUID()}.tmp`);
  try {
    await Deno.copyFile(builtPath, temp);
    const file = await Deno.open(temp, { read: true, write: true });
    try {
      await file.sync();
    } finally {
      file.close();
    }
    await Deno.rename(temp, copyPath);
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
}

function logIdOf(path: string): string | undefined {
  const connection = openGatedDatabase(path);
  try {
    return (connection.db.prepare(
      "SELECT log_id FROM log_identity WHERE id = 1",
    ).get() as { log_id: string } | undefined)?.log_id;
  } finally {
    connection.close();
  }
}

/**
 * a fresh checkout restores what was published, as any member would, and it
 * is compared with the migrated log row by row; every chunk the log names must
 * be in the bucket
 */
async function verifySeed(
  input: V3SeedInput,
  built: BuiltLog,
  storage: DatastoreStorage,
  namespace: string | undefined,
): Promise<void> {
  const verify = join(input.seedDir, `verify-${crypto.randomUUID()}`);
  await Deno.mkdir(verify, { recursive: true, mode: 0o700 });
  try {
    const differences: string[] = [];
    const location = await v3DatastoreConfigOf(verify, { ...input.target });
    try {
      await ensureV3CopyCurrent(verify, location, "read", {
        recheck: true,
        signal: input.signal,
      });
    } finally {
      await closeV3Datastores();
    }
    const restoredPath = v3CommitsDbPath(location.path, verify);
    if (built.commits === 0) {
      if (await exists(restoredPath) && commitCountOf(restoredPath) > 0) {
        differences.push("the published datastore holds commits");
      }
    } else if (!await exists(restoredPath)) {
      differences.push("nothing was restored from the published lineage");
    } else {
      await compareLogs(
        input.built.commitsDbPath,
        restoredPath,
        differences,
      );
    }
    await checkChunks(
      input.built.commitsDbPath,
      storage,
      namespace,
      input.signal,
      differences,
    );
    if (differences.length > 0) throw new V3SeedVerificationError(differences);
  } finally {
    await Deno.remove(verify, { recursive: true }).catch(() => {});
  }
}

/** what a fresh restore of the published v3 lineage shows */
export interface PublishedV3State {
  /** false when the restore held no database: nothing can be ruled out */
  readonly restored: boolean;
  /** commits past the cursor: the ones written on v3 after the migration */
  readonly commitsPast: number;
  /** serve heartbeats in the restored control plane still fresh, skew allowed */
  readonly liveServes: readonly string[];
  readonly restoreMs: number;
  /** with holdWriter: ends the hold; until then no other member can commit */
  readonly release?: () => Promise<void>;
  readonly leftInV3?: LeftInV3Summary;
  readonly leftInV3Unlisted?: string;
}

/**
 * read from a fresh restore, as any member would, never from a local copy that
 * may lag the published head; with holdWriter the lease is kept until release
 */
export async function inspectPublishedV3(
  target: CustomDatastoreConfig,
  cursor: number,
  scratchDir: string,
  options: {
    readonly signal?: AbortSignal;
    /** the run whose seed marks the prefix while it is read */
    readonly seedId?: string;
    /** take v3's writer lease, fencing every other writer, and keep it */
    readonly holdWriter?: boolean;
    /** lists what stays in v3 from the restored copy, while it is still open */
    readonly list?: (
      store: SqliteCommitStore,
      location: V3DatastoreConfig,
    ) => Promise<LeftInV3Summary>;
    readonly now?: () => number;
  } = {},
): Promise<PublishedV3State> {
  const { signal } = options;
  const now = options.now ?? Date.now;
  // a revert or finish has put the run's own seed back before it reads
  const allowed = options.seedId === undefined
    ? undefined
    : allowV3SeededDatastore(options.seedId);
  const dir = join(scratchDir, `count-${crypto.randomUUID()}`);
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const started = performance.now();
  let copyDb: string | undefined;
  const release = async () => {
    try {
      await closeV3Datastores();
      if (copyDb !== undefined) await stopSidecarOf(copyDb);
    } finally {
      allowed?.[Symbol.dispose]();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  };
  let kept = false;
  try {
    const location = await v3DatastoreConfigOf(dir, { ...target });
    await ensureV3CopyCurrent(dir, location, "read", { recheck: true, signal });
    const restoredPath = v3CommitsDbPath(location.path, dir);
    copyDb = restoredPath;
    if (!await exists(restoredPath)) {
      return {
        restored: false,
        commitsPast: 0,
        liveServes: [],
        restoreMs: Math.round(performance.now() - started),
      };
    }
    const liveServes = await freshServeHeartbeats(
      v3ServeControlPlaneAt(location),
      now(),
    );
    if (options.holdWriter === true && liveServes.length === 0) {
      // from here another member's commit is fenced out, never stranded
      await ensureV3CopyCurrent(dir, location, "write", { signal });
      await holdV3Writer(location, dir);
    }
    const connection = openGatedDatabase(restoredPath);
    let commitsPast: number;
    try {
      commitsPast = (connection.db.prepare(
        "SELECT COUNT(*) AS n FROM commits WHERE cursor > ?",
      ).get(cursor) as { n: number }).n;
    } finally {
      connection.close();
    }
    let listed: { leftInV3: LeftInV3Summary } | {
      leftInV3Unlisted: string;
    } | undefined;
    if (options.list !== undefined && liveServes.length === 0) {
      // a list that fails never stops the read; the revert says why
      try {
        listed = {
          leftInV3: await options.list(
            v3DatastoreFor(dir, location).commitStore,
            location,
          ),
        };
      } catch (error) {
        listed = {
          leftInV3Unlisted: error instanceof Error
            ? error.message
            : String(error),
        };
      }
    }
    const state = {
      restored: true,
      commitsPast,
      liveServes,
      restoreMs: Math.round(performance.now() - started),
      ...(listed ?? {}),
    };
    if (options.holdWriter !== true || liveServes.length > 0) return state;
    kept = true;
    return { ...state, release };
  } finally {
    if (!kept) await release();
  }
}

/**
 * a copy the migration is done with stops its sidecar now, not when it idles
 * out: until then the freeze's process scan refuses every cutover and revert
 */
async function stopSidecarOf(commitsDb: string): Promise<void> {
  try {
    const release = await v3Replicator().quiesce(commitsDb);
    release();
  } catch (error) {
    logger.warn(
      "The Litestream sidecar of {copy} did not stop; it stops when idle, and a cutover or revert is refused until then: {error}",
      {
        copy: commitsDb,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

/** an unreadable heartbeat counts as live: a running serve is never assumed away */
async function freshServeHeartbeats(
  store: {
    list(prefix: string): Promise<string[]>;
    get(key: string): Promise<Uint8Array | null>;
  },
  now: number,
): Promise<string[]> {
  const live: string[] = [];
  for (const key of await store.list("heartbeats/")) {
    const bytes = await store.get(key);
    if (bytes === null) continue;
    if (serveHeartbeatFresh(bytes, now - CLOCK_SKEW_MARGIN_MS) !== false) {
      live.push(key);
    }
  }
  return live.sort();
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function commitCountOf(path: string): number {
  const connection = openGatedDatabase(path);
  try {
    return (connection.db.prepare("SELECT COUNT(*) AS n FROM commits")
      .get() as {
        n: number;
      }).n;
  } finally {
    connection.close();
  }
}

const COMMIT_COLUMNS =
  "cursor, namespace, partition, seq, txn_id, fence, at, body";

/** paged, yielding between pages, so no synchronous step grows with the log */
async function compareLogs(
  builtPath: string,
  restoredPath: string,
  differences: string[],
): Promise<void> {
  const left = openGatedDatabase(builtPath);
  const right = openGatedDatabase(restoredPath);
  const a = left.db;
  const b = right.db;
  try {
    const idOf = (db: DatabaseSync) =>
      (db.prepare("SELECT log_id FROM log_identity WHERE id = 1").get() as {
        log_id: string;
      }).log_id;
    if (idOf(a) !== idOf(b)) {
      differences.push(`log id ${idOf(b)} is not ${idOf(a)}`);
    }
    const page = (db: DatabaseSync, after: number) =>
      db.prepare(
        `SELECT ${COMMIT_COLUMNS} FROM commits WHERE cursor > ? ORDER BY cursor LIMIT ?`,
      ).all(after, COMPARE_PAGE) as Record<string, unknown>[];
    let after = 0;
    while (differences.length < 50) {
      const built = page(a, after);
      const restored = page(b, after);
      const n = Math.max(built.length, restored.length);
      for (let i = 0; i < n && differences.length < 50; i++) {
        const l = built[i];
        const r = restored[i];
        if (l === undefined || r === undefined) {
          differences.push(
            l === undefined
              ? `commit ${r!.cursor} is published but was not migrated`
              : `commit ${l.cursor} was migrated but is not published`,
          );
          continue;
        }
        for (const column of COMMIT_COLUMNS.split(", ")) {
          if (l[column] !== r[column]) {
            differences.push(`commit ${l.cursor} differs in ${column}`);
            break;
          }
        }
      }
      if (built.length < COMPARE_PAGE && restored.length < COMPARE_PAGE) {
        break;
      }
      after = Number((built.at(-1) ?? restored.at(-1))!.cursor);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    left.close();
    right.close();
  }
}

async function checkChunks(
  builtPath: string,
  storage: DatastoreStorage,
  namespace: string | undefined,
  signal: AbortSignal,
  differences: string[],
): Promise<void> {
  const connection = openGatedDatabase(builtPath);
  const db = connection.db;
  try {
    const storageNs = namespace ?? UNNAMESPACED_STORAGE_NAMESPACE;
    let after = "";
    while (differences.length < 50) {
      const hashes = (db.prepare(
        "SELECT sha256 FROM chunk_refs WHERE refs > 0 AND sha256 > ? ORDER BY sha256 LIMIT ?",
      ).all(after, HAS_PAGE) as { sha256: string }[]).map((r) => r.sha256);
      if (hashes.length === 0) break;
      const held = await storage.has(storageNs, hashes, signal);
      for (const sha of hashes) {
        if (!held.has(sha)) differences.push(`chunk ${sha} is missing`);
      }
      after = hashes.at(-1)!;
    }
  } finally {
    connection.close();
  }
}

async function writeProgress(
  seedDir: string,
  progress: V3SeedProgress,
): Promise<void> {
  const path = seedProgressPath(seedDir);
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(temp, JSON.stringify(progress, null, 2) + "\n");
  await Deno.rename(temp, path);
}

/**
 * the run in this repository whose seed id marked the target, when that run
 * was reverted; runs live beside this one's under .swamp/migrate-v3
 */
async function revertedSeedRun(
  seedDir: string,
  seedId: string,
): Promise<string | undefined> {
  const runId = seedId.replace(/-[0-9a-f]{8}$/, "");
  if (runId === seedId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) {
    return undefined;
  }
  try {
    const run = JSON.parse(
      await Deno.readTextFile(
        join(dirname(dirname(seedDir)), runId, "run.json"),
      ),
    ) as { state?: unknown };
    return run.state === "reverted" ? runId : undefined;
  } catch {
    return undefined;
  }
}
