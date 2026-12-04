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

import { assert, assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  clearServeUnreachableLatches,
  ServeDatastoreClient,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { ServeLock } from "../src/infrastructure/datastore_v3/serve_lock.ts";
import { ControlPlaneCommandLeaseTtlStore } from "../src/infrastructure/datastore_v3/control_plane_lease_store.ts";
import { DatastoreLockLeases } from "../src/serve/datastore_locks.ts";
import {
  call,
  modelKey,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

// scaled down from a 10 s lease so the hold runs in seconds, not tens
const TTL_MS = 2_000;
const HOLD_AHEAD_MS = 1_850;

Deno.test({
  name:
    "serve lock: a member granted a contended lock after serve held its request most of a lease keeps the lease through its first renewal",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      writer(),
      async (server) => {
        const origin = new URL(server.url).origin;
        const renewals: string[] = [];
        const member = () =>
          new ServeDatastoreClient({
            baseUrl: origin,
            token: "alice-token",
            fetch: (input, init) => {
              const url = new URL(
                input instanceof Request ? input.url : input,
              );
              if (
                /\/locks\/[^/]+$/.test(url.pathname) && init?.method === "PUT"
              ) {
                renewals.push(url.pathname);
              }
              return fetch(input, init);
            },
          });
        const first = member();
        const second = member();
        const lost: Error[] = [];
        const lockOf = (client: ServeDatastoreClient) =>
          new ServeLock({
            client: () => client,
            lockKey: modelKey(server),
            ttlMs: TTL_MS,
            maxWaitMs: 30_000,
            retryIntervalMs: 5,
            onLost: (error) => lost.push(error),
          });
        const ahead = lockOf(first);
        const behind = lockOf(second);
        try {
          await ahead.acquire();
          assert(ahead.lease?.fence !== undefined, "a fenced lease");
          const waiting = behind.acquire();
          await new Promise((resolve) => setTimeout(resolve, HOLD_AHEAD_MS));
          await ahead.release();
          await waiting;
          const leaseId = behind.lease?.leaseId;
          assert(leaseId !== undefined, "the waiting member holds the lock");
          await waitFor(
            () => renewals.some((path) => path.endsWith(leaseId)),
            "its first renewal",
          );
          assertEquals(lost, []);
          await behind.release();
        } finally {
          clearServeUnreachableLatches();
          first.close();
          second.close();
        }
      },
      undefined,
      {
        locks: (createLock) =>
          new DatastoreLockLeases({
            createLock,
            minTtlMs: 1_000,
            retryIntervalMs: 5,
          }),
      },
    );
  },
});

function controlPlane() {
  const records = new Map<string, Uint8Array>();
  return {
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve(
        [...records.keys()].filter((key) => key.startsWith(prefix)).sort(),
      ),
  };
}

for (const team of [false, true]) {
  Deno.test({
    name: `serve lock: a command lease's team TTL is granted ${
      team ? "by a serve a team can take over" : "by no serve that runs alone"
    }`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await withServer(
        writer(),
        async (server) => {
          await server.locks.adopt();
          const asked = await call(server, "POST", "locks", "alice-token", {
            lockKey: modelKey(server),
            ttlMs: 30_000,
            teamTtlMs: 10_000,
            fenced: true,
          });
          assertEquals(asked.status, 201, JSON.stringify(asked.json));
          assertEquals(asked.json.ttlMs, team ? 10_000 : 30_000);
        },
        undefined,
        {
          locks: (createLock) =>
            new DatastoreLockLeases({
              createLock,
              retryIntervalMs: 5,
              persistence: {
                store: {
                  save: () => Promise.resolve(),
                  remove: () => Promise.resolve(),
                  adopt: () => Promise.resolve([]),
                },
                leaderFence: () => 1,
              },
              ...(team
                ? {
                  takeoverGrace: {
                    store: new ControlPlaneCommandLeaseTtlStore(
                      controlPlane(),
                    ),
                    leads: () => true,
                    address: "https://serve-a:9090",
                  },
                }
                : {}),
            }),
        },
      );
    },
  });
}
