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
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import {
  DatastoreMovedOrMigratingError,
  guardV2Pushes,
} from "./v2_push_format_guard.ts";

/** a sync service as an extension writes one, with private state */
class FakeService {
  #pushes = 0;
  pullChanged() {
    return Promise.resolve(0);
  }
  pushChanged() {
    this.#pushes++;
    return Promise.resolve(1);
  }
  get pushes() {
    return this.#pushes;
  }
}

function providerWith(marker: () => Promise<Uint8Array | null>) {
  const service = new FakeService();
  const provider = {
    createLock: () => {
      throw new Error("unused");
    },
    createSyncService: () => service,
    datastoreControlPlaneStore: () => ({
      get: () => marker(),
    }),
  } as unknown as DatastoreProvider;
  return { provider: guardV2Pushes(provider), service };
}

const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

Deno.test("guardV2Pushes: a push reads the marker afresh, refusing a migrating or moved datastore or one past this swamp's formats, and writes nothing (swamp-club#5506)", async () => {
  for (
    const marker of [
      { format: 2, minReaderFormat: 1000, migrating: { nonce: "n" } },
      { format: 2, minReaderFormat: 1000, movedTo: "s3://new", nonce: "n" },
      { format: 2, minReaderFormat: 1000 },
    ]
  ) {
    const { provider, service } = providerWith(() =>
      Promise.resolve(bytes(marker))
    );
    const sync = provider.createSyncService!("/repo", "/cache");
    await assertRejects(
      () => sync.pushChanged(),
      DatastoreMovedOrMigratingError,
    );
    assertEquals(service.pushes, 0, JSON.stringify(marker));
  }
});

Deno.test("guardV2Pushes: an absent, format 2 or v3 marker pushes, and a marker that can't be read pushes as the format guard would (swamp-club#5506)", async () => {
  for (
    const read of [
      () => Promise.resolve(null),
      () => Promise.resolve(bytes({ format: 2 })),
      () => Promise.resolve(bytes({ format: 3 })),
      () => Promise.reject(new Error("timed out")),
    ]
  ) {
    const { provider, service } = providerWith(read);
    const sync = provider.createSyncService!("/repo", "/cache");
    assertEquals(await sync.pushChanged(), 1);
    assertEquals(service.pushes, 1);
    // every other member reaches the extension's own object
    assertEquals(await sync.pullChanged(), 0);
  }
});

Deno.test("guardV2Pushes: the same service is wrapped once, so a check that a provider shares one service still holds (swamp-club#5506)", () => {
  const { provider } = providerWith(() => Promise.resolve(null));
  assertStrictEquals(
    provider.createSyncService!("/repo", "/cache"),
    provider.createSyncService!("/repo", "/cache"),
  );
});

Deno.test("guardV2Pushes: every sync-service method that writes the remote re-reads the marker, reads and the control plane's reads do not, and a method the extension lacks stays absent (swamp-club#5506)", async () => {
  const calls: string[] = [];
  const method = (name: string) => () => {
    calls.push(name);
    return Promise.resolve(undefined);
  };
  const writes = [
    "pushChanged",
    "preparePush",
    "commitPush",
    "exportCatalog",
    "repairNamespaceContamination",
    "repairUnpushedFiles",
    "migrateMonolithToShards",
  ];
  const reads = [
    "pullChanged",
    "previewPush",
    "readRemoteIndex",
    "fetchContent",
  ];
  const service: Record<string, unknown> = {};
  for (const name of [...writes, ...reads]) service[name] = method(name);
  service.controlPlaneStore = () => ({
    get: method("cp.get"),
    list: method("cp.list"),
    put: method("cp.put"),
    putIfAbsent: method("cp.putIfAbsent"),
    delete: method("cp.delete"),
  });
  const provider = guardV2Pushes({
    createLock: () => {
      throw new Error("unused");
    },
    createSyncService: () => service,
    datastoreControlPlaneStore: () => ({
      get: () => Promise.resolve(bytes({ format: 2, movedTo: "s3://new" })),
    }),
  } as unknown as DatastoreProvider);
  const sync = provider.createSyncService!(
    "/repo",
    "/cache",
  ) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const name of writes) {
    await assertRejects(
      () => sync[name](),
      DatastoreMovedOrMigratingError,
      undefined,
      name,
    );
  }
  for (const name of reads) await sync[name]();
  const plane = (sync.controlPlaneStore as unknown as () => Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >)();
  await plane.get("k");
  await plane.list("p");
  for (const name of ["put", "putIfAbsent", "delete"]) {
    await assertRejects(
      () => plane[name]("k", new Uint8Array()),
      DatastoreMovedOrMigratingError,
    );
  }
  assertEquals(calls, [...reads, "cp.get", "cp.list"]);
  assertEquals(
    (provider.createSyncService!("/repo", "/cache") as unknown as Record<
      string,
      unknown
    >)
      .hydrateFile,
    undefined,
  );
});

function serviceWithState(given: {
  dirty: boolean;
  dirtyPaths: string[];
  dirtyPathsOverflowed: boolean;
  peerDeleted?: string[];
  dataKeyMigrated?: boolean;
}) {
  const state = { peerDeleted: [], ...given };
  let reads = 0;
  let pushes = 0;
  const provider = guardV2Pushes({
    createLock: () => {
      throw new Error("unused");
    },
    createSyncService: () => ({
      localSyncState: () => Promise.resolve(state),
      pushChanged: () => {
        pushes++;
        return Promise.resolve(0);
      },
      preparePush: () => Promise.resolve({ entries: [] }),
    }),
    datastoreControlPlaneStore: () => ({
      get: () => {
        reads++;
        return Promise.resolve(bytes({ format: 2, movedTo: "s3://new" }));
      },
    }),
  } as unknown as DatastoreProvider);
  return {
    sync: provider.createSyncService!("/repo", "/cache"),
    reads: () => reads,
    pushes: () => pushes,
  };
}

Deno.test("guardV2Pushes: a push from a cache that reports nothing dirty skips the marker read, so a clean teardown adds no round trip (swamp-club#5506)", async () => {
  const clean = serviceWithState({
    dirty: false,
    dirtyPaths: [],
    dirtyPathsOverflowed: false,
  });
  await clean.sync.pushChanged();
  assertEquals(clean.reads(), 0);
  assertEquals(clean.pushes(), 1);
  // the other writers run only with work, so they always read
  await assertRejects(
    () => clean.sync.preparePush!(),
    DatastoreMovedOrMigratingError,
  );
  assertEquals(clean.reads(), 1);
});

Deno.test("guardV2Pushes: a push from a dirty cache reads the marker and refuses a moved datastore, writing nothing (swamp-club#5506)", async () => {
  for (
    const state of [
      { dirty: true, dirtyPaths: [], dirtyPathsOverflowed: false },
      {
        dirty: false,
        dirtyPaths: ["data/x/1/raw"],
        dirtyPathsOverflowed: false,
      },
      { dirty: false, dirtyPaths: [], dirtyPathsOverflowed: true },
      {
        dirty: false,
        dirtyPaths: [],
        dirtyPathsOverflowed: false,
        peerDeleted: ["data/x/1/raw"],
      },
      {
        dirty: false,
        dirtyPaths: [],
        dirtyPathsOverflowed: false,
        dataKeyMigrated: true,
      },
    ]
  ) {
    const dirty = serviceWithState(state);
    await assertRejects(
      () => dirty.sync.pushChanged(),
      DatastoreMovedOrMigratingError,
    );
    assertEquals(dirty.reads(), 1, JSON.stringify(state));
    assertEquals(dirty.pushes(), 0);
  }
});

Deno.test("guardV2Pushes: a refused push says where the datastore moved, or that it is being migrated, as the format guard does (swamp-club#5512)", async () => {
  for (
    const [marker, text] of [
      [
        { format: 2, minReaderFormat: 1000, movedTo: "s3://new/prefix" },
        "moved to s3://new/prefix",
      ],
      [
        {
          format: 2,
          minReaderFormat: 1000,
          migrating: { startedAt: "2026-12-08T01:00:00Z", host: "ci" },
        },
        "being migrated to v3 (started 2026-12-08T01:00:00Z on ci)",
      ],
    ] as const
  ) {
    const { provider } = providerWith(() => Promise.resolve(bytes(marker)));
    const error = await assertRejects(
      () => provider.createSyncService!("/repo", "/cache").pushChanged(),
      DatastoreMovedOrMigratingError,
    );
    assertStringIncludes(error.message, text);
  }
});

Deno.test("guardV2Pushes: control-plane writes read the marker every time through one store, never a new store per write", async () => {
  let stores = 0;
  let reads = 0;
  const written: string[] = [];
  const service = {
    controlPlaneStore: () => ({
      get: () => Promise.resolve(null),
      putIfAbsent: (key: string) => {
        written.push(key);
        return Promise.resolve(true);
      },
    }),
  };
  const provider = guardV2Pushes({
    createLock: () => {
      throw new Error("unused");
    },
    createSyncService: () => service,
    datastoreControlPlaneStore: () => {
      stores++;
      return {
        get: () => {
          reads++;
          return Promise.resolve(null);
        },
      };
    },
  } as unknown as DatastoreProvider);
  const plane = (provider.createSyncService!("/repo", "/cache") as unknown as {
    controlPlaneStore: () => {
      putIfAbsent: (key: string, data: Uint8Array) => Promise<boolean>;
    };
  }).controlPlaneStore();
  for (let i = 0; i < 5; i++) {
    await plane.putIfAbsent(`_audit/${i}`, new Uint8Array([i]));
  }
  assertEquals(written.length, 5);
  assertEquals(reads, 5);
  assertEquals(stores, 1);
});
