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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import fc from "fast-check";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import { FileLock } from "../../persistence/file_lock.ts";
import { type FreezeControlPlane, holdBucketFreeze } from "./bucket_freeze.ts";

const MARKER = "datastore-format";

function memoryStore(): FreezeControlPlane & {
  records: Map<string, Uint8Array>;
} {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    get: (key) => Promise.resolve(records.get(key) ?? null),
    put: (key, data) => {
      records.set(key, data);
      return Promise.resolve();
    },
    delete: (key) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
}

function providerAt(root: string): DatastoreProvider {
  const unused = () => {
    throw new Error("unused");
  };
  return {
    createLock: (_path: string, options?: Record<string, unknown>) =>
      new FileLock(root, { ...options, sameHostPidCheck: false }),
    datastoreWideLease: true,
    datastoreControlPlaneStore: unused,
    storage: unused,
    replicaTarget: unused,
    replicaPaths: unused,
  } as unknown as DatastoreProvider;
}

type Op = "assert" | "steal" | "serve";

Deno.test("BucketFreeze: across random steps, a check passes iff the lock is still this hold's and no v2 serve runs, and release leaves the prior marker and no lock of its own (swamp-club#5506)", async () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom<Op>("assert", "steal", "serve"), {
        maxLength: 8,
      }),
      fc.option(
        fc.constantFrom('{"format":2}', '{"format":2,"writtenBy":"x"}'),
        {
          nil: undefined,
        },
      ),
      async (ops, priorText) => {
        const root = await Deno.makeTempDir({ prefix: "swamp-freeze-prop-" });
        const store = memoryStore();
        const prior = priorText === undefined
          ? undefined
          : new TextEncoder().encode(priorText);
        if (prior !== undefined) store.records.set(MARKER, prior);
        let thief: FileLock | undefined;
        try {
          const freeze = await holdBucketFreeze({
            provider: providerAt(root),
            datastorePath: root,
            markerStore: store,
            heartbeatStores: [store],
            modelLockKeys: [],
            datastoreType: "@swamp/s3-datastore",
            extension: { version: "2026.10.16.5" },
            writtenBy: "test",
            host: "h",
            scanProcesses: () => Promise.resolve([]),
            now: () => now,
          });
          let stolen = false;
          let serving = false;
          let failed = false;
          try {
            for (const op of ops) {
              if (op === "steal" && !stolen) {
                thief = new FileLock(root, {
                  lockKey: ".datastore.lock",
                  maxWaitMs: 1_000,
                  retryIntervalMs: 20,
                });
                await thief.forceRelease(freeze.nonce);
                await thief.acquire();
                stolen = true;
              } else if (op === "serve") {
                store.records.set(
                  "heartbeats/s",
                  new TextEncoder().encode(JSON.stringify({
                    instanceId: "s",
                    hostname: "h",
                    pid: 1,
                    startedAt: new Date(now).toISOString(),
                    heartbeatAt: new Date(now).toISOString(),
                  })),
                );
                serving = true;
              } else if (op === "assert") {
                const passed = await freeze.assertHeld("a step").then(
                  () => true,
                  () => false,
                );
                // a check that once failed keeps failing: the hold is gone for good
                assertEquals(passed, !failed && !stolen && !serving);
                if (!passed) failed = true;
              }
            }
          } finally {
            await freeze.release().catch(() => {});
          }
          assertEquals(store.records.get(MARKER), prior);
          const lockLeft = await Deno.stat(join(root, ".datastore.lock")).then(
            () => true,
            () => false,
          );
          assertEquals(lockLeft, stolen);
        } finally {
          await thief?.release();
          await Deno.remove(root, { recursive: true }).catch(() => {});
        }
      },
    ),
    { numRuns: 40 },
  );
});
