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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import type { DatastoreProvider } from "../../domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import {
  DATASTORE_FORMAT_MARKER_KEY,
  DatastoreFormatMismatchError,
} from "../../domain/datastore/datastore_format.ts";
import {
  clearV3SeedMarker,
  initializeV3BucketDatastore,
  inspectV3BucketTarget,
  inspectV3SeedTarget,
  restoreV3SeedMarker,
  V2_ROOT_INDEX_KEYS,
} from "./v3_bucket_setup.ts";

class FormatUnsupportedError extends Error {
  readonly code = "datastore_format_unsupported";

  constructor() {
    super(
      "This datastore uses format 3 (written by 1.0.0), which this swamp " +
        "release can't open. Upgrade swamp to the latest release " +
        "(`swamp update`). Nothing was synced.",
    );
  }
}

function provider(
  options: {
    rootFiles?: Record<string, string>;
    fetchContent?: boolean;
    listNamespaces?: boolean;
    refuseFetch?: "marker" | "other";
    namespaces?: string[];
  } = {},
) {
  const remote = createInMemoryRemote({ controlPlane: true, storage: true });
  const fetched: string[] = [];
  const service = {
    fetchContent: async (relPath: string) => {
      fetched.push(relPath);
      if (options.refuseFetch === "marker") {
        await remote.datastoreControlPlaneStore!().put(
          DATASTORE_FORMAT_MARKER_KEY,
          new TextEncoder().encode('{"format":3,"minReaderFormat":3}'),
        );
      }
      const marker = await remote.datastoreControlPlaneStore!().get(
        DATASTORE_FORMAT_MARKER_KEY,
      );
      if (
        options.refuseFetch !== undefined ||
        (marker !== null &&
          JSON.parse(new TextDecoder().decode(marker)).format >= 3)
      ) {
        throw new FormatUnsupportedError();
      }
      const text = options.rootFiles?.[relPath];
      return text === undefined ? null : new TextEncoder().encode(text);
    },
  } as unknown as DatastoreSyncService;
  const provider: DatastoreProvider = {
    createLock: () => {
      throw new Error("not used");
    },
    createVerifier: () => {
      throw new Error("not used");
    },
    resolveDatastorePath: () => "/ds",
    datastoreWideLease: true,
    datastoreControlPlaneStore: () => remote.datastoreControlPlaneStore!(),
    storage: () => remote.storage!(),
    createSyncService: () =>
      options.fetchContent === false ? ({} as DatastoreSyncService) : service,
    ...(options.listNamespaces === false
      ? {}
      : { listNamespaces: () => Promise.resolve(options.namespaces ?? []) }),
  };
  return { remote, provider, fetched };
}

Deno.test("inspectV3BucketTarget: an empty bucket is new, and both v2 root index keys are probed", async () => {
  const { provider: p, fetched } = provider();
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    { kind: "new" },
  );
  assertEquals(fetched, [...V2_ROOT_INDEX_KEYS]);
});

Deno.test("inspectV3BucketTarget: either v2 root index key refuses the bucket", async () => {
  for (const key of V2_ROOT_INDEX_KEYS) {
    const { provider: p } = provider({ rootFiles: { [key]: "{}" } });
    const state = await inspectV3BucketTarget(
      p,
      "@test/bucket",
      "/repo",
      undefined,
    );
    assertEquals(state, { kind: "refused", reason: "it holds v2 data" }, key);
  }
});

Deno.test("inspectV3BucketTarget: a check it cannot make refuses rather than passes", async () => {
  const noFetch = await inspectV3BucketTarget(
    provider({ fetchContent: false }).provider,
    "@test/bucket",
    "/repo",
    undefined,
  );
  assertEquals(noFetch.kind, "refused");
  if (noFetch.kind === "refused") {
    assertStringIncludes(noFetch.reason, "fetchContent");
  }
  const noList = await inspectV3BucketTarget(
    provider({ listNamespaces: false }).provider,
    "@test/bucket",
    "/repo",
    undefined,
  );
  assertEquals(noList.kind, "refused");
  if (noList.kind === "refused") {
    assertStringIncludes(noList.reason, "cannot list namespaces");
  }
  const { remote, provider: failing } = provider();
  remote.failNext("controlPlane", new Error("access denied"), {
    instance: "datastore",
  });
  const unreadable = await inspectV3BucketTarget(
    failing,
    "@test/bucket",
    "/repo",
    undefined,
  );
  assertEquals(unreadable.kind, "refused");
  if (unreadable.kind === "refused") {
    assertStringIncludes(unreadable.reason, "access denied");
  }
});

Deno.test("inspectV3BucketTarget: the verifier's probe keys are not records, and a lone format-3 marker is resumable", async () => {
  const { remote, provider: p } = provider();
  const store = remote.datastoreControlPlaneStore!();
  await store.put("conditional-write-probe-1234", new Uint8Array());
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    { kind: "new" },
  );
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0");
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    { kind: "resumable" },
  );
});

Deno.test("initializeV3BucketDatastore: accepts a format-3 marker another setup wrote, and refuses another format", async () => {
  const { remote, provider: p } = provider();
  await initializeV3BucketDatastore(p, "@test/bucket", "first");
  await initializeV3BucketDatastore(p, "@test/bucket", "second");
  assertStringIncludes(
    new TextDecoder().decode(
      remote.controlPlaneRecords().get("_control/datastore-format"),
    ),
    "first",
  );
  const other = provider();
  await other.remote.datastoreControlPlaneStore!().put(
    "datastore-format",
    new TextEncoder().encode('{"format":2}'),
  );
  await assertRejects(
    () => initializeV3BucketDatastore(other.provider, "@test/bucket", "x"),
    DatastoreFormatMismatchError,
  );
});

Deno.test("inspectV3BucketTarget: a prefix holding only a format-3 marker is resumable from any repo, and its v2 root data is not probed (swamp-club#3643)", async () => {
  const { provider: p, fetched } = provider();
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0");
  for (const repoDir of ["/repo-a", "/repo-b"]) {
    assertEquals(
      await inspectV3BucketTarget(p, "@test/bucket", repoDir, undefined),
      { kind: "resumable" },
      repoDir,
    );
  }
  assertEquals(fetched, []);
});

Deno.test("inspectV3BucketTarget: a format-3 marker beside a control-plane record is still refused (swamp-club#3643)", async () => {
  const { remote, provider: p } = provider();
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0");
  await remote.datastoreControlPlaneStore!().put(
    "writer-lease",
    new Uint8Array(),
  );
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    {
      kind: "refused",
      reason: "its control plane already holds records (writer-lease)",
    },
  );
});

Deno.test("inspectV3BucketTarget: v2 root data planted beside a format-3 marker is not probed, and the prefix completes (swamp-club#3643)", async () => {
  // The extensions' sync services refuse every read of a format-3 prefix,
  // and no compliant swamp writes v2 data beside a v3 marker, so setup's
  // v2 probes ran before it wrote the marker and are not run again.
  const { provider: p } = provider({
    rootFiles: { [V2_ROOT_INDEX_KEYS[0]]: "{}" },
  });
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0");
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    { kind: "resumable" },
  );
});

Deno.test("inspectV3BucketTarget: v2 namespaces beside a format-3 marker are still refused (swamp-club#3643)", async () => {
  // listNamespaces lists the bucket through the provider, not the sync
  // service, so the marker does not stop it.
  const { provider: p } = provider({ namespaces: ["team"] });
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0");
  assertEquals(
    await inspectV3BucketTarget(p, "@test/bucket", "/repo", undefined),
    { kind: "refused", reason: "it holds v2 namespaces (team)" },
  );
});

Deno.test("inspectV3BucketTarget: an extension's format refusal never reaches the user, and says run again only when a marker appeared (swamp-club#3643)", async () => {
  const cases: ["marker" | "other", string][] = [
    [
      "marker",
      "a format marker was written to it while it was being inspected, " +
      "which another setup may have done; run the command again",
    ],
    [
      "other",
      "its extension refused to read it, so swamp cannot tell whether it " +
      "holds v2 data",
    ],
  ];
  for (const [refuseFetch, reason] of cases) {
    const state = await inspectV3BucketTarget(
      provider({ refuseFetch }).provider,
      "@test/bucket",
      "/repo",
      undefined,
    );
    assertEquals(state, { kind: "refused", reason }, refuseFetch);
  }
});

Deno.test("inspectV3SeedTarget: an empty prefix is new, and only the seed id that marked it resumes, whatever it already holds (swamp-club#5507)", async () => {
  const { remote, provider: p } = provider();
  assertEquals(
    await inspectV3SeedTarget(p, "@test/bucket", "/repo", undefined, "run-1"),
    { kind: "new" },
  );
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0", {
    seed: "run-1",
  });
  await remote.datastoreControlPlaneStore!().put(
    "writer/fence-000000000001",
    new Uint8Array(),
  );
  await remote.storage!().put(
    "_default",
    "a".repeat(64),
    new Uint8Array([1]),
    AbortSignal.timeout(5_000),
  );
  assertEquals(
    await inspectV3SeedTarget(p, "@test/bucket", "/repo", undefined, "run-1"),
    { kind: "resume" },
  );
  const other = await inspectV3SeedTarget(
    p,
    "@test/bucket",
    "/repo",
    undefined,
    "run-2",
  );
  assertEquals(other.kind, "refused");
  assertStringIncludes(
    other.kind === "refused" ? other.reason : "",
    "another migration run (run-1)",
  );
});

Deno.test("inspectV3SeedTarget: a v3 datastore a plain setup marked, or v2 data, is refused (swamp-club#5507)", async () => {
  const setUp = provider();
  await initializeV3BucketDatastore(setUp.provider, "@test/bucket", "1.0.0");
  assertEquals(
    await inspectV3SeedTarget(
      setUp.provider,
      "@test/bucket",
      "/repo",
      undefined,
      "run-1",
    ),
    { kind: "refused", reason: "it is already a v3 datastore" },
  );
  const v2 = provider({ rootFiles: { ".datastore-index.json": "{}" } });
  assertEquals(
    (await inspectV3SeedTarget(
      v2.provider,
      "@test/bucket",
      "/repo",
      undefined,
      "run-1",
    )).kind,
    "refused",
  );
});

Deno.test("restoreV3SeedMarker: puts back the seed a switch cleared, keeping the rest of the marker; a re-run is a no-op and another run's seed or format refuses (swamp-club#5512)", async () => {
  const { remote, provider: p } = provider();
  const store = remote.datastoreControlPlaneStore!();
  const marker = async () =>
    JSON.parse(
      new TextDecoder().decode(
        (await store.get(DATASTORE_FORMAT_MARKER_KEY))!,
      ),
    );
  await initializeV3BucketDatastore(p, "@test/bucket", "1.0.0", {
    seed: "run-1",
  });
  const seeded = await marker();
  assertEquals(await clearV3SeedMarker(p, "@test/bucket", "run-1"), "cleared");
  assertEquals((await marker()).seed, undefined);
  assertEquals(
    await restoreV3SeedMarker(p, "@test/bucket", "run-1"),
    "restored",
  );
  assertEquals(await marker(), seeded);
  assertEquals(
    await restoreV3SeedMarker(p, "@test/bucket", "run-1"),
    "already_seeded",
  );
  const other = await assertRejects(
    () => restoreV3SeedMarker(p, "@test/bucket", "run-2"),
    Error,
  );
  assertStringIncludes(other.message, "names migration run run-1");
  assertEquals(await marker(), seeded);
  await store.put(
    DATASTORE_FORMAT_MARKER_KEY,
    new TextEncoder().encode('{"format":2}'),
  );
  await assertRejects(
    () => restoreV3SeedMarker(p, "@test/bucket", "run-1"),
    DatastoreFormatMismatchError,
  );
  await store.delete(DATASTORE_FORMAT_MARKER_KEY);
  await assertRejects(
    () => restoreV3SeedMarker(p, "@test/bucket", "run-1"),
    Error,
    "is missing",
  );
});

Deno.test("inspectV3BucketTarget: a provider that says it holds v2 data is refused as the bucket layout is, and its own answer replaces the key probe", async () => {
  for (const holds of [true, false]) {
    const { provider: p, fetched } = provider();
    const state = await inspectV3BucketTarget(
      { ...p, holdsV2Data: () => Promise.resolve(holds) },
      "@test/store",
      "/repo",
      undefined,
    );
    assertEquals(
      state,
      holds ? { kind: "refused", reason: "it holds v2 data" } : { kind: "new" },
    );
    assertEquals(fetched, [], "no bucket key was probed");
  }
});
