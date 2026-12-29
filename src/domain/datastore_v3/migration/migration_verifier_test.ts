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
import {
  compareMigration,
  type MigrationVerifierPorts,
  rootCoverageMismatches,
  type V2NameView,
  type V3PartitionView,
} from "./migration_verifier.ts";
import type { V2ManifestEntry } from "./v2_manifest.ts";

type VerifiedManifestEntry = V2ManifestEntry;
const FINGERPRINT = { size: 1, mtimeMs: 0 };

const PARTITION = "model--t--m1";

interface Store {
  manifest: VerifiedManifestEntry[];
  v2: V2NameView[];
  v3: V3PartitionView[];
}

/** a name `a` with versions 1 and 2, migrated faithfully */
function migrated(): Store {
  const dir = "data/t/m1/a";
  const manifest: VerifiedManifestEntry[] = [];
  const records = new Map<string, string>();
  const catalog = new Map<
    string,
    { createdAt: string | undefined; tags: Record<string, string> }
  >();
  const versions = [1, 2].map((version) => {
    for (const leaf of ["raw", "metadata.yaml"]) {
      const path = `${dir}/${version}/${leaf}`;
      const sha256 = `${leaf}-${version}`;
      manifest.push({
        path,
        moved: {
          kind: leaf === "raw" ? "data_raw" : "data_metadata",
          partition: PARTITION,
          key: path,
        },
        sha256,
        fingerprint: FINGERPRINT,
      });
      records.set(path, sha256);
    }
    catalog.set(`a\0${version}`, {
      createdAt: `2026-01-0${version}`,
      tags: { k: "v" },
    });
    return {
      rawPath: `${dir}/${version}/raw`,
      metadataPath: `${dir}/${version}/metadata.yaml`,
      rawSha256: `raw-${version}`,
      metadataSha256: `metadata.yaml-${version}`,
      createdAt: `2026-01-0${version}`,
      tags: { k: "v" },
      version,
    };
  });
  manifest.push({
    path: `${dir}/latest`,
    moved: { kind: "data_latest", partition: PARTITION, key: `${dir}/latest` },
    sha256: "latest",
    fingerprint: FINGERPRINT,
  });
  records.set(`${dir}/latest`, "latest");
  manifest.push({
    path: "data/_catalog.db",
    excluded: { reason: "catalog" },
    fingerprint: FINGERPRINT,
  });
  return {
    manifest,
    v2: [{
      type: "t",
      modelId: "m1",
      name: "a",
      latest: 2,
      latestPath: `${dir}/latest`,
      versions,
    }],
    v3: [{
      partition: PARTITION,
      records,
      versions: new Map([["a", [1, 2]]]),
      latest: new Map([["a", 2]]),
      catalog,
    }],
  };
}

function portsOf(store: Store): MigrationVerifierPorts {
  return {
    manifest: { entries: () => store.manifest },
    async *v2Names() {
      yield* store.v2;
    },
    async *v3Partitions() {
      yield* store.v3;
    },
  };
}

const verify = (store: Store) =>
  compareMigration(portsOf(store), AbortSignal.timeout(10_000));

Deno.test("compareMigration: a faithful migration passes, every file counted", async () => {
  const verdict = await verify(migrated());
  assertEquals(verdict.mismatches, []);
  assert(verdict.ok);
  assertEquals(verdict.checked["v2.versions"], 2);
  assertEquals(verdict.checked["v3.records"], 5);
  assertEquals(verdict.checked["excluded.catalog"], 1);
});

Deno.test("compareMigration: refuses a v3 record whose bytes differ", async () => {
  const store = migrated();
  (store.v3[0].records as Map<string, string>).set(
    "data/t/m1/a/1/raw",
    "changed",
  );
  const verdict = await verify(store);
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.check === "commit" && m.actual === "changed"
    ),
  );
});

Deno.test("compareMigration: refuses a v2 version the manifest dropped", async () => {
  const store = migrated();
  store.manifest = store.manifest.filter((e) =>
    !e.path.startsWith("data/t/m1/a/2/")
  );
  (store.v3[0].records as Map<string, string>).delete("data/t/m1/a/2/raw");
  (store.v3[0].records as Map<string, string>).delete(
    "data/t/m1/a/2/metadata.yaml",
  );
  const verdict = await verify(store);
  assert(!verdict.ok);
  assert(verdict.mismatches.some((m) => m.check === "v2_enumeration"));
});

Deno.test("compareMigration: a version's metadata v2 lists but no longer has is named as missing, and a present one as held", async () => {
  const store = migrated();
  store.manifest = store.manifest.filter((e) =>
    !e.path.startsWith("data/t/m1/a/2/")
  );
  const [kept, lost] = store.v2[0].versions;
  store.v2[0] = {
    ...store.v2[0],
    versions: [kept, { ...lost, metadataSha256: undefined }],
  };
  const verdict = await verify(store);
  const detailOf = (path: string) =>
    verdict.mismatches.find((m) =>
      m.check === "v2_enumeration" && m.path === path
    )?.detail;
  assertEquals(
    detailOf("data/t/m1/a/2/metadata.yaml"),
    "the v2 repositories list this version's metadata, but it is missing and the manifest does not account for it",
  );
  assertEquals(
    detailOf("data/t/m1/a/2/raw"),
    "the v2 repositories hold this version's raw, which the manifest does not account for",
  );
});

Deno.test("compareMigration: refuses a moved entry with no v3 record, and a v3 record no entry moved", async () => {
  const store = migrated();
  const records = store.v3[0].records as Map<string, string>;
  records.delete("data/t/m1/a/1/raw");
  records.set("data/t/m1/a/9/raw", "stray");
  const verdict = await verify(store);
  assert(!verdict.ok);
  const details = verdict.mismatches.map((m) => m.detail);
  assert(details.includes("a moved entry with no v3 record"));
  assert(details.includes("a v3 record no manifest entry moved"));
});

Deno.test("compareMigration: refuses a version v3 drops from the name, and a catalog that differs", async () => {
  const store = migrated();
  (store.v3[0].versions as Map<string, number[]>).set("a", [2]);
  (store.v3[0].catalog as Map<string, unknown>).set("a\x002", {
    createdAt: "2026-01-02",
    tags: { k: "other" },
  });
  const verdict = await verify(store);
  assert(!verdict.ok);
  const details = verdict.mismatches.map((m) => m.detail);
  assert(details.includes("the live versions differ from the moved ones"));
  assert(details.includes("tags differ"));
});

Deno.test("compareMigration: an excluded version is counted by its reason, and a latest that names it refuses", async () => {
  const store = migrated();
  for (const entry of store.manifest) {
    if (entry.path.startsWith("data/t/m1/a/2/")) {
      Object.assign(entry, {
        moved: undefined,
        excluded: { reason: "pending_version" },
      });
      delete (entry as { moved?: unknown }).moved;
    }
  }
  store.v2[0] = {
    ...store.v2[0],
    versions: [
      store.v2[0].versions[0],
      { ...store.v2[0].versions[1], exclusion: "pending_version" },
    ],
  };
  const records = store.v3[0].records as Map<string, string>;
  records.delete("data/t/m1/a/2/raw");
  records.delete("data/t/m1/a/2/metadata.yaml");
  (store.v3[0].versions as Map<string, number[]>).set("a", [1]);
  (store.v3[0].latest as Map<string, number>).set("a", 2);
  const verdict = await verify(store);
  assertEquals(
    verdict.mismatches.filter((m) => m.check !== "commit" || m.key !== "a"),
    [],
  );
  assertEquals(verdict.checked["v2.excluded.pending_version"], 2);
  assertEquals(
    verdict.mismatches.map((m) => m.detail),
    ["latest names a version the migration does not move"],
  );

  // the same exclusion under a latest that names a moved version passes
  store.v2[0] = { ...store.v2[0], latest: 1 };
  (store.v3[0].latest as Map<string, number>).set("a", 1);
  const lowered = await verify(store);
  assertEquals(lowered.mismatches, []);
});

Deno.test("compareMigration: refuses data the manifest moved that the v2 repositories do not hold", async () => {
  const store = migrated();
  store.v2[0] = { ...store.v2[0], versions: [store.v2[0].versions[0]] };
  const verdict = await verify(store);
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.detail === "the manifest moves data the v2 repositories do not hold" &&
      m.path === "data/t/m1/a/2/raw"
    ),
  );
});

Deno.test("compareMigration: refuses an exclusion v2 does not show, and a move of a version v2 shows as excluded", async () => {
  const pending = migrated();
  for (const entry of pending.manifest) {
    if (entry.path.startsWith("data/t/m1/a/2/")) {
      Object.assign(entry, { excluded: { reason: "pending_version" } });
      delete (entry as { moved?: unknown }).moved;
    }
  }
  const unshown = await verify(pending);
  assert(!unshown.ok);
  assert(
    unshown.mismatches.some((m) =>
      m.check === "v2_enumeration" && m.actual === "pending_version" &&
      m.expected === "moved"
    ),
  );

  const incomplete = migrated();
  incomplete.v2[0] = {
    ...incomplete.v2[0],
    versions: [
      incomplete.v2[0].versions[0],
      { ...incomplete.v2[0].versions[1], exclusion: "incomplete_version" },
    ],
  };
  const moved = await verify(incomplete);
  assert(!moved.ok);
  assert(
    moved.mismatches.some((m) =>
      m.check === "v2_enumeration" && m.expected === "incomplete_version"
    ),
  );
});

Deno.test("compareMigration: refuses a refusing exclusion and a moved entry with no partition", async () => {
  const store = migrated();
  store.manifest.push({
    path: "data/t/m1/b/1/metadata.yaml",
    excluded: { reason: "unrecognised" },
    fingerprint: FINGERPRINT,
  });
  store.manifest.push({
    path: "definitions-evaluated/x.yaml",
    moved: {
      kind: "definition_evaluated",
      key: "definitions-evaluated/x.yaml",
    },
    sha256: "x",
    fingerprint: FINGERPRINT,
  });
  const verdict = await verify(store);
  assert(!verdict.ok);
  const details = verdict.mismatches.map((m) => m.detail);
  assert(details.some((d) => d.includes("unrecognised")));
  assert(
    details.includes("a moved entry the migration never placed in a partition"),
  );
});

Deno.test("compareMigration after the switch: a change to a key a later commit touched is a note, any other refuses (swamp-club#5378)", async () => {
  const touchedKeys = new Set([`${PARTITION}\0data/t/m1/a/latest`]);
  const after = {
    touchedKey: (partition: string, key: string) =>
      touchedKeys.has(`${partition}\0${key}`),
    touchedName: () => false,
  };
  const later = migrated();
  (later.v3[0].records as Map<string, string>).set(
    "data/t/m1/a/latest",
    "latest-after-a-new-save",
  );
  const noted = await compareMigration(
    portsOf(later),
    AbortSignal.timeout(10_000),
    undefined,
    after,
  );
  assert(noted.ok, JSON.stringify(noted.mismatches));
  assertEquals(noted.notes.length, 1);

  const damaged = migrated();
  (damaged.v3[0].records as Map<string, string>).set(
    "data/t/m1/a/1/raw",
    "changed",
  );
  const refused = await compareMigration(
    portsOf(damaged),
    AbortSignal.timeout(10_000),
    undefined,
    after,
  );
  assert(!refused.ok);
});

Deno.test("compareMigration after a switch with no recorded cursor: a new v3 record is a note, a changed moved record refuses (swamp-club#5378)", async () => {
  const added = migrated();
  (added.v3[0].records as Map<string, string>).set(
    "data/t/m1/b/1/raw",
    "written-after",
  );
  const noted = await compareMigration(
    portsOf(added),
    AbortSignal.timeout(10_000),
    undefined,
    "unknown",
  );
  assert(noted.ok, JSON.stringify(noted.mismatches));
  assertEquals(noted.notes.length, 1);

  const changed = migrated();
  (changed.v3[0].records as Map<string, string>).set(
    "data/t/m1/a/2/raw",
    "changed",
  );
  const refused = await compareMigration(
    portsOf(changed),
    AbortSignal.timeout(10_000),
    undefined,
    "unknown",
  );
  assert(!refused.ok);
});

Deno.test("rootCoverageMismatches: a root name no rule covers refuses, a synced or excluded one passes (swamp-club#5378)", () => {
  const classify = (name: string) =>
    name === "data"
      ? { kind: "synced" as const }
      : name === "_control"
      ? { kind: "excluded" as const, reason: "always_local" }
      : undefined;
  assertEquals(rootCoverageMismatches(["data", "_control"], classify), []);
  assertEquals(
    rootCoverageMismatches(["data", "mystery", "_control"], classify).map((m) =>
      m.path
    ),
    ["mystery"],
  );
});

Deno.test("compareMigration: a floor v3 does not hold back refuses where the model has data, and is a note where it has none to carry it (swamp-club#5378)", async () => {
  const withFloors = (highWater: number) => {
    const store = migrated();
    const ports = portsOf(store);
    return compareMigration(
      {
        ...ports,
        async *v3Partitions() {
          yield { ...store.v3[0], highWater: new Map([["a", highWater]]) };
        },
        async *v2Floors() {
          yield {
            path: "data/t/m1/a..version-floor",
            partition: PARTITION,
            name: "a",
            floor: 7,
          };
          yield {
            path: "data/t/m2/b..version-floor",
            partition: "model--t--m2",
            name: "b",
            floor: 4,
          };
        },
      },
      AbortSignal.timeout(10_000),
    );
  };
  const carried = await withFloors(7);
  assertEquals(carried.mismatches, []);
  assertEquals(
    carried.notes.map((n) => [n.check, n.key]),
    [["version_floor", "b"]],
  );
  const lost = await withFloors(2);
  assert(!lost.ok);
  assertEquals(
    lost.mismatches.map((m) => [m.check, m.key, m.expected, m.actual]),
    [["version_floor", "a", "7", "2"]],
  );
});
