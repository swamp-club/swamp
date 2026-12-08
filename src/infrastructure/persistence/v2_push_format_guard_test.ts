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

import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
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
