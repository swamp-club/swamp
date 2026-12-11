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
import {
  assertEquals,
  assertExists,
  AssertionError,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "@std/path";
import type {
  ControlPlaneCandidate,
  ControlPlaneEntry,
  DatastoreProvider,
  DatastoreSyncService,
  DatastoreVerifier,
  DistributedLock,
  RemoteIndexEntry,
} from "./datastore_types.ts";

/**
 * The datastore export shape that extension authors must produce.
 * Matches the `export const datastore = { ... }` pattern.
 */
export interface DatastoreExport {
  type: string;
  name: string;
  description: string;
  configSchema: { safeParse: (v: unknown) => { success: boolean } };
  createProvider: (config: Record<string, unknown>) => DatastoreProvider;
}

/** Options for datastore export conformance. */
export interface DatastoreExportConformanceOptions {
  /** Configs that should pass schema validation. At least one required. */
  validConfigs: Record<string, unknown>[];
  /** Configs that should fail schema validation. */
  invalidConfigs?: Record<string, unknown>[];
}

/**
 * Asserts that a datastore export has the correct structural shape.
 *
 * Tests: type matches naming pattern, name/description are non-empty,
 * configSchema accepts valid configs and rejects invalid ones,
 * createProvider returns a DatastoreProvider with required methods.
 *
 * ```typescript
 * import { assertDatastoreExportConformance } from "@swamp-club/swamp-testing";
 * import { datastore } from "./s3.ts";
 *
 * Deno.test("datastore export conforms", () => {
 *   assertDatastoreExportConformance(datastore, {
 *     validConfigs: [{ bucket: "my-bucket", region: "us-east-1" }],
 *     invalidConfigs: [{}, { bucket: "AB" }],
 *   });
 * });
 * ```
 */
export function assertDatastoreExportConformance(
  datastoreExport: DatastoreExport,
  options: DatastoreExportConformanceOptions,
): void {
  // Type must match pattern
  assertExists(datastoreExport.type, "datastore.type must exist");
  assertEquals(
    /^@?[a-z][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/.test(datastoreExport.type),
    true,
    `datastore.type "${datastoreExport.type}" must match pattern @collective/name`,
  );

  // Name and description
  assertExists(datastoreExport.name, "datastore.name must exist");
  assertEquals(
    datastoreExport.name.length > 0,
    true,
    "datastore.name must be non-empty",
  );
  assertExists(datastoreExport.description, "datastore.description must exist");
  assertEquals(
    datastoreExport.description.length > 0,
    true,
    "datastore.description must be non-empty",
  );

  // configSchema
  assertExists(
    datastoreExport.configSchema,
    "datastore.configSchema must exist",
  );
  assertEquals(
    typeof datastoreExport.configSchema.safeParse,
    "function",
    "datastore.configSchema must have a safeParse method",
  );

  // Valid configs
  assertEquals(
    options.validConfigs.length > 0,
    true,
    "At least one valid config must be provided",
  );
  for (const config of options.validConfigs) {
    const result = datastoreExport.configSchema.safeParse(config);
    assertEquals(
      result.success,
      true,
      `configSchema should accept ${JSON.stringify(config)}`,
    );
  }

  // Invalid configs
  for (const config of options.invalidConfigs ?? []) {
    const result = datastoreExport.configSchema.safeParse(config);
    assertEquals(
      result.success,
      false,
      `configSchema should reject ${JSON.stringify(config)}`,
    );
  }

  // createProvider
  assertEquals(
    typeof datastoreExport.createProvider,
    "function",
    "datastore.createProvider must be a function",
  );

  const provider = datastoreExport.createProvider(options.validConfigs[0]);
  assertExists(provider, "createProvider must return a provider");
  assertEquals(
    typeof provider.createLock,
    "function",
    "provider must have createLock()",
  );
  assertEquals(
    typeof provider.createVerifier,
    "function",
    "provider must have createVerifier()",
  );
  assertEquals(
    typeof provider.resolveDatastorePath,
    "function",
    "provider must have resolveDatastorePath()",
  );

  // resolveDatastorePath must return a string
  const path = provider.resolveDatastorePath("/tmp/test-repo");
  assertEquals(
    typeof path,
    "string",
    "resolveDatastorePath must return a string",
  );
  assertEquals(
    path.length > 0,
    true,
    "resolveDatastorePath must return a non-empty string",
  );

  // createLock must return an object with the right methods
  const lock = provider.createLock("/tmp/test-ds");
  assertExists(lock, "createLock must return a lock");
  assertEquals(typeof lock.acquire, "function", "lock must have acquire()");
  assertEquals(typeof lock.release, "function", "lock must have release()");
  assertEquals(typeof lock.withLock, "function", "lock must have withLock()");
  assertEquals(typeof lock.inspect, "function", "lock must have inspect()");
  assertEquals(
    typeof lock.forceRelease,
    "function",
    "lock must have forceRelease()",
  );

  // createVerifier must return an object with verify()
  const verifier = provider.createVerifier();
  assertExists(verifier, "createVerifier must return a verifier");
  assertEquals(
    typeof verifier.verify,
    "function",
    "verifier must have verify()",
  );
}

// ── Memory contract (not runtime-assertable) ──────────────────────────
//
// pullChanged implementations MUST NOT retain file content buffers
// (Uint8Array, ArrayBuffer) in instance state after writing to disk.
// In swamp serve the sync service is a process-lifetime singleton, so
// any accumulated state leaks for the entire process. See
// design/enablers/datastores.md "Memory contract" for the full rules.

/** the bound every `retain` refuses past: 7 days */
const MAX_RETAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Asserts `retain(ttlMs)`, for a lock that offers it: a retained lock keeps a
 * waiter out past its old TTL with no heartbeat, `release()` leaves it, and
 * only `forceRelease` by its nonce frees it; a TTL past the bound and an
 * unheld lock refuse. A lock without `retain` passes untested.
 *
 * `makeLock` returns a new lock on the same key each call, as a second holder
 * would; `ttlMs` should be short (a few hundred milliseconds).
 *
 * ```typescript
 * await assertLockRetainConformance((options) =>
 *   provider.createLock("/test/path", options)
 * );
 * ```
 */
export async function assertLockRetainConformance(
  makeLock: (options: { ttlMs: number; maxWaitMs: number }) => DistributedLock,
  ttlMs = 300,
): Promise<void> {
  const holder = makeLock({ ttlMs, maxWaitMs: ttlMs * 4 });
  if (typeof holder.retain !== "function") return;
  await assertRejects(
    () => holder.retain!(60_000),
    Error,
    undefined,
    "retain() of a lock this instance does not hold must refuse",
  );
  await holder.acquire();
  let nonce: string | undefined;
  try {
    await assertRejects(
      () => holder.retain!(MAX_RETAIN_TTL_MS + 1),
      Error,
      undefined,
      "retain() past the 7-day bound must refuse",
    );
    nonce = (await holder.inspect())?.nonce;
    assertExists(nonce, "a held lock must carry a nonce to retain it under");
    await holder.retain!(60_000);
    const retained = await holder.inspect();
    assertEquals(retained?.nonce, nonce, "retain() must keep the nonce");
    assertEquals(retained?.ttlMs, 60_000, "retain() must write its TTL");
    // three of the old TTLs, with no heartbeat running
    await new Promise((resolve) => setTimeout(resolve, ttlMs * 3));
    await holder.release();
    assertEquals(
      (await holder.inspect())?.nonce,
      nonce,
      "release() after retain() must leave the lock",
    );
    const waiter = makeLock({ ttlMs, maxWaitMs: ttlMs * 2 });
    await assertRejects(
      () => waiter.acquire(),
      Error,
      undefined,
      "a retained lock must keep a waiter out past its old TTL",
    );
    assertEquals(
      await waiter.forceRelease(`${nonce}-other`),
      false,
      "forceRelease() with another nonce must leave a retained lock",
    );
    assertEquals(
      await waiter.forceRelease(nonce!),
      true,
      "forceRelease() with the retained nonce must free it",
    );
    await waiter.acquire();
    await waiter.release();
  } finally {
    if (nonce !== undefined) await holder.forceRelease(nonce);
    await holder.release();
  }
}

/**
 * Asserts that a DistributedLock implementation satisfies the behavioral
 * contract.
 *
 * Tests: acquire/release lifecycle, withLock executes and releases,
 * withLock releases on error, inspect returns info when held and null when
 * not, forceRelease with correct/wrong nonce, release is idempotent.
 *
 * ```typescript
 * import { assertLockConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("s3 lock contract", async () => {
 *   const lock = provider.createLock("/test/path");
 *   await assertLockConformance(lock);
 * });
 * ```
 */
export async function assertLockConformance(
  lock: DistributedLock,
): Promise<void> {
  // inspect returns null when not held
  const infoBeforeAcquire = await lock.inspect();
  assertEquals(
    infoBeforeAcquire,
    null,
    "inspect() must return null when lock is not held",
  );

  // acquire/release lifecycle
  await lock.acquire();
  try {
    const infoWhileHeld = await lock.inspect();
    assertExists(infoWhileHeld, "inspect() must return info when lock is held");
    if (infoWhileHeld) {
      assertEquals(
        typeof infoWhileHeld.holder,
        "string",
        "lock info must have a holder",
      );
      assertEquals(
        typeof infoWhileHeld.pid,
        "number",
        "lock info must have a pid",
      );
      assertEquals(
        typeof infoWhileHeld.acquiredAt,
        "string",
        "lock info must have acquiredAt",
      );
      assertEquals(
        typeof infoWhileHeld.ttlMs,
        "number",
        "lock info must have ttlMs",
      );
    }
  } finally {
    await lock.release();
  }

  // After release, inspect returns null
  const infoAfterRelease = await lock.inspect();
  assertEquals(
    infoAfterRelease,
    null,
    "inspect() must return null after release",
  );

  // release is idempotent
  await lock.release();

  // withLock executes callback and returns result
  const result = await lock.withLock(() => Promise.resolve(42));
  assertEquals(result, 42, "withLock must return the callback's result");

  // Lock is released after withLock
  const infoAfterWithLock = await lock.inspect();
  assertEquals(
    infoAfterWithLock,
    null,
    "lock must be released after withLock completes",
  );

  // withLock releases on error
  try {
    await lock.withLock(() => Promise.reject(new Error("test error")));
  } catch {
    // expected
  }
  const infoAfterWithLockError = await lock.inspect();
  assertEquals(
    infoAfterWithLockError,
    null,
    "lock must be released after withLock throws",
  );

  // forceRelease with correct nonce
  await lock.acquire();
  try {
    const info = await lock.inspect();
    assertExists(info, "lock must be held after acquire");
    assertExists(
      info!.nonce,
      "lock info must include a nonce for forceRelease conformance",
    );
    assertEquals(
      typeof info!.nonce,
      "string",
      "lock info nonce must be a string",
    );

    const released = await lock.forceRelease(info!.nonce!);
    assertEquals(
      released,
      true,
      "forceRelease with correct nonce must return true",
    );

    const infoAfterForce = await lock.inspect();
    assertEquals(
      infoAfterForce,
      null,
      "lock must be released after forceRelease",
    );
  } finally {
    // Ensure cleanup even if forceRelease didn't work
    try {
      await lock.release();
    } catch {
      // May already be released
    }
  }

  // forceRelease with wrong nonce
  await lock.acquire();
  try {
    const released = await lock.forceRelease("wrong-nonce-value");
    assertEquals(
      released,
      false,
      "forceRelease with wrong nonce must return false",
    );

    // Verify lock is still held after wrong-nonce forceRelease
    const stillHeld = await lock.inspect();
    assertExists(
      stillHeld,
      "lock must remain held after wrong-nonce forceRelease",
    );
  } finally {
    await lock.release();
  }
}

/**
 * Asserts that a lock rejects with a recognisable timeout error when another
 * holder keeps the lock past `maxWaitMs`.
 *
 * Swamp core translates the rejection into its own lock-timeout error, which
 * `swamp behavior run` reports as `"code": "lock_timeout"` with exit code
 * 75, so callers know to retry. The translation relies on this shape:
 *
 * - `code` is `"lock_timeout"`, matched in any case (`"LOCK_TIMEOUT"` is fine)
 * - `lockKey` is a string
 * - `waitedMs` is a number
 *
 * `createLock` must return locks on the same key, so that a second lock
 * contends with the first. Each call receives the `maxWaitMs` to use.
 *
 * ```typescript
 * import { assertLockTimeoutConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("s3 lock timeout contract", async () => {
 *   await assertLockTimeoutConformance(({ maxWaitMs }) =>
 *     provider.createLock("/test/path", { lockKey: "t/.lock", maxWaitMs })
 *   );
 * });
 * ```
 */
export async function assertLockTimeoutConformance(
  createLock: (options: { maxWaitMs: number }) => DistributedLock,
): Promise<void> {
  const holder = createLock({ maxWaitMs: 5_000 });
  const waiter = createLock({ maxWaitMs: 200 });

  await holder.acquire();
  let rejection: unknown = undefined;
  let acquired = false;
  try {
    await waiter.acquire();
    acquired = true;
  } catch (error) {
    rejection = error;
  } finally {
    if (acquired) await waiter.release();
    await holder.release();
  }

  assertEquals(
    acquired,
    false,
    "acquire() must reject while another holder keeps the lock past maxWaitMs",
  );
  const fields =
    (typeof rejection === "object" && rejection !== null
      ? rejection
      : {}) as Record<string, unknown>;
  assertEquals(
    typeof fields.code === "string" ? fields.code.toLowerCase() : fields.code,
    "lock_timeout",
    "lock timeout errors must carry code lock_timeout (any case)",
  );
  assertEquals(
    typeof fields.lockKey,
    "string",
    "lock timeout errors must carry the lockKey",
  );
  assertEquals(
    typeof fields.waitedMs,
    "number",
    "lock timeout errors must carry waitedMs",
  );
}

/**
 * Asserts that a DatastoreVerifier implementation returns a valid health result.
 *
 * ```typescript
 * import { assertVerifierConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("s3 verifier contract", async () => {
 *   const verifier = provider.createVerifier();
 *   await assertVerifierConformance(verifier);
 * });
 * ```
 */
export async function assertVerifierConformance(
  verifier: DatastoreVerifier,
): Promise<void> {
  const result = await verifier.verify();

  assertExists(result, "verify() must return a result");
  assertEquals(
    typeof result.healthy,
    "boolean",
    "result.healthy must be a boolean",
  );
  assertEquals(
    typeof result.message,
    "string",
    "result.message must be a string",
  );
  assertEquals(
    typeof result.latencyMs,
    "number",
    "result.latencyMs must be a number",
  );
  assertEquals(
    result.latencyMs >= 0,
    true,
    "result.latencyMs must be non-negative",
  );
  assertEquals(
    typeof result.datastoreType,
    "string",
    "result.datastoreType must be a string",
  );
}

/** Options for sync service conformance. */
export interface SyncServiceConformanceOptions {
  /** Whether to assert that capabilities() returns scopedSync: true. */
  expectScopedSync?: boolean;
}

/**
 * Asserts that a DatastoreSyncService implementation satisfies the
 * behavioral contract.
 *
 * Tests: pullChanged/pushChanged/markDirty exist and are callable.
 * When `capabilities()` is present, validates it returns a well-formed
 * `SyncCapabilities`. When `expectScopedSync` is true, asserts
 * `scopedSync === true`.
 *
 * ```typescript
 * import { assertSyncServiceConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("s3 sync service contract", async () => {
 *   const syncService = provider.createSyncService!("/repo", "/cache");
 *   await assertSyncServiceConformance(syncService);
 * });
 * ```
 */
export async function assertSyncServiceConformance(
  syncService: DatastoreSyncService,
  options?: SyncServiceConformanceOptions,
): Promise<void> {
  assertEquals(
    typeof syncService.pullChanged,
    "function",
    "syncService must have pullChanged()",
  );
  assertEquals(
    typeof syncService.pushChanged,
    "function",
    "syncService must have pushChanged()",
  );
  assertEquals(
    typeof syncService.markDirty,
    "function",
    "syncService must have markDirty()",
  );

  await syncService.markDirty();

  const pulled = await syncService.pullChanged();
  if (pulled !== undefined) {
    assertEquals(
      typeof pulled,
      "number",
      "pullChanged() must return number or void",
    );
  }

  const pushed = await syncService.pushChanged();
  if (pushed !== undefined) {
    assertEquals(
      typeof pushed,
      "number",
      "pushChanged() must return number or void",
    );
  }

  if (syncService.capabilities) {
    assertEquals(
      typeof syncService.capabilities,
      "function",
      "capabilities must be a function",
    );

    const caps = syncService.capabilities();
    assertExists(caps, "capabilities() must return a value");
    if (caps.scopedSync !== undefined) {
      assertEquals(
        typeof caps.scopedSync,
        "boolean",
        "capabilities().scopedSync must be a boolean when present",
      );
    }

    if (caps.scopedPullConfined !== undefined) {
      assertEquals(
        typeof caps.scopedPullConfined,
        "boolean",
        "capabilities().scopedPullConfined must be a boolean when present",
      );
    }

    if (options?.expectScopedSync) {
      assertEquals(
        caps.scopedSync,
        true,
        "capabilities().scopedSync must be true when expectScopedSync is set",
      );
    }
  }
}

/** One sync service bound to its own cache directory. */
export interface SyncServiceRoundTripInstance {
  /** The sync service under test. */
  service: DatastoreSyncService;
  /** The cache directory the service syncs, which the suite writes into. */
  cacheDir: string;
}

/**
 * Two sync services on one shared backend, as two machines would see it.
 * The cache directories must differ.
 */
export interface SyncServiceRoundTripFixture {
  /** The instance that writes, marks and pushes. */
  first: SyncServiceRoundTripInstance;
  /** The instance that pulls what `first` pushed. */
  second: SyncServiceRoundTripInstance;
  /**
   * Makes the next `first.service.pushChanged()` fail with a transport
   * error. Without it the failed-push case is skipped.
   */
  failNextPush?: () => void;
  /**
   * Makes the next `second.service.fetchContent()` fail with a transport
   * error. Without it the `fetch-content-error` case is skipped.
   */
  failNextFetch?: () => void;
  /**
   * A namespace both services can sync. `fetch-content-namespace` and every
   * case named `…-namespaced` pass it to every call they make, the warm-up
   * pulls included, and are skipped without it. No other case passes one.
   */
  namespace?: string;
  /**
   * Every mutating call the backend has served so far: object writes and
   * deletes, index and shard writes, conditional writes, copies, control
   * plane and chunk writes. Without it the no-writes cases are skipped.
   */
  remoteWrites?: () => number;
  /**
   * Deletes the object at a bucket key out of band, leaving its index entry,
   * as a push whose index commit was lost does.
   */
  removeRemoteObject?: (objectKey: string) => void | Promise<void>;
  /**
   * Indexes `relPath` for `namespace` but stores its object at the root key
   * `relPath`, as a namespace whose data has not moved holds it.
   */
  putRootKeyObject?: (
    namespace: string,
    relPath: string,
    bytes: Uint8Array,
  ) => void | Promise<void>;
  /**
   * What `readRemoteIndex`'s `md5` means on this backend. Absent: an md5 is
   * compared only when it is a candidate. `"content-digest"`: every entry
   * for a file this case pushed must carry a candidate equal to the bytes'
   * MD5, a promise that the push path writes such small files with one plain
   * PUT. `"not-digest"`: the backend issues 32-hex tags that are not MD5s
   * (an emulator, or an S3-compatible store), so the comparison is skipped.
   */
  md5?: "content-digest" | "not-digest";
  /**
   * Overwrites the object at a bucket key with other bytes, leaving its index
   * entry, as a writer racing a push or a lost index commit does.
   */
  replaceRemoteObject?: (
    objectKey: string,
    bytes: Uint8Array,
  ) => void | Promise<void>;
  /**
   * A new service on `second.cacheDir`, as the next command on that machine
   * opens one, to show what the cache persisted.
   */
  reconnectSecond?: () => DatastoreSyncService;
  /**
   * Stores a control-plane object at `_control/<key>`, or under
   * `<namespace>/_control/<key>`, out of band and without binding a
   * service. Without it the control-plane read cases are skipped.
   */
  putControlPlaneObject?: (
    namespace: string | undefined,
    key: string,
    bytes: Uint8Array,
  ) => void | Promise<void>;
  /**
   * Writes the datastore format marker (`_control/datastore-format`) out of
   * band. Without it the migration-nonce cases are skipped.
   */
  putFormatMarker?: (bytes: Uint8Array) => void | Promise<void>;
  /** Releases the backend and the cache directories. */
  cleanup: () => Promise<void>;
}

/**
 * Creates a fresh fixture on an empty backend. The suite calls it once per
 * case, so each case starts from a clean backend and clean caches.
 */
export type SyncServiceRoundTripFactory = () => Promise<
  SyncServiceRoundTripFixture
>;

/** Options for {@link assertSyncServiceRoundTripConformance}. */
export interface SyncServiceRoundTripOptions {
  /**
   * A factory whose backend keeps a monolith index rather than shards. The
   * remote-index cases run again on it, named `…-monolith`; skipped without.
   */
  monolithFactory?: SyncServiceRoundTripFactory;
  /**
   * Whether a pull removes a local file the remote dropped. Default false,
   * which skips the pull-deletes case: the S3 and GCS datastores never
   * delete local files on pull.
   */
  expectPullDeletes?: boolean;
}

/** What {@link assertSyncServiceRoundTripConformance} ran. */
export interface SyncServiceRoundTripResult {
  /** Names of the cases that ran and passed. */
  passed: string[];
  /** Cases that did not run, each with the reason. */
  skipped: { name: string; reason: string }[];
}

/** The two-phase push methods, which `DatastoreSyncService` leaves optional. */
interface TwoPhasePush {
  preparePush(): Promise<unknown>;
  commitPush(manifest: unknown): Promise<number | void>;
}

function twoPhasePush(service: DatastoreSyncService): TwoPhasePush | undefined {
  const candidate = service as DatastoreSyncService & {
    preparePush?: unknown;
    commitPush?: unknown;
  };
  if (
    typeof candidate.preparePush !== "function" ||
    typeof candidate.commitPush !== "function"
  ) {
    return undefined;
  }
  const prepare = candidate.preparePush as () => Promise<unknown>;
  const commit = candidate.commitPush as (
    manifest: unknown,
  ) => Promise<number | void>;
  return {
    preparePush: () => prepare.call(service),
    commitPush: (manifest) => commit.call(service, manifest),
  };
}

type FetchContent = NonNullable<DatastoreSyncService["fetchContent"]>;

/**
 * `fetchContent`, which `DatastoreSyncService` leaves optional. Bytes come
 * back as a plain `Uint8Array`, so a subclass such as Node's `Buffer`
 * compares equal to the bytes pushed.
 */
function fetchContentOf(
  service: DatastoreSyncService,
): FetchContent | undefined {
  const fetch = service.fetchContent;
  if (typeof fetch !== "function") return undefined;
  return async (relPath, options) => {
    const bytes = await fetch.call(service, relPath, options);
    return bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes;
  };
}

const NO_FETCH_CONTENT = "second.service has no fetchContent";
const NO_CLEAR_DIRTY = "first.service has no clearDirty";
const NO_REPAIR_UNPUSHED = "first.service has no repairUnpushedFiles";

function skipWithoutRepairUnpushed(
  fixture: SyncServiceRoundTripFixture,
): string | undefined {
  return typeof fixture.first.service.repairUnpushedFiles === "function"
    ? undefined
    : NO_REPAIR_UNPUSHED;
}
const NO_TWO_PHASE = "the sync service has no preparePush/commitPush";

const NO_PATH_SCOPED_PUSH = "capabilities() does not declare pathScopedPush";

function skipWithoutPathScopedPush(
  fixture: SyncServiceRoundTripFixture,
): string | undefined {
  return fixture.first.service.capabilities?.().pathScopedPush === true
    ? undefined
    : NO_PATH_SCOPED_PUSH;
}

function skipWithoutTwoPhase(
  fixture: SyncServiceRoundTripFixture,
): string | undefined {
  return twoPhasePush(fixture.first.service) ? undefined : NO_TWO_PHASE;
}

/** Content with a NUL and high bytes, unique to one run. */
function sampleBytes(label: string): Uint8Array {
  const text = new TextEncoder().encode(`${label}:${crypto.randomUUID()}\n`);
  return new Uint8Array([0x00, 0xff, 0x7f, ...text, 0x0a, 0x00]);
}

function localPath(cacheDir: string, relPath: string): string {
  return join(cacheDir, ...relPath.split("/"));
}

async function writeLocal(
  cacheDir: string,
  relPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const path = localPath(cacheDir, relPath);
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeFile(path, bytes);
}

async function readLocalFile(
  cacheDir: string,
  relPath: string,
): Promise<Uint8Array | undefined> {
  try {
    return await Deno.readFile(localPath(cacheDir, relPath));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** Marks, then writes, in the order swamp core does (markDirty rule 1). */
async function markAndWrite(
  instance: SyncServiceRoundTripInstance,
  relPath: string,
  bytes: Uint8Array,
): Promise<void> {
  await instance.service.markDirty({ relPath });
  await writeLocal(instance.cacheDir, relPath, bytes);
}

/** Marks, then deletes, in the order swamp core does (markDirty rule 1). */
async function markAndDelete(
  instance: SyncServiceRoundTripInstance,
  relPath: string,
): Promise<void> {
  await instance.service.markDirty({ relPath });
  await Deno.remove(localPath(instance.cacheDir, relPath));
}

function assertCount(value: number | void, what: string): void {
  if (value !== undefined) {
    assertEquals(typeof value, "number", `${what} must return number or void`);
  }
}

/** A changed result is a positive count, or void for "unknown". */
function assertChanged(value: number | void, what: string): void {
  assertCount(value, what);
  if (value !== undefined) {
    assertEquals(
      value > 0,
      true,
      `${what} returned 0 after changing files; resolve to 0 only when nothing changed`,
    );
  }
}

/** An unchanged result is 0, or void for "unknown". */
function assertUnchanged(value: number | void, what: string): void {
  assertCount(value, what);
  if (value !== undefined) {
    assertEquals(
      value,
      0,
      `${what} must return 0 or void when nothing changed`,
    );
  }
}

async function assertHasBytes(
  instance: SyncServiceRoundTripInstance,
  relPath: string,
  expected: Uint8Array,
  message: string,
): Promise<void> {
  const actual = await readLocalFile(instance.cacheDir, relPath);
  assertExists(actual, `${message}: ${relPath} is missing`);
  assertEquals(actual, expected, `${message}: ${relPath} differs`);
}

async function assertAbsent(
  instance: SyncServiceRoundTripInstance,
  relPath: string,
  message: string,
): Promise<void> {
  const actual = await readLocalFile(instance.cacheDir, relPath);
  assertEquals(actual, undefined, `${message}: ${relPath} still exists`);
}

/**
 * Pulls on both instances so each starts from a synced cache. A service
 * may take its namespace from its first pull and refuse another afterwards,
 * so a case that syncs a namespace warms up with it.
 */
async function warmUp(
  fixture: SyncServiceRoundTripFixture,
  namespace: string | undefined,
): Promise<void> {
  const options = namespace === undefined ? undefined : { namespace };
  assertCount(
    await fixture.first.service.pullChanged(options),
    "first pullChanged()",
  );
  assertCount(
    await fixture.second.service.pullChanged(options),
    "second pullChanged()",
  );
}

const ROOT = "data/conformance";

interface RoundTripCase {
  name: string;
  /**
   * Returns a skip reason from the options alone, checked before the
   * factory runs so a skipped case never builds a backend.
   */
  skipForOptions?: (options: SyncServiceRoundTripOptions) => string | undefined;
  /** Returns a skip reason that depends on the fixture. */
  skip?: (fixture: SyncServiceRoundTripFixture) => string | undefined;
  /** Whether the case passes the fixture's namespace to every sync call. */
  namespaced?: boolean;
  run: (fixture: SyncServiceRoundTripFixture) => Promise<void>;
}

function scopedPullConfined(fixture: SyncServiceRoundTripFixture): boolean {
  const caps = fixture.second.service.capabilities?.();
  return caps?.scopedSync === true && caps.scopedPullConfined === true;
}

const ROUND_TRIP_CASES: readonly RoundTripCase[] = [
  {
    name: "round-trip",
    run: async ({ first, second }) => {
      const rel = `${ROOT}/round-trip/raw`;
      const bytes = sampleBytes("round-trip");
      await markAndWrite(first, rel, bytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        rel,
        bytes,
        "a path-marked file pushed by first must pull on second",
      );
    },
  },
  {
    name: "push-deletes",
    run: async ({ first, second }) => {
      const rel = `${ROOT}/push-deletes/raw`;
      await markAndWrite(first, rel, sampleBytes("push-deletes"));
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      await markAndDelete(first, rel);
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of a deleted path",
      );
      // second never pulled the file, so it only appears if the remote
      // still holds it.
      assertCount(await second.service.pullChanged(), "second pullChanged()");
      await assertAbsent(
        second,
        rel,
        "a marked path absent on disk must delete the remote file (markDirty rule 2)",
      );
    },
  },
  {
    name: "pull-deletes",
    skipForOptions: (options) =>
      options.expectPullDeletes
        ? undefined
        : "S3/GCS pulls do not remove every local file the remote deleted; set expectPullDeletes to run it",
    run: async ({ first, second }) => {
      const rel = `${ROOT}/pull-deletes/raw`;
      const bytes = sampleBytes("pull-deletes");
      await markAndWrite(first, rel, bytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(second, rel, bytes, "second must pull the file");
      await markAndDelete(first, rel);
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of a deleted path",
      );
      assertChanged(
        await second.service.pullChanged(),
        "second pullChanged() after a remote delete",
      );
      await assertAbsent(
        second,
        rel,
        "a pull must remove a local file the remote deleted",
      );
    },
  },
  {
    name: "bulk-mark",
    run: async ({ first, second }) => {
      const one = `${ROOT}/bulk-mark/one/raw`;
      const two = `${ROOT}/bulk-mark/two/raw`;
      const oneBytes = sampleBytes("bulk-one");
      const twoBytes = sampleBytes("bulk-two");
      await first.service.markDirty();
      await writeLocal(first.cacheDir, one, oneBytes);
      await writeLocal(first.cacheDir, two, twoBytes);
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after a bare mark",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      const message =
        "a bare markDirty() must push every changed file (markDirty rule 3)";
      await assertHasBytes(second, one, oneBytes, message);
      await assertHasBytes(second, two, twoBytes, message);
    },
  },
  {
    name: "failed-push-retry",
    skip: (fixture) =>
      fixture.failNextPush
        ? undefined
        : "the factory has no failNextPush hook to inject a transport failure",
    run: async ({ first, second, failNextPush }) => {
      const rel = `${ROOT}/failed-push-retry/raw`;
      const bytes = sampleBytes("failed-push-retry");
      await markAndWrite(first, rel, bytes);
      failNextPush!();
      await assertRejects(
        async () => {
          await first.service.pushChanged();
        },
        Error,
        undefined,
        "pushChanged() must reject when the transport fails",
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() retried after a failure",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        rel,
        bytes,
        "a failed push must leave the path dirty so the next push uploads it",
      );
    },
  },
  {
    name: "two-phase",
    skip: skipWithoutTwoPhase,
    run: async ({ first, second }) => {
      const twoPhase = twoPhasePush(first.service)!;

      // preparePush publishes nothing and keeps the path dirty.
      const kept = `${ROOT}/two-phase/kept/raw`;
      const keptBytes = sampleBytes("two-phase-kept");
      await markAndWrite(first, kept, keptBytes);
      await twoPhase.preparePush();
      assertCount(await second.service.pullChanged(), "second pullChanged()");
      await assertAbsent(
        second,
        kept,
        "preparePush must not publish to the remote index",
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after an uncommitted preparePush",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        kept,
        keptBytes,
        "preparePush must keep the path dirty so a later push uploads it",
      );

      // commitPush publishes the manifest and clears dirty state.
      const committed = `${ROOT}/two-phase/committed/raw`;
      const committedBytes = sampleBytes("two-phase-committed");
      await markAndWrite(first, committed, committedBytes);
      const manifest = await twoPhase.preparePush();
      assertChanged(
        await twoPhase.commitPush(manifest),
        "first commitPush()",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        committed,
        committedBytes,
        "commitPush must publish the prepared manifest",
      );
      // A peer overwrites the file. If commitPush left first dirty, first's
      // next push would upload its stale copy over the peer's.
      const peerBytes = sampleBytes("two-phase-peer");
      await markAndWrite(second, committed, peerBytes);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");
      assertCount(
        await first.service.pushChanged(),
        "first pushChanged() after commitPush",
      );
      assertCount(await first.service.pullChanged(), "first pullChanged()");
      await assertHasBytes(
        first,
        committed,
        peerBytes,
        "commitPush must clear dirty state so the next push sends nothing",
      );

      // Committing what a clean cache prepares changes nothing.
      const empty = await twoPhase.preparePush();
      assertUnchanged(
        await twoPhase.commitPush(empty),
        "commitPush() of a manifest prepared from a clean cache",
      );
      assertUnchanged(
        await second.service.pullChanged(),
        "second pullChanged() after an empty commit",
      );
      await assertHasBytes(
        second,
        committed,
        peerBytes,
        "an empty commit must not change the remote",
      );
    },
  },
  {
    name: "pull-nothing-new",
    run: async ({ first, second }) => {
      const rel = `${ROOT}/pull-nothing-new/raw`;
      const bytes = sampleBytes("pull-nothing-new");
      await markAndWrite(first, rel, bytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      // An old, fixed mtime shows any rewrite, even within one clock tick.
      const mtime = new Date("2001-01-01T00:00:00Z");
      for (const instance of [first, second]) {
        await Deno.utime(localPath(instance.cacheDir, rel), mtime, mtime);
      }
      for (
        const [label, instance] of [["second", second], [
          "first",
          first,
        ]] as const
      ) {
        assertUnchanged(
          await instance.service.pullChanged(),
          `${label} pullChanged() with nothing new`,
        );
        const message =
          `${label} pullChanged() with nothing new must not touch local files`;
        await assertHasBytes(instance, rel, bytes, message);
        const info = await Deno.stat(localPath(instance.cacheDir, rel));
        assertEquals(
          info.mtime?.getTime(),
          mtime.getTime(),
          `${message}: ${rel} was rewritten`,
        );
      }
    },
  },
  {
    name: "forward-slash-paths",
    run: async ({ first, second }) => {
      const rel = `${ROOT}/forward-slash-paths/a/b/c/raw.yaml`;
      const bytes = sampleBytes("forward-slash-paths");
      await markAndWrite(first, rel, bytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        rel,
        bytes,
        "a forward-slash relPath must map to native separators on every OS (markDirty rule 5)",
      );
    },
  },
  {
    name: "fetch-content",
    skip: ({ second }) =>
      fetchContentOf(second.service) ? undefined : NO_FETCH_CONTENT,
    run: async ({ first, second }) => {
      const fetchContent = fetchContentOf(second.service)!;
      const rel = `${ROOT}/fetch-content/raw`;
      const remoteBytes = sampleBytes("fetch-content-remote");
      await markAndWrite(first, rel, remoteBytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");

      assertEquals(
        await fetchContent(rel),
        remoteBytes,
        "fetchContent() must return the bytes first pushed",
      );
      await assertAbsent(
        second,
        rel,
        "fetchContent() must not write into the cache",
      );
      assertEquals(
        await fetchContent(`${ROOT}/fetch-content/missing`),
        null,
        "fetchContent() of a file the remote lacks must return null",
      );
      await assertRejects(
        () => fetchContent(`${ROOT}/fetch-content/../fetch-content/raw`),
        Error,
        undefined,
        "fetchContent() must reject a relPath with a .. segment",
      );
      await assertRejects(
        () => fetchContent(`/${rel}`),
        Error,
        undefined,
        "fetchContent() must reject an absolute relPath",
      );

      // A local change not pushed yet: the remote's bytes come back, and the
      // change stays local and stays pending.
      const localBytes = sampleBytes("fetch-content-local");
      await markAndWrite(second, rel, localBytes);
      const mtime = new Date("2001-01-01T00:00:00Z");
      await Deno.utime(localPath(second.cacheDir, rel), mtime, mtime);
      assertEquals(
        await fetchContent(rel),
        remoteBytes,
        "fetchContent() must return the remote's bytes, not a differing local file's",
      );
      const message = "fetchContent() must not touch a differing local file";
      await assertHasBytes(second, rel, localBytes, message);
      const info = await Deno.stat(localPath(second.cacheDir, rel));
      assertEquals(
        info.mtime?.getTime(),
        mtime.getTime(),
        `${message}: ${rel} was rewritten`,
      );
      // A current mtime again, so a push that compares mtimes still sees the
      // change.
      const now = new Date();
      await Deno.utime(localPath(second.cacheDir, rel), now, now);
      assertChanged(
        await second.service.pushChanged(),
        "second pushChanged() after fetchContent()",
      );
      assertEquals(
        await fetchContent(rel),
        localBytes,
        "fetchContent() must not clear a pending push: second's change must reach the remote",
      );
    },
  },
  {
    name: "fetch-content-error",
    skip: ({ second, failNextFetch }) => {
      if (!fetchContentOf(second.service)) return NO_FETCH_CONTENT;
      return failNextFetch ? undefined : "the fixture has no failNextFetch";
    },
    run: async ({ first, second, failNextFetch }) => {
      const fetchContent = fetchContentOf(second.service)!;
      const rel = `${ROOT}/fetch-content-error/raw`;
      const bytes = sampleBytes("fetch-content-error");
      await markAndWrite(first, rel, bytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");

      failNextFetch!();
      await assertRejects(
        () => fetchContent(rel),
        Error,
        undefined,
        "fetchContent() must reject when the remote cannot be read; null means the file is gone",
      );
      assertEquals(
        await fetchContent(rel),
        bytes,
        "fetchContent() after a failed one must return the remote's bytes",
      );
    },
  },
  {
    name: "fetch-content-namespace",
    namespaced: true,
    skip: ({ second, namespace }) => {
      if (!fetchContentOf(second.service)) return NO_FETCH_CONTENT;
      return namespace ? undefined : "the fixture names no namespace";
    },
    run: async ({ first, second, namespace }) => {
      const fetchContent = fetchContentOf(second.service)!;
      // Cache-relative, so it starts with the namespace (fetchContent rule 3).
      const rel = `${namespace}/${ROOT}/fetch-content-namespace/raw`;
      const bytes = sampleBytes("fetch-content-namespace");
      await first.service.markDirty({ relPath: rel, namespace });
      await writeLocal(first.cacheDir, rel, bytes);
      assertChanged(
        await first.service.pushChanged({ namespace }),
        "first pushChanged() with a namespace",
      );
      assertEquals(
        await fetchContent(rel, { namespace }),
        bytes,
        "fetchContent() of a cache-relative path must not add the namespace a second time",
      );
      await assertAbsent(
        second,
        rel,
        "fetchContent() must not write into the cache",
      );
    },
  },
  {
    name: "mark-between-prepare-and-commit",
    skip: skipWithoutTwoPhase,
    run: async ({ first, second }) => {
      const twoPhase = twoPhasePush(first.service)!;
      const prepared = `${ROOT}/mark-between/prepared/raw`;
      const later = `${ROOT}/mark-between/later/raw`;
      const preparedBytes = sampleBytes("mark-between-prepared");
      const laterBytes = sampleBytes("mark-between-later");
      await markAndWrite(first, prepared, preparedBytes);
      const manifest = await twoPhase.preparePush();
      // Another write of the same process, while the push is in flight.
      await markAndWrite(first, later, laterBytes);
      assertChanged(await twoPhase.commitPush(manifest), "first commitPush()");
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of a path marked after preparePush",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        prepared,
        preparedBytes,
        "commitPush must publish the prepared manifest",
      );
      await assertHasBytes(
        second,
        later,
        laterBytes,
        "commitPush must clear only the marks the prepare handled, so a path marked after preparePush is pushed next",
      );
    },
  },
  {
    name: "remark-between-prepare-and-commit",
    skip: skipWithoutTwoPhase,
    run: async ({ first, second }) => {
      const twoPhase = twoPhasePush(first.service)!;
      const rel = `${ROOT}/remark-between/raw`;
      await markAndWrite(first, rel, sampleBytes("remark-between-prepared"));
      const manifest = await twoPhase.preparePush();
      // The same path written again while the push is in flight.
      const rewritten = sampleBytes("remark-between-rewritten");
      await markAndWrite(first, rel, rewritten);
      assertChanged(await twoPhase.commitPush(manifest), "first commitPush()");
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of a path marked again after preparePush",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        rel,
        rewritten,
        "a path marked again after preparePush must stay dirty through commitPush, so its new bytes are pushed next",
      );
    },
  },
  {
    name: "bulk-between-prepare-and-commit",
    skip: skipWithoutTwoPhase,
    run: async ({ first, second }) => {
      const twoPhase = twoPhasePush(first.service)!;
      const prepared = `${ROOT}/bulk-between/prepared/raw`;
      const later = `${ROOT}/bulk-between/later/raw`;
      const preparedBytes = sampleBytes("bulk-between-prepared");
      const laterBytes = sampleBytes("bulk-between-later");
      await markAndWrite(first, prepared, preparedBytes);
      const manifest = await twoPhase.preparePush();
      await first.service.markDirty();
      await writeLocal(first.cacheDir, later, laterBytes);
      assertChanged(await twoPhase.commitPush(manifest), "first commitPush()");
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after a bare mark made after preparePush",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        prepared,
        preparedBytes,
        "commitPush must publish the prepared manifest",
      );
      await assertHasBytes(
        second,
        later,
        laterBytes,
        "a bare markDirty() after preparePush must stay set through commitPush, so the next push sends every changed file",
      );
    },
  },
  {
    // a write marked while a push runs must reach the remote by the next push:
    // a push that forgets every entry it ran with drops that mark
    name: "push-keeps-a-mark-made-while-it-runs",
    run: async ({ first, second }) => {
      for (let round = 0; round < 12; round++) {
        const again = `${ROOT}/remark-${round}/raw`;
        const fresh = `${ROOT}/mark-during-${round}/raw`;
        await markAndWrite(first, again, sampleBytes(`remark-${round}-a`));
        const pushing = first.service.pushChanged();
        const later = sampleBytes(`remark-${round}-b`);
        const added = sampleBytes(`mark-during-${round}`);
        await markAndWrite(first, again, later);
        await markAndWrite(first, fresh, added);
        await pushing;
        await first.service.pushChanged();
        assertCount(await second.service.pullChanged(), "second pullChanged()");
        await assertHasBytes(
          second,
          fresh,
          added,
          `round ${round}: a path first marked while a push ran must be pushed by the next one (markDirty)`,
        );
        await assertHasBytes(
          second,
          again,
          later,
          `round ${round}: a path marked again while a push ran must be pushed by the next one (markDirty)`,
        );
      }
    },
  },
  {
    name: "vanish-during-walk",
    // Windows hosts without Developer Mode cannot create symlinks, and
    // Windows is not fully supported yet.
    skip: () =>
      Deno.build.os === "windows"
        ? "Windows hosts without Developer Mode cannot create the dangling symlink this case needs"
        : undefined,
    run: async ({ first, second }) => {
      const dir = `${ROOT}/vanish-during-walk`;
      const live = `${dir}/live/raw`;
      const added = `${dir}/added/raw`;
      const liveBytes = sampleBytes("vanish-live");
      const addedBytes = sampleBytes("vanish-added");
      await markAndWrite(first, live, liveBytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");

      await first.service.markDirty({ relPath: dir });
      await writeLocal(first.cacheDir, added, addedBytes);
      // An entry the walk lists but cannot stat, as a file removed while a
      // push walks the directory is.
      await Deno.symlink(
        localPath(first.cacheDir, `${dir}/missing-target`),
        localPath(first.cacheDir, `${dir}/vanished`),
        { type: "file" },
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of a marked directory with a vanished entry",
      );
      // second never pulled live, so it only appears if the remote still
      // holds it.
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        live,
        liveBytes,
        "an entry that vanishes while a push walks a marked directory must not delete the directory's other files remotely",
      );
      await assertHasBytes(
        second,
        added,
        addedBytes,
        "an entry that vanishes while a push walks a marked directory must not stop the push sending the directory's changes",
      );
    },
  },
  {
    name: "clear-dirty",
    skip: ({ first }) =>
      typeof first.service.clearDirty === "function"
        ? undefined
        : NO_CLEAR_DIRTY,
    run: async ({ first, second }) => {
      const dir = `${ROOT}/clear-dirty`;
      const peer = `${dir}/peer/raw`;
      const later = `${dir}/later/raw`;
      const peerBytes = sampleBytes("clear-dirty-peer");
      const laterBytes = sampleBytes("clear-dirty-later");
      // A directory first marked for a write it then undid, as a refused
      // push leaves its data-name directory (swamp-club#4091).
      await first.service.markDirty({ relPath: dir });
      await markAndWrite(second, peer, peerBytes);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");

      await first.service.clearDirty!([dir]);
      assertUnchanged(
        await first.service.pushChanged(),
        "first pushChanged() after clearDirty",
      );
      assertChanged(await first.service.pullChanged(), "first pullChanged()");
      await assertHasBytes(
        first,
        peer,
        peerBytes,
        "a cleared directory mark must not delete the peer's file remotely",
      );

      // A mark made after clearDirty is kept and pushed.
      await first.service.markDirty({ relPath: dir });
      await writeLocal(first.cacheDir, later, laterBytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        later,
        laterBytes,
        "a mark made after clearDirty must still be pushed",
      );
    },
  },
  {
    name: "repair-unpushed",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const rel = `${ROOT}/repair-unpushed/raw`;
      const bytes = sampleBytes("repair-unpushed");
      // Written behind the sync service, so no push will ever send it.
      await writeLocal(first.cacheDir, rel, bytes);
      assertUnchanged(
        await first.service.pushChanged(),
        "first pushChanged() of a file that was never marked",
      );

      const preview = await first.service.repairUnpushedFiles!({
        dryRun: true,
      });
      assertEquals(
        preview.samplePaths.includes(rel),
        true,
        "a dry run must report a cache file the remote never received",
      );
      assertEquals(
        preview.unpushed >= 1,
        true,
        "a dry run must count a cache file the remote never received as unpushed",
      );
      assertEquals(preview.uploaded, 0, "a dry run must upload nothing");
      assertUnchanged(
        await second.service.pullChanged(),
        "second pullChanged() after a dry run",
      );

      const summary = await first.service.repairUnpushedFiles!();
      assertEquals(
        summary.uploaded >= 1,
        true,
        "repairUnpushedFiles must upload the unpushed file",
      );
      assertEquals(
        summary.samplePaths.includes(rel),
        false,
        "a real run reports only the files it left unuploaded",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        rel,
        bytes,
        "a file repairUnpushedFiles uploaded must pull on second",
      );
    },
  },
  {
    name: "repair-unpushed-keeps-pending",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const gone = `${ROOT}/repair-keeps-pending/gone/raw`;
      const stranded = `${ROOT}/repair-keeps-pending/stranded/raw`;
      await markAndWrite(first, gone, sampleBytes("repair-gone"));
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      await markAndDelete(first, gone);
      await writeLocal(first.cacheDir, stranded, sampleBytes("repair-pend"));

      const preview = await first.service.repairUnpushedFiles!({
        dryRun: true,
      });
      assertEquals(
        preview.pendingChanges,
        true,
        "a recorded delete not yet pushed is a pending change",
      );
      await first.service.repairUnpushedFiles!();
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() of the recorded delete",
      );
      // second never pulled gone, so it only appears if the remote still
      // holds it.
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertAbsent(
        second,
        gone,
        "repairUnpushedFiles must leave a recorded delete for the next push (contract rule 8)",
      );
    },
  },
  {
    name: "repair-unpushed-keeps-fingerprint",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const peers = `${ROOT}/repair-keeps-fingerprint/peers/raw`;
      const stranded = `${ROOT}/repair-keeps-fingerprint/stranded/raw`;
      const bytes = sampleBytes("repair-fingerprint-peer");
      await markAndWrite(second, peers, bytes);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");
      await writeLocal(first.cacheDir, stranded, sampleBytes("repair-fp"));

      await first.service.repairUnpushedFiles!();
      await first.service.pullChanged();
      await assertHasBytes(
        first,
        peers,
        bytes,
        "a repair must not advance the sync fingerprint, or the next pull skips a peer's earlier commit (contract rule 8)",
      );
    },
  },
  {
    name: "repair-unpushed-classifies",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const dir = `${ROOT}/repair-classifies`;
      const edited = `${dir}/edited/raw`;
      const stale = `${dir}/stale/raw`;
      const both = `${dir}/both/raw`;
      const peerDeleted = `${dir}/peer-deleted/raw`;
      const editedV1 = sampleBytes("edited-v1");
      const staleV2 = sampleBytes("stale-v2");
      const bothV2 = sampleBytes("both-v2");
      await markAndWrite(second, edited, editedV1);
      for (const rel of [stale, both, peerDeleted]) {
        await markAndWrite(second, rel, sampleBytes(`v1-${rel}`));
      }
      assertChanged(await second.service.pushChanged(), "second pushChanged()");
      assertChanged(await first.service.pullChanged(), "first pullChanged()");
      await writeLocal(first.cacheDir, edited, sampleBytes("edited-local"));
      await writeLocal(first.cacheDir, both, sampleBytes("both-local"));
      await markAndWrite(second, stale, staleV2);
      await markAndWrite(second, both, bothV2);
      await markAndDelete(second, peerDeleted);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");

      const preview = await first.service.repairUnpushedFiles!({
        dryRun: true,
        exact: true,
      });
      assertEquals(
        [edited, both].every((rel) => preview.sampleModified.includes(rel)),
        true,
        "a file edited since the last sync must be locallyModified, even when the remote moved on too",
      );
      assertEquals(
        preview.sampleModified.includes(stale),
        false,
        "a stale copy of a file a peer changed is not a local change",
      );
      assertEquals(
        preview.remoteMovedOn >= 2,
        true,
        "files a peer changed since the last sync must count as remoteMovedOn",
      );
      assertEquals(
        preview.samplePaths.includes(peerDeleted),
        false,
        "a file a peer deleted after the last sync is not unpushed",
      );
      await first.service.repairUnpushedFiles!();
      assertCount(await second.service.pullChanged(), "second pullChanged()");
      await assertAbsent(
        second,
        peerDeleted,
        "repairUnpushedFiles must not bring back a file a peer deleted",
      );
      const peersBytes = [
        [edited, editedV1],
        [stale, staleV2],
        [both, bothV2],
      ] as const;
      for (const [rel, bytes] of peersBytes) {
        await assertHasBytes(
          second,
          rel,
          bytes,
          "a real repair reports a local edit or stale copy and never uploads it (contract rule 2)",
        );
      }
    },
  },
  {
    name: "repair-unpushed-peer-deleted",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const dir = `${ROOT}/repair-peer-deleted`;
      const kept = `${dir}/kept/raw`;
      const other = `${dir}/other/raw`;
      // other keeps the remote non-empty, so a pull is free to remove an
      // unchanged copy; kept is edited, so every pull keeps it.
      for (const rel of [kept, other]) {
        await markAndWrite(second, rel, sampleBytes(`v1-${rel}`));
      }
      assertChanged(await second.service.pushChanged(), "second pushChanged()");
      assertChanged(await first.service.pullChanged(), "first pullChanged()");
      await writeLocal(first.cacheDir, kept, sampleBytes("kept-edited"));
      await markAndDelete(second, kept);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");
      assertCount(await first.service.pullChanged(), "first pullChanged()");

      const preview = await first.service.repairUnpushedFiles!({
        dryRun: true,
      });
      assertEquals(
        preview.samplePaths.includes(kept),
        false,
        "a copy a pull kept after a peer deleted its key is not unpushed (contract rule 10)",
      );
      // A pull that removes even an edited copy leaves nothing to classify,
      // so only the final check, that second never gets it back, applies.
      if (await readLocalFile(first.cacheDir, kept)) {
        assertEquals(
          preview.samplePeerDeleted.includes(kept),
          true,
          "a copy a pull kept after a peer deleted its key is peerDeleted",
        );
        assertEquals(
          preview.peerDeleted >= 1,
          true,
          "a copy a pull kept after a peer deleted its key counts as peerDeleted",
        );
      }
      await first.service.repairUnpushedFiles!();
      assertCount(await second.service.pullChanged(), "second pullChanged()");
      await assertAbsent(
        second,
        kept,
        "repairUnpushedFiles must not bring back a file a peer deleted before the last pull",
      );
    },
  },
  {
    name: "repair-unpushed-already-present",
    skip: skipWithoutRepairUnpushed,
    run: async ({ first, second }) => {
      const rel = `${ROOT}/repair-already-present/raw`;
      await writeLocal(first.cacheDir, rel, sampleBytes("repair-ours"));
      const theirs = sampleBytes("repair-theirs");
      await markAndWrite(second, rel, theirs);
      assertChanged(await second.service.pushChanged(), "second pushChanged()");

      const summary = await first.service.repairUnpushedFiles!();
      assertEquals(
        summary.sampleAlreadyPresent.includes(rel),
        true,
        "a local file whose key a peer pushed with other bytes is alreadyPresent",
      );
      assertUnchanged(
        await second.service.pullChanged(),
        "second pullChanged() after the repair",
      );
      await assertHasBytes(
        second,
        rel,
        theirs,
        "repairUnpushedFiles must never overwrite a key the remote holds",
      );
    },
  },
  {
    name: "path-scoped-push",
    skip: skipWithoutPathScopedPush,
    run: async ({ first, second }) => {
      const named = `${ROOT}/path-scoped-push/named`;
      const other = `${ROOT}/path-scoped-push/other/raw`;
      const namedBytes = sampleBytes("named");
      const otherBytes = sampleBytes("other");
      await markAndWrite(first, `${named}/raw`, namedBytes);
      await markAndWrite(first, other, otherBytes);
      assertChanged(
        await first.service.pushChanged({ relPaths: [named] }),
        "first pushChanged() of named paths",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        `${named}/raw`,
        namedBytes,
        "a named folder must push",
      );
      await assertAbsent(
        second,
        other,
        "a push of named paths must not push another marked path",
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after a push of named paths",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        other,
        otherBytes,
        "a mark outside the named paths must survive their push",
      );
    },
  },
  {
    name: "path-scoped-push-unmarked",
    skip: skipWithoutPathScopedPush,
    run: async ({ first, second }) => {
      const named = `${ROOT}/path-scoped-push-unmarked/raw`;
      const bytes = sampleBytes("unmarked");
      await writeLocal(first.cacheDir, named, bytes);
      assertChanged(
        await first.service.pushChanged({ relPaths: [named] }),
        "first pushChanged() of an unmarked named path",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        named,
        bytes,
        "a named path must push whether or not it is marked",
      );
    },
  },
  {
    name: "path-scoped-push-under-bulk",
    skip: skipWithoutPathScopedPush,
    run: async ({ first, second }) => {
      const named = `${ROOT}/path-scoped-push-under-bulk/named/raw`;
      const unmarked = `${ROOT}/path-scoped-push-under-bulk/unmarked/raw`;
      const namedBytes = sampleBytes("bulk-named");
      const unmarkedBytes = sampleBytes("bulk-unmarked");
      await first.service.markDirty();
      await markAndWrite(first, named, namedBytes);
      await writeLocal(first.cacheDir, unmarked, unmarkedBytes);
      assertChanged(
        await first.service.pushChanged({ relPaths: [named] }),
        "first pushChanged() of a named path under a bulk mark",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        named,
        namedBytes,
        "a named path must push under a bulk mark",
      );
      await assertAbsent(
        second,
        unmarked,
        "a push of named paths must not walk the whole cache under a bulk mark",
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after a push of named paths",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        unmarked,
        unmarkedBytes,
        "a bulk mark must survive a push of named paths",
      );
    },
  },
  {
    // A push of named paths leaves other changes unreconciled, so it must
    // not let the next pull skip the remote as already held.
    name: "path-scoped-push-keeps-pull",
    skip: skipWithoutPathScopedPush,
    run: async ({ first }) => {
      const lost = `${ROOT}/path-scoped-push-keeps-pull/lost/raw`;
      const named = `${ROOT}/path-scoped-push-keeps-pull/named/raw`;
      const lostBytes = sampleBytes("lost");
      await markAndWrite(first, lost, lostBytes);
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      await Deno.remove(localPath(first.cacheDir, lost));
      await markAndWrite(first, named, sampleBytes("keeps-pull"));
      assertChanged(
        await first.service.pushChanged({ relPaths: [named] }),
        "first pushChanged() of a named path",
      );
      assertCount(await first.service.pullChanged(), "first pullChanged()");
      await assertHasBytes(
        first,
        lost,
        lostBytes,
        "a pull after a push of named paths must restore a file the cache lost",
      );
    },
  },
  {
    name: "path-scoped-push-failed-keeps-marks",
    skip: (fixture) =>
      skipWithoutPathScopedPush(fixture) ??
        (fixture.failNextPush
          ? undefined
          : "the factory has no failNextPush hook to inject a transport failure"),
    run: async ({ first, second, failNextPush }) => {
      const named = `${ROOT}/path-scoped-push-failed-keeps-marks/raw`;
      const bytes = sampleBytes("failed-keeps-marks");
      await markAndWrite(first, named, bytes);
      failNextPush!();
      await assertRejects(
        () => first.service.pushChanged({ relPaths: [named] }),
        Error,
        undefined,
        "a push of named paths must reject when its transport fails",
      );
      assertChanged(
        await first.service.pushChanged(),
        "first pushChanged() after a rejected push of named paths",
      );
      assertChanged(await second.service.pullChanged(), "second pullChanged()");
      await assertHasBytes(
        second,
        named,
        bytes,
        "a rejected push of named paths must leave its marks for the next push",
      );
    },
  },
  {
    // A scoped pull may read more of the remote index than its behaviors'
    // part, notably for a behavior with no data of its own yet; whatever it
    // reads, it must change no other behavior's files.
    name: "scoped-pull-confined",
    skip: (fixture) =>
      scopedPullConfined(fixture)
        ? undefined
        : "capabilities() does not declare scopedSync and scopedPullConfined",
    run: async (fixture) => {
      const { first, second } = fixture;
      await warmUp(fixture, undefined);
      const named = crypto.randomUUID();
      const other = crypto.randomUUID();
      const scope = {
        context: { models: [{ modelType: "conformance", modelId: named }] },
      };

      const otherFirst = `${ROOT}/${other}/record/1/raw`;
      await markAndWrite(first, otherFirst, sampleBytes("other-first"));
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertCount(
        await second.service.pullChanged(scope),
        "second pullChanged() scoped to a behavior with no data",
      );
      await assertAbsent(
        second,
        otherFirst,
        "a scoped pull for a behavior with no data changed another behavior",
      );

      const namedRel = `${ROOT}/${named}/record/1/raw`;
      const namedBytes = sampleBytes("named");
      const otherSecond = `${ROOT}/${other}/record/2/raw`;
      await markAndWrite(first, namedRel, namedBytes);
      await markAndWrite(first, otherSecond, sampleBytes("other-second"));
      assertChanged(await first.service.pushChanged(), "first pushChanged()");
      assertChanged(
        await second.service.pullChanged(scope),
        "second pullChanged() scoped to a behavior with new data",
      );
      await assertHasBytes(
        second,
        namedRel,
        namedBytes,
        "a scoped pull did not bring its own behavior's data",
      );
      await assertAbsent(
        second,
        otherSecond,
        "a scoped pull changed another behavior",
      );
    },
  },
  ...migrationReadCases(false),
  ...migrationReadCases(true),
  ...controlPlaneReadCases(),
  ...migrationNonceCases(),
];

const NO_MIGRATION_READ =
  "the service has no readRemoteIndex, localSyncState and isInternalPath";

interface MigrationRead {
  readRemoteIndex: NonNullable<DatastoreSyncService["readRemoteIndex"]>;
  localSyncState: NonNullable<DatastoreSyncService["localSyncState"]>;
  isInternalPath: NonNullable<DatastoreSyncService["isInternalPath"]>;
}

function migrationReadOf(
  service: DatastoreSyncService,
): MigrationRead | undefined {
  const { readRemoteIndex, localSyncState, isInternalPath } = service;
  if (
    typeof readRemoteIndex !== "function" ||
    typeof localSyncState !== "function" ||
    typeof isInternalPath !== "function"
  ) {
    return undefined;
  }
  return {
    readRemoteIndex: readRemoteIndex.bind(service),
    localSyncState: localSyncState.bind(service),
    isInternalPath: isInternalPath.bind(service),
  };
}

function digest(algorithm: "md5" | "sha256", bytes: Uint8Array): string {
  return createHash(algorithm).update(bytes).digest("hex");
}

const MD5_CANDIDATE = /^[0-9a-f]{32}$/;

async function remoteEntries(
  read: MigrationRead,
  namespace: string | undefined,
): Promise<Map<string, RemoteIndexEntry>> {
  const snapshot = await read.readRemoteIndex(
    namespace === undefined ? undefined : { namespace },
  );
  assertEquals(
    typeof snapshot.fingerprint === "string" && snapshot.fingerprint !== "",
    true,
    "readRemoteIndex() must give a non-empty fingerprint",
  );
  const entries = new Map<string, RemoteIndexEntry>();
  for await (const entry of snapshot.entries) {
    if (entry.object?.md5 !== undefined) {
      assertEquals(
        MD5_CANDIDATE.test(entry.object.md5),
        true,
        `an offered md5 must be exactly 32 lowercase hex: ${entry.relPath}`,
      );
    }
    entries.set(entry.relPath, entry);
  }
  return entries;
}

/** Every file under `dir`, with what a rewrite would change. */
async function treeState(dir: string): Promise<Map<string, string>> {
  const state = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    for await (const item of Deno.readDir(join(dir, ...rel.split("/")))) {
      const child = rel === "" ? item.name : `${rel}/${item.name}`;
      if (item.isDirectory) {
        await walk(child);
        continue;
      }
      const path = join(dir, ...child.split("/"));
      const stat = await Deno.stat(path);
      // Windows reports no inode or change time, so a rewrite there shows
      // only in mtime; elsewhere ctime also catches an in-place rewrite.
      const bytes = await Deno.readFile(path);
      state.set(
        child,
        [
          digest("sha256", bytes),
          stat.mtime?.getTime(),
          stat.ino ?? "-",
          stat.ctime?.getTime() ?? "-",
        ].join(" "),
      );
    }
  };
  await walk("");
  return state;
}

/**
 * The cases for the read-only members a migration from the cache uses,
 * without a namespace or, named `…-namespaced`, with the fixture's.
 */
const NO_CONTROL_PLANE_READ =
  "second.service has no readControlPlane, or the fixture cannot place control-plane objects";

type ControlPlaneRead = NonNullable<DatastoreSyncService["readControlPlane"]>;

function controlPlaneReadOf(
  service: DatastoreSyncService,
): ControlPlaneRead | undefined {
  const read = service.readControlPlane;
  return typeof read === "function" ? read.bind(service) : undefined;
}

/** The own entries and candidates of one read, by key. */
async function controlPlaneOf(
  read: ControlPlaneRead,
  namespace: string | undefined,
): Promise<{
  own: Map<string, ControlPlaneEntry>;
  candidates: Map<string, ControlPlaneCandidate>;
}> {
  const snapshot = await read(
    namespace === undefined ? undefined : { namespace },
  );
  const own = new Map<string, ControlPlaneEntry>();
  for await (const entry of snapshot.own) {
    assertEquals(
      typeof entry.version === "string" && entry.version !== "",
      true,
      `readControlPlane() must give ${entry.key} a version`,
    );
    own.set(entry.key, entry);
  }
  return {
    own,
    candidates: new Map(snapshot.rootCandidates.map((c) => [c.key, c])),
  };
}

/**
 * The migration-nonce cases, one per read method so each can be broken alone:
 * under a "migration in progress" marker the read passes only with that
 * marker's own nonce, and a marker without `migrating` refuses even with one.
 */
function migrationNonceCases(): RoundTripCase[] {
  const NONCE = "conformance-migration-nonce";
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const migrating = encode({
    format: 2,
    minReaderFormat: 1000,
    migrating: { startedAt: "2026-01-01T00:00:00.000Z", nonce: NONCE },
  });
  const moved = encode({ format: 2, minReaderFormat: 1000 });
  const movedByRun = encode({
    format: 2,
    minReaderFormat: 1000,
    movedTo: "elsewhere",
    nonce: NONCE,
  });
  const reads: {
    name: string;
    has: (service: DatastoreSyncService) => boolean;
    read: (
      service: DatastoreSyncService,
      objectKey: string,
      migrationNonce: string | undefined,
    ) => Promise<unknown>;
  }[] = [
    {
      name: "migration-nonce-remote-index",
      has: (service) => typeof service.readRemoteIndex === "function",
      read: async (service, _key, migrationNonce) => {
        const snapshot = await service.readRemoteIndex!({
          migrationNonce,
        });
        for await (const _ of snapshot.entries) { /* drain */ }
      },
    },
    {
      name: "migration-nonce-control-plane",
      has: (service) => typeof service.readControlPlane === "function",
      read: async (service, _key, migrationNonce) => {
        const snapshot = await service.readControlPlane!({
          migrationNonce,
        });
        for await (const _ of snapshot.own) { /* drain */ }
      },
    },
    {
      name: "migration-nonce-fetch",
      has: (service) => typeof service.fetchContent === "function",
      read: (service, objectKey, migrationNonce) =>
        service.fetchContent!(objectKey, { migrationNonce }),
    },
  ];
  return reads.map(({ name, has, read }) => ({
    name,
    skip: (fixture) =>
      !has(fixture.second.service)
        ? `second.service has no ${name.replace("migration-nonce-", "")} read`
        : fixture.putFormatMarker
        ? undefined
        : "the fixture cannot write the format marker",
    run: async (fixture) => {
      const rel = `${ROOT}/nonce/raw`;
      await fixture.first.service.markDirty({ relPath: rel });
      await writeLocal(fixture.first.cacheDir, rel, sampleBytes("nonce"));
      await fixture.first.service.pushChanged();
      // an ordinary sync checks the marker once per service, so each read is
      // asked of one that has not checked yet, as a new process would be
      const fresh = () => fixture.reconnectSecond?.() ?? fixture.second.service;
      await fixture.putFormatMarker!(migrating);
      await read(fresh(), rel, NONCE);
      for (const wrong of [undefined, "another-nonce"]) {
        await assertFormatRefusal(
          () => read(fresh(), rel, wrong),
          `${name} must refuse the migration marker with nonce ${wrong}`,
        );
      }
      await fixture.putFormatMarker!(movedByRun);
      await read(fresh(), rel, NONCE);
      for (const wrong of [undefined, "another-nonce"]) {
        await assertFormatRefusal(
          () => read(fresh(), rel, wrong),
          `${name} must refuse the run's moved marker with nonce ${wrong}`,
        );
      }
      await fixture.putFormatMarker!(moved);
      await assertFormatRefusal(
        () => read(fresh(), rel, NONCE),
        `${name} must refuse a marker without migrating, whatever the nonce`,
      );
    },
  }));
}

/** core tells a format refusal from a transport failure only by this code */
async function assertFormatRefusal(
  read: () => Promise<unknown>,
  message: string,
): Promise<void> {
  const error = await assertRejects(read, Error, undefined, message);
  assertEquals(
    (error as { code?: unknown }).code,
    "datastore_format_unsupported",
    `${message}, with the code datastore_format_unsupported, not ${
      (error as Error).message
    }`,
  );
}

function controlPlaneReadCases(): RoundTripCase[] {
  const skipBase = (
    fixture: SyncServiceRoundTripFixture,
  ): string | undefined => {
    if (
      !controlPlaneReadOf(fixture.second.service) ||
      !fixture.putControlPlaneObject
    ) {
      return NO_CONTROL_PLANE_READ;
    }
    if (!fixture.namespace) return "the fixture names no namespace";
    return undefined;
  };
  const encode = (text: string) => new TextEncoder().encode(text);
  return [
    {
      name: "control-plane-read-scopes",
      skip: skipBase,
      run: async (fixture) => {
        const ns = fixture.namespace!;
        await fixture.putControlPlaneObject!(
          undefined,
          "conformance/root",
          encode("root"),
        );
        await fixture.putControlPlaneObject!(
          ns,
          "conformance/own",
          encode("own"),
        );
        const read = controlPlaneReadOf(fixture.second.service)!;
        const solo = await controlPlaneOf(read, undefined);
        assertEquals(
          new TextDecoder().decode(solo.own.get("conformance/root")?.bytes),
          "root",
          "a solo read returns the root plane's keys with their bytes",
        );
        assertEquals(
          solo.own.has("conformance/own"),
          false,
          "a solo read never returns a namespace's keys",
        );
        assertEquals(
          solo.candidates.size,
          0,
          "a solo read lists no root candidates",
        );
        const scoped = await controlPlaneOf(read, ns);
        assertEquals(
          new TextDecoder().decode(scoped.own.get("conformance/own")?.bytes),
          "own",
          "a namespaced read returns the namespace's keys with their bytes",
        );
        assertEquals(
          scoped.own.has("conformance/root"),
          false,
          "a namespaced read never returns root keys as its own",
        );
      },
    },
    {
      name: "control-plane-read-never-binds",
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.reconnectSecond
            ? undefined
            : "the fixture cannot reconnect a service on the same cache"),
      run: async (fixture) => {
        const ns = fixture.namespace!;
        const scopedFirst = fixture.reconnectSecond!();
        await controlPlaneReadOf(scopedFirst)!({ namespace: ns });
        await scopedFirst.pullChanged();
        const soloFirst = fixture.reconnectSecond!();
        await controlPlaneReadOf(soloFirst)!();
        await soloFirst.pullChanged({ namespace: ns });
      },
    },
    {
      name: "control-plane-read-makes-no-writes",
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.remoteWrites ? undefined : "the fixture counts no writes"),
      run: async (fixture) => {
        const ns = fixture.namespace!;
        await fixture.putControlPlaneObject!(
          ns,
          "conformance/own",
          encode("own"),
        );
        await fixture.putControlPlaneObject!(
          undefined,
          "conformance/root",
          encode("root"),
        );
        const before = fixture.remoteWrites!();
        const tree = await treeState(fixture.second.cacheDir);
        const read = controlPlaneReadOf(fixture.second.service)!;
        await controlPlaneOf(read, undefined);
        await controlPlaneOf(read, ns);
        assertEquals(
          fixture.remoteWrites!(),
          before,
          "readControlPlane() wrote to the remote",
        );
        assertEquals(
          await treeState(fixture.second.cacheDir),
          tree,
          "readControlPlane() changed the cache",
        );
      },
    },
    {
      name: "control-plane-read-skips",
      skip: skipBase,
      run: async (fixture) => {
        const ns = fixture.namespace!;
        await fixture.putControlPlaneObject!(ns, "skipped/key", encode("skip"));
        await fixture.putControlPlaneObject!(ns, "kept/key", encode("keep"));
        const read = controlPlaneReadOf(fixture.second.service)!;
        const snapshot = await read({
          namespace: ns,
          skipPrefixes: ["skipped/"],
        });
        const keys: string[] = [];
        for await (const entry of snapshot.own) keys.push(entry.key);
        assertEquals(
          keys.includes("kept/key"),
          true,
          "a key outside skipPrefixes is read",
        );
        assertEquals(
          keys.includes("skipped/key"),
          false,
          "a key under skipPrefixes is never read",
        );
        assertEquals(
          snapshot.rootCandidates.some((c) => c.key.startsWith("skipped/")),
          false,
          "no candidate under skipPrefixes is listed",
        );
      },
    },
    {
      name: "control-plane-versions-move",
      skip: skipBase,
      run: async (fixture) => {
        const ns = fixture.namespace!;
        const read = controlPlaneReadOf(fixture.second.service)!;
        await fixture.putControlPlaneObject!(
          ns,
          "conformance/moving",
          encode("one"),
        );
        const before = (await controlPlaneOf(read, ns)).own.get(
          "conformance/moving",
        );
        await fixture.putControlPlaneObject!(
          ns,
          "conformance/moving",
          encode("two"),
        );
        const after = (await controlPlaneOf(read, ns)).own.get(
          "conformance/moving",
        );
        assertExists(before);
        assertExists(after);
        assertNotEquals(
          after.version,
          before.version,
          "a rewritten key must read with a new version",
        );
      },
    },
    {
      name: "control-plane-candidates-not-merged",
      skip: skipBase,
      run: async (fixture) => {
        const ns = fixture.namespace!;
        await fixture.putControlPlaneObject!(
          undefined,
          "conformance/candidate",
          encode("root"),
        );
        await fixture.putControlPlaneObject!(
          undefined,
          "writer/conformance",
          encode("lease"),
        );
        await fixture.putControlPlaneObject!(
          ns,
          "conformance/own",
          encode("own"),
        );
        const { own, candidates } = await controlPlaneOf(
          controlPlaneReadOf(fixture.second.service)!,
          ns,
        );
        assertEquals(
          own.has("conformance/candidate"),
          false,
          "a root candidate is never merged into own",
        );
        assertEquals(
          candidates.has("conformance/own"),
          false,
          "a namespace's own key is never a root candidate",
        );
        assertEquals(
          own.has("writer/conformance") || candidates.has("writer/conformance"),
          false,
          "a datastore-wide key is neither own nor a candidate",
        );
        // Candidates exist only where the provider's move guard holds (a
        // monolith index, for the S3 and GCS datastores).
        if (candidates.size > 0) {
          const candidate = candidates.get("conformance/candidate");
          assertExists(candidate, "the root key a move would carry is listed");
          assertEquals(
            new TextDecoder().decode(candidate.bytes),
            "root",
            "a candidate carries the root object's bytes, never the namespace's copy",
          );
          assertEquals(
            typeof candidate.version === "string" && candidate.version !== "",
            true,
            "a candidate carries a version",
          );
        }
      },
    },
    {
      name: "index-versions-move",
      skip: (fixture) =>
        migrationReadOf(fixture.second.service) ? undefined : NO_MIGRATION_READ,
      run: async (fixture) => {
        const read = migrationReadOf(fixture.second.service)!;
        const versionsOf = async () =>
          (await read.readRemoteIndex()).indexVersions;
        const relPath = `${ROOT}/index-versions/raw`;
        const push = async (label: string) => {
          await fixture.first.service.markDirty({ relPath });
          await writeLocal(fixture.first.cacheDir, relPath, sampleBytes(label));
          await fixture.first.service.pushChanged();
        };
        await push("one");
        const before = await versionsOf();
        if (before === undefined) return;
        for (const [key, version] of Object.entries(before)) {
          assertEquals(
            version !== "",
            true,
            `indexVersions gives ${key} an empty version`,
          );
        }
        await push("two");
        const after = (await versionsOf()) ?? {};
        assertNotEquals(
          after,
          before,
          "a push must move at least one index object's version",
        );
      },
    },
  ];
}

function migrationReadCases(namespaced: boolean): RoundTripCase[] {
  const suffix = namespaced ? "-namespaced" : "";
  const skipBase = (
    fixture: SyncServiceRoundTripFixture,
  ): string | undefined => {
    if (!migrationReadOf(fixture.second.service)) return NO_MIGRATION_READ;
    if (namespaced && !fixture.namespace) {
      return "the fixture names no namespace";
    }
    return undefined;
  };
  // Pushes one file from first; returns its cache-relative and
  // namespace-relative paths.
  const pushOne = async (
    fixture: SyncServiceRoundTripFixture,
    label: string,
  ): Promise<{ rel: string; relPath: string; bytes: Uint8Array }> => {
    const ns = namespaced ? fixture.namespace : undefined;
    const relPath = `${ROOT}/${label}/raw`;
    const rel = ns === undefined ? relPath : `${ns}/${relPath}`;
    const bytes = sampleBytes(label);
    await fixture.first.service.markDirty({
      relPath: rel,
      ...(ns === undefined ? {} : { namespace: ns }),
    });
    await writeLocal(fixture.first.cacheDir, rel, bytes);
    assertChanged(
      await fixture.first.service.pushChanged(
        ns === undefined ? undefined : { namespace: ns },
      ),
      "first pushChanged()",
    );
    return { rel, relPath, bytes };
  };
  const nsOptions = (fixture: SyncServiceRoundTripFixture) =>
    namespaced ? { namespace: fixture.namespace } : undefined;
  return [
    {
      name: `read-only-methods-make-no-writes${suffix}`,
      namespaced,
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.remoteWrites ? undefined : "the fixture counts no writes"),
      run: async (fixture) => {
        await pushOne(fixture, "no-writes");
        assertCount(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const read = migrationReadOf(fixture.second.service)!;
        const fetch = fetchContentOf(fixture.second.service);
        const before = fixture.remoteWrites!();
        const ns = namespaced ? fixture.namespace : undefined;
        const entries = await remoteEntries(read, ns);
        for (const entry of entries.values()) {
          read.isInternalPath(entry.relPath);
          if (!fetch || !entry.object) continue;
          const inNamespace = ns !== undefined &&
            entry.objectKey.startsWith(`${ns}/`);
          await fetch(
            entry.objectKey,
            inNamespace ? { namespace: ns } : undefined,
          );
        }
        await read.localSyncState(nsOptions(fixture));
        assertEquals(
          fixture.remoteWrites!(),
          before,
          "readRemoteIndex(), fetchContent(), localSyncState() and isInternalPath() must make no remote write",
        );
      },
    },
    {
      name: `remote-index-matches-push${suffix}`,
      namespaced,
      skip: skipBase,
      run: async (fixture) => {
        const pushed = [
          await pushOne(fixture, "index-a"),
          await pushOne(fixture, "index-b"),
        ];
        const read = migrationReadOf(fixture.second.service)!;
        const entries = await remoteEntries(
          read,
          namespaced ? fixture.namespace : undefined,
        );
        for (const { relPath, bytes } of pushed) {
          const entry = entries.get(relPath);
          assertExists(entry, `readRemoteIndex() has no entry for ${relPath}`);
          assertEquals(entry.size, bytes.length, `${relPath}: size`);
          if (entry.sha256 !== undefined) {
            assertEquals(
              entry.sha256,
              digest("sha256", bytes),
              `${relPath}: sha256`,
            );
          }
          assertExists(entry.object, `${relPath}: the listing has its object`);
          assertEquals(
            entry.object.size,
            bytes.length,
            `${relPath}: object size`,
          );
          assertEquals(
            typeof entry.object.version === "string" &&
              entry.object.version !== "",
            true,
            `${relPath}: object version`,
          );
          const md5 = entry.object.md5;
          if (fixture.md5 === "not-digest") continue;
          if (fixture.md5 === "content-digest") {
            assertEquals(
              md5,
              digest("md5", bytes),
              `${relPath}: a content-digest backend must offer the bytes' MD5 as md5`,
            );
          } else if (md5 !== undefined) {
            assertEquals(md5, digest("md5", bytes), `${relPath}: md5`);
          }
        }
      },
    },
    {
      name: `remote-index-reports-missing-object${suffix}`,
      namespaced,
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.removeRemoteObject
            ? undefined
            : "the fixture cannot remove an object"),
      run: async (fixture) => {
        const gone = await pushOne(fixture, "missing-gone");
        const kept = await pushOne(fixture, "missing-kept");
        await fixture.removeRemoteObject!(gone.rel);
        const entries = await remoteEntries(
          migrationReadOf(fixture.second.service)!,
          namespaced ? fixture.namespace : undefined,
        );
        assertExists(
          entries.get(gone.relPath),
          "an entry whose object is gone is still reported",
        );
        assertEquals(
          entries.get(gone.relPath)?.object,
          undefined,
          "an entry whose object is gone must report no object",
        );
        assertExists(
          entries.get(kept.relPath)?.object,
          "removing one object must not hide another",
        );
      },
    },
    {
      name: `local-sync-state-dirty${suffix}`,
      namespaced,
      skip: (fixture) =>
        migrationReadOf(fixture.first.service)
          ? skipBase(fixture)
          : NO_MIGRATION_READ,
      run: async (fixture) => {
        const ns = namespaced ? fixture.namespace : undefined;
        const relPath = `${ROOT}/dirty/raw`;
        const rel = ns === undefined ? relPath : `${ns}/${relPath}`;
        await fixture.first.service.markDirty({
          relPath: rel,
          ...(ns === undefined ? {} : { namespace: ns }),
        });
        await writeLocal(fixture.first.cacheDir, rel, sampleBytes("dirty"));
        const read = migrationReadOf(fixture.first.service)!;
        assertEquals(
          (await read.localSyncState(nsOptions(fixture))).dirty,
          true,
          "a marked, unpushed write must report dirty",
        );
        assertChanged(
          await fixture.first.service.pushChanged(nsOptions(fixture)),
          "first pushChanged()",
        );
        assertEquals(
          (await read.localSyncState(nsOptions(fixture))).dirty,
          false,
          "after its push the cache must report clean",
        );
      },
    },
    {
      name: `local-sync-state-file-record${suffix}`,
      namespaced,
      skip: skipBase,
      run: async (fixture) => {
        const { rel, relPath } = await pushOne(fixture, "file-record");
        assertChanged(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const read = migrationReadOf(fixture.second.service)!;
        const state = await read.localSyncState(nsOptions(fixture));
        const record = state.fileRecord(relPath);
        assertExists(record, `a pulled file has a record: ${relPath}`);
        const stat = await Deno.stat(localPath(fixture.second.cacheDir, rel));
        assertEquals(
          [record.mtime, record.size],
          [stat.mtime?.toISOString(), stat.size],
          "a pulled file's record must equal its own stat",
        );
        if (record.readVersion !== undefined) {
          const entries = await remoteEntries(
            read,
            namespaced ? fixture.namespace : undefined,
          );
          assertEquals(
            record.readVersion,
            entries.get(relPath)?.object?.version,
            "readVersion must be the version the download read",
          );
        }
      },
    },
    {
      name: `local-sync-state-writes-nothing${suffix}`,
      namespaced,
      skip: skipBase,
      run: async (fixture) => {
        await pushOne(fixture, "writes-nothing");
        assertCount(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const read = migrationReadOf(fixture.second.service)!;
        const before = await treeState(fixture.second.cacheDir);
        await remoteEntries(read, namespaced ? fixture.namespace : undefined);
        await read.localSyncState(nsOptions(fixture));
        for (const path of before.keys()) read.isInternalPath(path);
        assertEquals(
          await treeState(fixture.second.cacheDir),
          before,
          "readRemoteIndex(), localSyncState() and isInternalPath() must not create, rewrite or remove a cache file",
        );
      },
    },
    {
      name: `internal-paths${suffix}`,
      namespaced,
      skip: skipBase,
      run: async (fixture) => {
        const { relPath } = await pushOne(fixture, "internal");
        assertCount(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const read = migrationReadOf(fixture.second.service)!;
        const ns = namespaced ? fixture.namespace : undefined;
        for (const path of (await treeState(fixture.second.cacheDir)).keys()) {
          const inNs = ns === undefined || path.startsWith(`${ns}/`);
          if (!inNs) continue;
          const nsPath = ns === undefined ? path : path.slice(ns.length + 1);
          const isData = nsPath.startsWith(`${ROOT}/`);
          assertEquals(
            read.isInternalPath(nsPath),
            !isData,
            isData
              ? `pushed data must not be internal: ${nsPath}`
              : `a file the sync created that is not data must be internal: ${nsPath}`,
          );
        }
        assertEquals(read.isInternalPath(relPath), false, "pushed data");
      },
    },
    {
      name: `remote-index-version-changes${suffix}`,
      namespaced,
      skip: skipBase,
      run: async (fixture) => {
        const pushed = await pushOne(fixture, "version");
        assertChanged(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const read = migrationReadOf(fixture.second.service)!;
        const ns = namespaced ? fixture.namespace : undefined;
        const before = (await remoteEntries(read, ns)).get(pushed.relPath)
          ?.object?.version;
        assertExists(before, "the pushed object has a version");
        const readVersion = (await read.localSyncState(nsOptions(fixture)))
          .fileRecord(pushed.relPath)?.readVersion;
        // The same key rewritten with other bytes: its version must move.
        await fixture.first.service.markDirty({
          relPath: pushed.rel,
          ...(ns === undefined ? {} : { namespace: ns }),
        });
        await writeLocal(
          fixture.first.cacheDir,
          pushed.rel,
          sampleBytes("version-rewritten"),
        );
        assertChanged(
          await fixture.first.service.pushChanged(nsOptions(fixture)),
          "first pushChanged() of a rewrite",
        );
        const after = (await remoteEntries(read, ns)).get(pushed.relPath)
          ?.object?.version;
        assertExists(after, "the rewritten object has a version");
        assertEquals(
          after === before,
          false,
          "a rewrite must change the object's version (a generation, never a metageneration)",
        );
        if (readVersion !== undefined) {
          assertEquals(
            readVersion === after,
            false,
            "the version an older download read must no longer match",
          );
        }
      },
    },
    {
      name: `remote-index-reads-the-listing${suffix}`,
      namespaced,
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.replaceRemoteObject
            ? undefined
            : "the fixture cannot replace an object"),
      run: async (fixture) => {
        const pushed = await pushOne(fixture, "listing");
        const read = migrationReadOf(fixture.second.service)!;
        const ns = namespaced ? fixture.namespace : undefined;
        const before = (await remoteEntries(read, ns)).get(pushed.relPath);
        assertExists(before?.object, "the pushed object is listed");
        const other = new Uint8Array([...pushed.bytes, 0x01, 0x02]);
        await fixture.replaceRemoteObject!(before.objectKey, other);
        const after = (await remoteEntries(read, ns)).get(pushed.relPath);
        assertExists(after?.object, "the replaced object is listed");
        assertEquals(
          after.object.size,
          other.length,
          "the object's size must come from the listing, not the index",
        );
        assertEquals(
          after.object.version === before.object.version,
          false,
          "the object's version must come from the listing, not the index",
        );
        const wantsMd5 = fixture.md5 === "content-digest" ||
          (fixture.md5 === undefined && after.object.md5 !== undefined);
        if (wantsMd5) {
          assertEquals(
            after.object.md5,
            digest("md5", other),
            "the object's md5 must come from the listing, not the index",
          );
        }
      },
    },
    {
      name: `local-sync-state-persists${suffix}`,
      namespaced,
      skip: (fixture) =>
        skipBase(fixture) ??
          (fixture.reconnectSecond
            ? undefined
            : "the fixture cannot reconnect a service on the same cache"),
      run: async (fixture) => {
        const { relPath } = await pushOne(fixture, "persists");
        assertChanged(
          await fixture.second.service.pullChanged(nsOptions(fixture)),
          "second pullChanged()",
        );
        const record = (await migrationReadOf(fixture.second.service)!
          .localSyncState(nsOptions(fixture))).fileRecord(relPath);
        assertExists(record, `a pulled file has a record: ${relPath}`);
        const fresh = migrationReadOf(fixture.reconnectSecond!());
        assertExists(fresh, "the reconnected service has the members");
        assertEquals(
          (await fresh.localSyncState(nsOptions(fixture))).fileRecord(relPath),
          record,
          "a new service on the same cache must read the same record",
        );
      },
    },
    ...(namespaced
      ? [{
        name: "remote-index-object-keys-namespaced",
        namespaced: true,
        skip: (fixture: SyncServiceRoundTripFixture) =>
          skipBase(fixture) ??
            (fetchContentOf(fixture.second.service) === undefined
              ? NO_FETCH_CONTENT
              : fixture.putRootKeyObject
              ? undefined
              : "the fixture cannot place a root-key object"),
        run: async (fixture: SyncServiceRoundTripFixture) => {
          const ns = fixture.namespace!;
          const moved = await pushOne(fixture, "keys-moved");
          const rootRel = `${ROOT}/keys-root/raw`;
          const rootBytes = sampleBytes("keys-root");
          await fixture.putRootKeyObject!(ns, rootRel, rootBytes);
          const entries = await remoteEntries(
            migrationReadOf(fixture.second.service)!,
            ns,
          );
          const fetch = fetchContentOf(fixture.second.service)!;
          const movedEntry = entries.get(moved.relPath);
          assertExists(movedEntry, "the moved entry is reported");
          assertEquals(
            await fetch(movedEntry.objectKey, { namespace: ns }),
            moved.bytes,
            "a moved object is fetched by its key with the namespace option",
          );
          const rootEntry = entries.get(rootRel);
          assertExists(rootEntry, "the root-key entry is reported");
          assertEquals(
            rootEntry.objectKey,
            rootRel,
            "a namespace's root-key entry reports its root key",
          );
          assertEquals(
            await fetch(rootEntry.objectKey),
            rootBytes,
            "a root-key object is fetched by its key without the namespace option",
          );
        },
      }]
      : []),
  ];
}

/** The remote-index cases that run again on a monolith index. */
const MONOLITH_CASES = new Set([
  "remote-index-matches-push",
  "remote-index-reports-missing-object",
  "control-plane-candidates-not-merged",
]);

/**
 * Asserts that a DatastoreSyncService moves files between two caches on one
 * backend the way swamp core relies on, following the `markDirty` contract.
 *
 * Each case calls `factory` for a fresh backend, pulls on both instances,
 * then runs:
 *
 * - `round-trip`: a path-marked file pushed by `first` pulls on `second`
 *   with identical bytes.
 * - `push-deletes`: a marked path that is absent on disk deletes the remote
 *   file.
 * - `pull-deletes`: a pull removes a local file the remote deleted. Skipped
 *   unless `expectPullDeletes` is set.
 * - `bulk-mark`: a bare `markDirty()` pushes every changed file.
 * - `failed-push-retry`: a push that fails leaves the path dirty and the next
 *   push uploads it. Skipped when the fixture has no `failNextPush`.
 * - `two-phase`: `preparePush` publishes nothing and keeps the path dirty;
 *   `commitPush` publishes and clears dirty state; committing what a clean
 *   cache prepares changes nothing. Skipped without `preparePush` and
 *   `commitPush`.
 * - `pull-nothing-new`: a pull with nothing new returns 0 or void and leaves
 *   local bytes and mtimes alone.
 * - `forward-slash-paths`: a forward-slash `relPath` lands at the native path.
 * - `fetch-content`: `fetchContent` returns the remote's bytes and `null` for
 *   a missing file, rejects a `..` or absolute path, writes nothing into the
 *   cache, leaves
 *   a differing local file alone and keeps its pending push. Skipped when
 *   `second.service` has no `fetchContent`.
 * - `fetch-content-error`: a `fetchContent` that cannot read the remote
 *   rejects, never resolving to `null`. Skipped without `fetchContent`, and
 *   when the fixture has no `failNextFetch`.
 * - `fetch-content-namespace`: a cache-relative path that starts with the
 *   namespace is read without the namespace being added again. This case
 *   passes the fixture's `namespace` to every call, its warm-up pulls
 *   included, since a service may bind the namespace of its first pull.
 *   Skipped without `fetchContent`, and unless the fixture names a
 *   `namespace`. It has only been run against `createInMemoryRemote`, which
 *   binds a namespace as the S3 and GCS datastores do but stores a
 *   namespaced path as a plain key.
 * - `mark-between-prepare-and-commit`: a path marked and written after
 *   `preparePush` stays dirty through `commitPush`, and the next push sends
 *   it. Skipped without `preparePush` and `commitPush`.
 * - `remark-between-prepare-and-commit`: a path the prepare handled, marked
 *   and rewritten again before `commitPush`, stays dirty, and the next push
 *   sends its new bytes. Skipped without `preparePush` and `commitPush`.
 * - `bulk-between-prepare-and-commit`: a bare `markDirty()` after
 *   `preparePush` stays set through `commitPush`, and the next push sends a
 *   file written after it. Skipped without `preparePush` and `commitPush`.
 * - `vanish-during-walk`: a push of a marked directory holding an entry it
 *   cannot stat (a dangling symlink, as a file removed mid-walk would be)
 *   still sends the directory's changes and deletes none of its other files
 *   remotely. Skipped on Windows.
 * - `clear-dirty`: `clearDirty` drops a directory mark, so the next push
 *   neither deletes a peer's file under it nor sends anything, and a mark
 *   made after it is still pushed. Skipped when `first.service` has no
 *   `clearDirty`.
 * - `repair-unpushed`: a file written into the cache without a mark, which
 *   no push sends, is reported by a `repairUnpushedFiles` dry run and
 *   uploaded by a real run. Skipped, like the five cases below, when
 *   `first.service` has no `repairUnpushedFiles`.
 * - `repair-unpushed-keeps-pending`: a recorded delete is reported as
 *   pending, survives the repair, and is applied by the next push.
 * - `repair-unpushed-keeps-fingerprint`: after a real repair, the next pull
 *   still receives a peer's commit made before it.
 * - `repair-unpushed-classifies`: against the last sync, a local edit is
 *   `locallyModified` (also when a peer changed the file too), a stale copy
 *   is not, files a peer changed count as `remoteMovedOn`, and a file a peer
 *   deleted is neither reported nor brought back. A real run uploads none
 *   of them.
 * - `repair-unpushed-peer-deleted`: an edited copy a pull kept after a peer
 *   deleted its key is `peerDeleted`, not unpushed, and is never uploaded.
 * - `repair-unpushed-already-present`: a local file whose key a peer pushed
 *   with other bytes is `alreadyPresent`, and the peer's bytes stay.
 *
 * Counts may be void ("unknown") everywhere. A failing case rejects with an
 * error naming it; skipped cases are returned so callers can assert on them.
 *
 * Experimental: like `createInMemoryRemote`, the defaults (such as skipping
 * `pull-deletes`) follow what the S3 and GCS datastore extensions do today
 * and may change as those extensions change. New cases may be added, and some
 * may skip, so assert on the cases you rely on rather than on the exact
 * skipped list.
 *
 * ```typescript
 * import { assert } from "@std/assert";
 * import { assertSyncServiceRoundTripConformance } from "@swamp-club/swamp-testing";
 *
 * Deno.test("s3 sync service round-trips", async () => {
 *   const result = await assertSyncServiceRoundTripConformance(async () => {
 *     const bucket = await createTestBucket();
 *     const firstCache = await Deno.makeTempDir();
 *     const secondCache = await Deno.makeTempDir();
 *     return {
 *       first: { service: syncFor(bucket, firstCache), cacheDir: firstCache },
 *       second: { service: syncFor(bucket, secondCache), cacheDir: secondCache },
 *       failNextPush: () => bucket.failNextPut(),
 *       cleanup: async () => {
 *         await bucket.destroy();
 *         await Deno.remove(firstCache, { recursive: true });
 *         await Deno.remove(secondCache, { recursive: true });
 *       },
 *     };
 *   });
 *   for (const name of ["round-trip", "push-deletes", "failed-push-retry"]) {
 *     assert(result.passed.includes(name), `${name} did not run`);
 *   }
 *   for (const { name, reason } of result.skipped) {
 *     console.log(`skipped ${name}: ${reason}`);
 *   }
 * });
 * ```
 *
 * @experimental
 */
export async function assertSyncServiceRoundTripConformance(
  factory: SyncServiceRoundTripFactory,
  options?: SyncServiceRoundTripOptions,
): Promise<SyncServiceRoundTripResult> {
  const resolved: SyncServiceRoundTripOptions = {
    expectPullDeletes: options?.expectPullDeletes ?? false,
  };
  const result: SyncServiceRoundTripResult = { passed: [], skipped: [] };
  for (const testCase of ROUND_TRIP_CASES) {
    const optionReason = testCase.skipForOptions?.(resolved);
    if (optionReason !== undefined) {
      result.skipped.push({ name: testCase.name, reason: optionReason });
      continue;
    }
    await runRoundTripCase(testCase, factory, result);
  }
  for (const testCase of ROUND_TRIP_CASES) {
    if (!MONOLITH_CASES.has(testCase.name)) continue;
    const name = `${testCase.name}-monolith`;
    if (options?.monolithFactory === undefined) {
      result.skipped.push({
        name,
        reason: "the fixture offers no monolith index",
      });
      continue;
    }
    await runRoundTripCase(
      { ...testCase, name },
      options.monolithFactory,
      result,
    );
  }
  return result;
}

/** Resolves symlinks so two spellings of one directory compare equal. */
async function canonicalDir(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    // Not created yet, or unreadable: compare the lexical path instead.
    return resolve(path);
  }
}

async function runRoundTripCase(
  testCase: RoundTripCase,
  factory: SyncServiceRoundTripFactory,
  result: SyncServiceRoundTripResult,
): Promise<void> {
  let fixture: SyncServiceRoundTripFixture | undefined;
  let caseError: AssertionError | undefined;
  try {
    fixture = await factory();
    const firstDir = await canonicalDir(fixture.first.cacheDir);
    if (firstDir === await canonicalDir(fixture.second.cacheDir)) {
      throw new AssertionError(
        `first.cacheDir and second.cacheDir must be different directories, but both resolve to ${firstDir}`,
      );
    }
    const reason = testCase.skip?.(fixture);
    if (reason !== undefined) {
      result.skipped.push({ name: testCase.name, reason });
    } else {
      await warmUp(
        fixture,
        testCase.namespaced ? fixture.namespace : undefined,
      );
      await testCase.run(fixture);
      result.passed.push(testCase.name);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    caseError = new AssertionError(
      `sync round-trip case "${testCase.name}" failed: ${detail}`,
      { cause: error },
    );
  }
  if (fixture !== undefined) {
    try {
      await fixture.cleanup();
    } catch (cleanupError) {
      if (caseError === undefined) {
        const cleanupDetail = cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError);
        throw new AssertionError(
          `sync round-trip case "${testCase.name}" failed: cleanup failed: ${cleanupDetail}`,
          { cause: cleanupError },
        );
      }
      // Keep the case failure primary; a cleanup error must not hide it.
      const cleanupDetail = cleanupError instanceof Error
        ? cleanupError.message
        : String(cleanupError);
      throw new AssertionError(
        `${caseError.message} (cleanup also failed: ${cleanupDetail})`,
        { cause: new AggregateError([caseError, cleanupError]) },
      );
    }
  }
  if (caseError !== undefined) throw caseError;
}
