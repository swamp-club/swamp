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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { exists, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../../../../packages/testing/in_memory_remote.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../../../domain/datastore/datastore_sync_service.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { v2StoreFixture } from "./v2_store_fixture.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../../../domain/datastore/v3_hosting.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../../domain/datastore/datastore_format.ts";
import { swampPath } from "../../persistence/paths.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { CHECKOUT_IMPORT_SENTINEL } from "../../../domain/datastore/control_plane_carry.ts";
import {
  BUCKET_FREEZE_POINT_FILE,
  type BucketBuilt,
  type BucketCutOverDeps,
  bucketCutOverToBuilt,
  type BucketRevertDeps,
  type BucketSourceIdentity,
  cutOverMigration,
  defaultMigrationVerify,
  MigrationRefusedError,
  type MigrationSetup,
  type MigrationVerify,
  readMigrationRun,
  rehearseBucketMigration,
  revertMigration,
  runDirOf,
} from "./migration_runner.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const MARKER = "_control/datastore-format";
const NS = "team";
const okVerify: MigrationVerify = () =>
  Promise.resolve({ ok: true, mismatches: [] });

interface World extends AsyncDisposable {
  remote: InMemoryRemote;
  setup: MigrationSetup;
  deps: BucketCutOverDeps;
  lockRoot: string;
  markerOf(): { migrating?: { nonce?: string } } | undefined;
}

/** a real v2 store pushed into an in-memory bucket, pulled by a second cache */
async function world(namespace?: string): Promise<World> {
  const root = await Deno.makeTempDir({ prefix: "swamp-bucket-runner-" });
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 1, name: 1, bytes: 50, keep: 10 },
  ]);
  const remote = createInMemoryRemote({ controlPlane: true });
  const writerCache = join(root, "writer");
  const cacheRoot = join(root, "cache");
  const lockRoot = join(root, "locks");
  const repoDir = join(root, "repo");
  for (const dir of [writerCache, cacheRoot, lockRoot, repoDir]) {
    await Deno.mkdir(dir, { recursive: true });
  }
  const nsDir = namespace ? join(writerCache, namespace) : writerCache;
  for await (const entry of walk(join(store.datastoreRoot, "data"))) {
    if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
    const rel = relative(store.datastoreRoot, entry.path);
    await Deno.mkdir(dirname(join(nsDir, rel)), { recursive: true });
    await Deno.copyFile(entry.path, join(nsDir, rel));
  }
  const writer = remote.connect(writerCache);
  const options = namespace ? { namespace } : undefined;
  await writer.markDirty(options);
  await writer.pushChanged(options);
  const reader = remote.connect(cacheRoot);
  await reader.pullChanged(options);
  const markerStore = remote.datastoreControlPlaneStore!();
  const provider = {
    createLock: (_path: string, lockOptions?: Record<string, unknown>) =>
      new FileLock(lockRoot, { ...lockOptions, sameHostPidCheck: false }),
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => markerStore,
    storage: () => {
      throw new Error("unused");
    },
    replicaTarget: () => {
      throw new Error("unused");
    },
    replicaPaths: () => {
      throw new Error("unused");
    },
  } as unknown as DatastoreProvider;
  const setup: MigrationSetup = {
    repoDir,
    v2Root: cacheRoot,
    layout: "bucket",
    targetPath: join(root, "target"),
    runId: "run-1",
  };
  const deps: BucketCutOverDeps = {
    service: reader as unknown as DatastoreSyncService,
    source: {
      kind: "bucket",
      identity: {
        datastoreType: "@swamp/s3-datastore",
        ...(namespace ? { namespace } : {}),
        datastorePath: lockRoot,
        locator: { bucket: "bucket-x", region: "eu-west-1" },
      },
      read: "cache",
      cacheRoot,
    },
    provider,
    datastorePath: lockRoot,
    markerStore,
    extension: {
      name: "@swamp/s3-datastore",
      version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
    },
    writtenBy: "test",
    verify: okVerify,
    scanProcesses: () => Promise.resolve([]),
  };
  return {
    remote,
    setup,
    deps,
    lockRoot,
    markerOf: () => {
      const bytes = remote.controlPlaneRecords().get(MARKER);
      return bytes === undefined
        ? undefined
        : JSON.parse(new TextDecoder().decode(bytes));
    },
    [Symbol.asyncDispose]: async () => {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    },
  };
}

const signal = () => AbortSignal.timeout(120_000);

function revertDeps(
  w: World,
  identity: Partial<BucketSourceIdentity> = {},
): BucketRevertDeps {
  return {
    markerStore: w.deps.markerStore,
    identity: { ...w.deps.source.identity, ...identity },
    provider: w.deps.provider,
    datastorePath: w.deps.datastorePath,
  };
}

const noScan = () => Promise.resolve([]);

/** what a killed cut-over leaves: its marker down, its lock gone */
async function abandon(w: World, built: BucketBuilt): Promise<Uint8Array> {
  const marker = (await w.deps.markerStore.get(DATASTORE_FORMAT_MARKER_KEY))!;
  await built.freeze.release();
  await w.deps.markerStore.put(DATASTORE_FORMAT_MARKER_KEY, marker);
  return marker;
}

async function builtRun(w: World): Promise<BucketBuilt> {
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  return await bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() });
}

Deno.test("rehearseBucketMigration: builds and verifies from the bucket, writes nothing remote, and leaves no scratch", async () => {
  await using w = await world();
  const writes = w.remote.writeCount();
  const report = await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  assertEquals(report.refusals, []);
  assert(report.versions > 0);
  assert(report.bucketRead.trustedByVersion > 0);
  assertEquals(w.remote.writeCount(), writes);
  assertEquals(w.markerOf(), undefined);
  const runDir = runDirOf(w.setup.repoDir, w.setup.runId);
  assertEquals(await exists(join(runDir, "scratch")), false);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.source?.kind,
    "bucket",
  );
});

Deno.test("bucketCutOverToBuilt: under the freeze, reads with its nonce, builds, records the freeze point and returns with the freeze held", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const filesBefore = new Map(w.remote.files());
  const controlBefore = new Set(w.remote.controlPlaneRecords().keys());
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  try {
    assertEquals(w.markerOf()?.migrating?.nonce, built.freeze.nonce);
    const run = await readMigrationRun(w.setup.repoDir, "run-1");
    assertEquals(run?.state, "built");
    assertEquals(run?.bucket?.nonce, built.freeze.nonce);
    assert(
      await exists(
        join(runDirOf(w.setup.repoDir, "run-1"), BUCKET_FREEZE_POINT_FILE),
      ),
    );
    assertEquals(built.freezePoint.mode, "authoritative");
    assertEquals(
      new Map(w.remote.files()),
      filesBefore,
      "the bucket's data and index are untouched",
    );
    assertEquals(
      [...w.remote.controlPlaneRecords().keys()].filter((k) =>
        !controlBefore.has(k)
      ),
      [MARKER],
      "the only control-plane write is the migration marker",
    );
    assertEquals(
      await exists(join(runDirOf(w.setup.repoDir, "run-1"), "cutover-scratch")),
      false,
    );
  } finally {
    await built.freeze.release();
  }
  assertEquals(w.markerOf(), undefined, "release reopens v2");
});

Deno.test("bucketCutOverToBuilt: a reader that drops the nonce refuses under the marker, and v2 reopens with the run rehearsed", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const service = w.deps.service;
  const deps: BucketCutOverDeps = {
    ...w.deps,
    service: {
      ...service,
      readRemoteIndex: (options) =>
        service.readRemoteIndex!({ ...options, migrationNonce: undefined }),
    },
  };
  await assertRejects(() =>
    bucketCutOverToBuilt(w.setup, deps, { signal: signal() })
  );
  assertEquals(w.markerOf(), undefined);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "rehearsed",
  );
});

Deno.test("bucketCutOverToBuilt: a lock lost during the build refuses with nothing built", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const deps: BucketCutOverDeps = {
    ...w.deps,
    verify: async () => {
      // another process takes the lock over, as a stale-lock waiter would
      for await (const entry of walk(w.lockRoot)) {
        if (entry.isFile) await Deno.remove(entry.path);
      }
      return { ok: true, mismatches: [] };
    },
  };
  await assertRejects(() =>
    bucketCutOverToBuilt(w.setup, deps, { signal: signal() })
  );
  assert((await readMigrationRun(w.setup.repoDir, "run-1"))?.state !== "built");
});

Deno.test("bucketCutOverToBuilt: a namespaced v2 serve's fresh heartbeat refuses the freeze", async () => {
  await using w = await world(NS);
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  w.remote.seedControlPlane(
    "heartbeats/serve-1",
    encode(JSON.stringify({ heartbeatAt: new Date().toISOString() })),
    { namespace: NS },
  );
  await assertRejects(
    () => bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() }),
    Error,
    "A v2 serve is running",
  );
  assertEquals(w.markerOf(), undefined);
});

Deno.test("rehearseBucketMigration: a run frozen or built is not rehearsed over", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  try {
    await assertRejects(
      () =>
        rehearseBucketMigration(w.setup, w.deps, {
          signal: signal(),
          verify: okVerify,
        }),
      Error,
      "revert it first",
    );
  } finally {
    await built.freeze.release();
  }
});

Deno.test("revertMigration: a built bucket run reverts on the bucket it froze, and refuses the same type pointed at another bucket", async () => {
  await using w = await world();
  await abandon(w, await builtRun(w));
  await assertRejects(
    () =>
      revertMigration(w.setup.repoDir, "run-1", {
        scan: noScan,
        bucket: revertDeps(w, {
          locator: { bucket: "bucket-y", region: "eu-west-1" },
        }),
      }),
    Error,
    "point it back at the frozen datastore",
  );
  assert(w.markerOf()?.migrating !== undefined);
  await revertMigration(w.setup.repoDir, "run-1", {
    scan: noScan,
    bucket: revertDeps(w),
  });
  assertEquals(w.markerOf(), undefined);
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "reverted",
  );
});

Deno.test("revertMigration: a config that names no bucket refuses", async () => {
  await using w = await world();
  await abandon(w, await builtRun(w));
  await assertRejects(
    () =>
      revertMigration(w.setup.repoDir, "run-1", {
        scan: noScan,
        bucket: revertDeps(w, { locator: undefined }),
      }),
    Error,
    "names no place",
  );
});

Deno.test("revertMigration: a bucket run whose freeze is still held refuses", async () => {
  await using w = await world();
  const built = await builtRun(w);
  try {
    await assertRejects(
      () =>
        revertMigration(w.setup.repoDir, "run-1", {
          scan: noScan,
          bucket: revertDeps(w),
        }),
      Error,
      "still running in another process",
    );
    assertEquals(w.markerOf()?.migrating?.nonce, built.freeze.nonce);
  } finally {
    await built.freeze.release();
  }
});

Deno.test("revertMigration: another swamp process refuses a bucket revert", async () => {
  await using w = await world();
  await abandon(w, await builtRun(w));
  await assertRejects(
    () =>
      revertMigration(w.setup.repoDir, "run-1", {
        scan: () =>
          Promise.resolve([{ pid: 4242, command: "swamp serve" }] as never),
        bucket: revertDeps(w),
      }),
    Error,
    "Other swamp processes are running",
  );
});

for (
  const [what, marker, refusal] of [
    [
      "a moved marker",
      {
        format: 2,
        minReaderFormat: 1000,
        movedTo: "s3://elsewhere",
        nonce: "",
      },
      "can't undo a switch",
    ],
    [
      "another run's migration marker",
      { format: 2, minReaderFormat: 1000, migrating: { nonce: "another" } },
      "belongs to another run",
    ],
    ["a marker the run neither replaced nor wrote", { format: 3 }, "neither"],
    ["a marker that is not JSON", "{not json", "not valid JSON"],
  ] as const
) {
  Deno.test(`revertMigration: ${what} refuses, and the run stays unreverted`, async () => {
    await using w = await world();
    const built = await builtRun(w);
    const nonce = built.freeze.nonce;
    await abandon(w, built);
    const bytes = typeof marker === "string" ? marker : JSON.stringify(
      "movedTo" in marker ? { ...marker, nonce } : marker,
    );
    await w.deps.markerStore.put(DATASTORE_FORMAT_MARKER_KEY, encode(bytes));
    await assertRejects(
      () =>
        revertMigration(w.setup.repoDir, "run-1", {
          scan: noScan,
          bucket: revertDeps(w),
        }),
      Error,
      refusal,
    );
    assertEquals(
      new TextDecoder().decode(w.remote.controlPlaneRecords().get(MARKER)),
      bytes,
    );
    assertEquals(
      (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
      "built",
    );
  });
}

for (
  const [what, version] of [
    ["an older extension", "2026.12.08.1"],
    ["an extension of unknown version", undefined],
    ["an extension whose version is not CalVer", "latest"],
  ] as const
) {
  Deno.test(`bucketCutOverToBuilt: ${what} refuses before the freeze`, async () => {
    await using w = await world();
    await rehearseBucketMigration(w.setup, w.deps, {
      signal: signal(),
      verify: okVerify,
    });
    await assertRejects(
      () =>
        bucketCutOverToBuilt(w.setup, {
          ...w.deps,
          extension: { name: "@swamp/s3-datastore", version } as never,
        }, { signal: signal() }),
      Error,
      "or later",
    );
    assertEquals(w.markerOf(), undefined);
  });
}

Deno.test("revertMigration: a bucket run puts back the exact marker the freeze replaced", async () => {
  await using w = await world();
  const prior = encode('{"format":2,"writtenBy":"swamp 2026.11.30.1"}');
  w.remote.seedControlPlane("datastore-format", prior);
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  await abandon(
    w,
    await bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() }),
  );
  assert(w.markerOf()?.migrating !== undefined);
  await revertMigration(w.setup.repoDir, "run-1", {
    scan: noScan,
    bucket: revertDeps(w),
  });
  assertEquals(w.remote.controlPlaneRecords().get(MARKER), prior);
});

Deno.test("bucketCutOverToBuilt: a freeze that fails to write its marker leaves the run rehearsed, to rehearse again", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const store = w.deps.markerStore;
  const failing: BucketCutOverDeps = {
    ...w.deps,
    markerStore: {
      get: (key) => store.get(key),
      list: (prefix) => store.list(prefix),
      delete: (key) => store.delete(key),
      put: (key, bytes) =>
        key === DATASTORE_FORMAT_MARKER_KEY
          ? Promise.reject(new Error("the bucket refused the write"))
          : store.put(key, bytes),
    },
  };
  await assertRejects(
    () => bucketCutOverToBuilt(w.setup, failing, { signal: signal() }),
    Error,
    "refused the write",
  );
  const run = await readMigrationRun(w.setup.repoDir, "run-1");
  assertEquals(run?.state, "rehearsed");
  assertEquals(run?.bucket, undefined);
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
});

Deno.test("cutOverMigration: a bucket source is refused, since its cut-over goes through bucketCutOver", async () => {
  await using w = await world();
  await assertRejects(
    () =>
      cutOverMigration({ ...w.setup, source: w.deps.source }, {
        signal: signal(),
      }),
    Error,
    "bucketCutOver",
  );
});

Deno.test("rehearseBucketMigration and bucketCutOverToBuilt: report v2's orphans in damage.json and their reports, writing nothing remote (swamp-club#5566)", async () => {
  await using w = await world();
  w.remote.storeObject("outputs/stray.yaml", new Uint8Array(7));
  const writes = w.remote.writeCount();
  const rehearsal = await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const expected = {
    checked: true,
    groups: [{ prefix: "outputs", count: 1, bytes: 7 }],
  };
  assertEquals(rehearsal.damage.orphans, expected);
  assertEquals(rehearsal.damage.indexDisagreements, []);
  assertEquals(w.remote.writeCount(), writes);
  const damageFile = join(runDirOf(w.setup.repoDir, "run-1"), "damage.json");
  assertEquals(
    JSON.parse(await Deno.readTextFile(damageFile)).orphans,
    expected,
  );
  await Deno.remove(damageFile);
  const built = await bucketCutOverToBuilt(w.setup, w.deps, {
    signal: signal(),
  });
  try {
    assertEquals(built.damage.orphans, expected);
    assertEquals(
      JSON.parse(await Deno.readTextFile(damageFile)).orphans,
      expected,
    );
    assert(w.remote.files().has("outputs/stray.yaml") === false);
  } finally {
    await built.freeze.release();
  }
});

Deno.test("bucketCutOverToBuilt: another publisher's extension, of unknown version, is not held to swamp's own release floor", async () => {
  await using w = await world();
  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  const built = await bucketCutOverToBuilt(w.setup, {
    ...w.deps,
    extension: { name: "@keeb/mongodb-datastore" },
  }, { signal: signal() });
  try {
    assertEquals(w.markerOf()?.migrating?.nonce, built.freeze.nonce);
  } finally {
    await built.freeze.release();
  }
});

const refusingVerify: MigrationVerify = () =>
  Promise.resolve({ ok: false, mismatches: ["x: differs"] });

Deno.test("rehearseBucketMigration: a refused rehearsal leaves the run refused, it can be rehearsed again, and the cut-over refuses it before freezing", async () => {
  await using w = await world();
  await assertRejects(
    () =>
      rehearseBucketMigration(w.setup, w.deps, {
        signal: signal(),
        verify: refusingVerify,
      }),
    MigrationRefusedError,
    "x: differs",
  );
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "refused",
  );
  await assertRejects(
    () => bucketCutOverToBuilt(w.setup, w.deps, { signal: signal() }),
    MigrationRefusedError,
    "last rehearsal was refused",
  );
  assertEquals(w.markerOf(), undefined);

  await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: okVerify,
  });
  assertEquals(
    (await readMigrationRun(w.setup.repoDir, "run-1"))?.state,
    "rehearsed",
  );
});

Deno.test("rehearseBucketMigration: a model whose every metadata object is gone from the bucket refuses the rehearsal, naming each version", async () => {
  await using w = await world();
  const modelId = "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
  const lost = [...w.remote.files().keys()].filter((key) =>
    key.includes(modelId) && key.endsWith("metadata.yaml")
  );
  assert(lost.length > 0);
  for (const key of lost) {
    w.remote.removeObject(key);
    await Deno.remove(join(w.setup.v2Root, key));
  }
  // the real verifier: it is the one that must notice the lost versions
  const refused = await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
  }).catch((error) => error);
  assert(refused instanceof MigrationRefusedError, Deno.inspect(refused));
  const named = refused.details.filter((d) =>
    d.startsWith("v2_enumeration:") && d.includes(modelId)
  );
  assertEquals(named.length, lost.length, refused.message);
});

Deno.test("rehearseBucketMigration: the import sentinel datastore setup leaves, in the checkout's control plane or the bucket's, stays local and verifies (swamp-club#5835)", async () => {
  await using w = await world();
  const sentinel = encode(JSON.stringify({ target: "bucket-x", at: "now" }));
  const checkout = new FileSystemControlPlaneStore(swampPath(w.setup.repoDir));
  await checkout.put(CHECKOUT_IMPORT_SENTINEL, sentinel);
  await checkout.put("token-secrets/encryption-key", encode("key"));
  await w.deps.markerStore.put(CHECKOUT_IMPORT_SENTINEL, sentinel);
  const report = await rehearseBucketMigration(w.setup, w.deps, {
    signal: signal(),
    verify: defaultMigrationVerify,
  });
  assertEquals(report.refusals, []);
  const manifest = await Deno.readTextFile(
    join(runDirOf(w.setup.repoDir, w.setup.runId), "rehearsal.jsonl"),
  );
  const entry = manifest.split("\n").filter((l) => l !== "")
    .map((l) => JSON.parse(l))
    .find((e) => e.path === `_control/${CHECKOUT_IMPORT_SENTINEL}`);
  assertEquals(entry?.excluded?.reason, "always_local");
});

Deno.test("rehearseBucketMigration: a full read sends a lost object this cache still holds to a restore, and one lost everywhere to the doctor repair (swamp-club#5867)", async () => {
  for (const namespace of [undefined, NS]) {
    await using w = await world(namespace);
    const deps: BucketCutOverDeps = {
      ...w.deps,
      source: { ...w.deps.source, read: "full-read" },
    };
    const metadataOf = (modelId: string) =>
      [...w.remote.files().keys()].filter((key) =>
        key.includes(modelId) && key.endsWith("metadata.yaml")
      );
    const held = metadataOf("5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e");
    const gone = [...w.remote.files().keys()].filter((key) =>
      key.endsWith("metadata.yaml") && !held.includes(key)
    );
    assert(held.length > 0 && gone.length > 0);
    for (const key of held) w.remote.removeObject(key);
    for (const key of gone) {
      w.remote.removeObject(key);
      // a namespaced key is the namespace's cache path under the cache root
      await Deno.remove(join(deps.source.cacheRoot!, key));
    }
    const refused = await rehearseBucketMigration(w.setup, deps, {
      signal: signal(),
    }).catch((error) => error);
    assert(refused instanceof MigrationRefusedError, Deno.inspect(refused));
    assertStringIncludes(refused.message, "swamp doctor datastores --repair");
    assertStringIncludes(refused.message, "restore them to the bucket");
    const listed: { path?: string; repair?: string }[] = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(w.setup.repoDir, w.setup.runId), "mismatches.json"),
      ),
    ).mismatches;
    const relOf = (key: string) =>
      namespace === undefined ? key : key.slice(namespace.length + 1);
    const tagOf = (key: string) =>
      listed.find((m) => m.path === relOf(key))?.repair;
    for (const key of held) {
      assertEquals(tagOf(key), "restore_from_cache", JSON.stringify(listed));
    }
    for (const key of gone) {
      assertEquals(tagOf(key), "v2_index_damage", JSON.stringify(listed));
    }
  }
});

Deno.test("rehearseBucketMigration: a full read whose every lost object this cache holds names no doctor repair (swamp-club#5867)", async () => {
  await using w = await world();
  const deps: BucketCutOverDeps = {
    ...w.deps,
    source: { ...w.deps.source, read: "full-read" },
  };
  for (
    const key of [...w.remote.files().keys()].filter((k) =>
      k.endsWith("metadata.yaml")
    )
  ) {
    w.remote.removeObject(key);
  }
  const refused = await rehearseBucketMigration(w.setup, deps, {
    signal: signal(),
  }).catch((error) => error);
  assert(refused instanceof MigrationRefusedError, Deno.inspect(refused));
  assertStringIncludes(refused.message, "restore them to the bucket");
  assert(
    !refused.message.includes("doctor datastores --repair' repairs"),
    refused.message,
  );
});
