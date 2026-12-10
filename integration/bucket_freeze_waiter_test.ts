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

import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import { holdBucketFreeze } from "../src/infrastructure/datastore_v3/migration/bucket_freeze.ts";
import {
  flushDatastoreSyncNamed,
  registerDatastoreSyncNamed,
} from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { guardV2Pushes } from "../src/infrastructure/persistence/v2_push_format_guard.ts";
import {
  getSwampLogger,
  initializeLogging,
} from "../src/infrastructure/logging/logger.ts";
import { flushTwoPhasePush } from "../src/cli/repo_context.ts";

await initializeLogging({});

/** a v2 bucket: a FileLock for its locks and an in-memory `_control/` */
function bucket(root: string) {
  const records = new Map<string, Uint8Array>();
  const store = {
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
  let pushes = 0;
  const service = {
    pullChanged: () => Promise.resolve(0),
    pushChanged: () => {
      pushes++;
      return Promise.resolve(1);
    },
  };
  const unused = () => {
    throw new Error("unused");
  };
  const raw = {
    createLock: (_path: string, options?: Record<string, unknown>) =>
      new FileLock(root, { ...options, sameHostPidCheck: false }),
    createSyncService: () => service,
    datastoreControlPlaneStore: () => store,
    datastoreWideLease: true,
    storage: unused,
    replicaTarget: unused,
    replicaPaths: unused,
  } as unknown as DatastoreProvider;
  return { raw, store, pushes: () => pushes };
}

Deno.test({
  name:
    "bucket freeze: a v2 run that passed its format check, then waited on the global lock through a migration, refuses its push once the datastore has moved (swamp-club#5506)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "swamp-freeze-waiter-" });
    const { raw, store, pushes } = bucket(root);
    const key = `freeze-waiter-${crypto.randomUUID()}`;
    try {
      const freeze = await holdBucketFreeze({
        provider: raw,
        datastorePath: root,
        markerStore: store,
        heartbeatStores: [store],
        modelLockKeys: [],
        datastoreType: "@swamp/s3-datastore",
        extension: { version: "2026.10.16.5" },
        writtenBy: "test",
        host: "h",
        scanProcesses: () => Promise.resolve([]),
      });
      // the waiter's own process: its provider is core's guarded one
      const provider = guardV2Pushes(raw);
      const lock = provider.createLock(root, {
        lockKey: ".datastore.lock",
        maxWaitMs: 30_000,
        retryIntervalMs: 50,
      });
      let registered = false;
      const waiting = registerDatastoreSyncNamed(key, {
        lock,
        service: provider.createSyncService!(root, root),
        label: "v2 bucket",
      }).then(() => {
        registered = true;
      });
      await freeze.release({ marker: "moved", movedTo: "s3://new/prefix" });
      await waiting;
      assertEquals(registered, true);
      await assertRejects(() => flushDatastoreSyncNamed(key));
      assertEquals(pushes(), 0);
      await waitFor(
        async () => (await lock.inspect()) === null,
        "the waiter to release the lock",
      );
    } finally {
      await flushDatastoreSyncNamed(key).catch(() => {});
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name:
    "bucket freeze: a two-phase push that prepared before the freeze, then waited on the global lock through it, refuses its commit under the lock once the datastore has moved (swamp-club#5506)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "swamp-freeze-two-phase-" });
    const { raw: base, store } = bucket(root);
    let prepared = 0;
    let committed = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => openGate = resolve);
    let preparing: () => void = () => {};
    const inPrepare = new Promise<void>((resolve) => preparing = resolve);
    const service = {
      pullChanged: () => Promise.resolve(0),
      pushChanged: () => Promise.resolve(0),
      preparePush: async () => {
        preparing();
        await gate;
        prepared++;
        return { entries: [] };
      },
      commitPush: () => {
        committed++;
        return Promise.resolve(1);
      },
    };
    const raw = new Proxy(base, {
      get: (target, property) =>
        property === "createSyncService"
          ? () => service
          : Reflect.get(target, property, target),
    }) as DatastoreProvider;
    const provider = guardV2Pushes(raw);
    try {
      const push = flushTwoPhasePush(
        provider,
        provider.createSyncService!(root, root),
        {
          type: "@swamp/s3-datastore",
          config: {},
          datastorePath: root,
          cachePath: root,
        } as never,
        undefined,
        [],
        undefined,
        undefined,
        getSwampLogger(["test"]),
        () => {},
      );
      // settled here: the push can refuse before the freeze's release returns
      const pushing = push.then(() => undefined, (error: unknown) => error);
      // its marker check passed before the freeze existed
      await inPrepare;
      const freeze = await holdBucketFreeze({
        provider: raw,
        datastorePath: root,
        markerStore: store,
        heartbeatStores: [store],
        modelLockKeys: [],
        datastoreType: "@swamp/s3-datastore",
        extension: { version: "2026.10.16.5" },
        writtenBy: "test",
        host: "h",
        scanProcesses: () => Promise.resolve([]),
      });
      openGate();
      await freeze.release({ marker: "moved", movedTo: "s3://new/prefix" });
      assertInstanceOf(await pushing, Error);
      assertEquals(prepared, 1);
      assertEquals(committed, 0);
    } finally {
      openGate();
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
});
