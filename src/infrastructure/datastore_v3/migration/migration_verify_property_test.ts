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
import { dirname, join, relative, SEPARATOR } from "@std/path";
import { walk as walkFs } from "@std/fs";
import fc from "fast-check";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import {
  V2Manifest,
  type V2ManifestEntry,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { swampPath } from "../../persistence/paths.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { verifyMigration } from "./migration_verify.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import {
  V2_RECORD_STEP_KINDS,
  v2StoreFixture,
  type V2StoreStep,
} from "./v2_store_fixture.ts";
import { buildV3Target } from "./v3_target_builder.ts";

const arbStep: fc.Arbitrary<V2StoreStep> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("save" as const),
      model: fc.integer({ min: 0, max: 2 }),
      name: fc.integer({ min: 0, max: 3 }),
      bytes: fc.integer({ min: 1, max: 9000 }),
      keep: fc.integer({ min: 1, max: 5 }),
    }),
  },
  fc.record({
    kind: fc.constant("append" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("delete_version" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
    back: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("delete_name" as const),
    model: fc.integer({ min: 0, max: 2 }),
    name: fc.integer({ min: 0, max: 3 }),
  }),
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("rename" as const),
      model: fc.integer({ min: 0, max: 2 }),
      name: fc.integer({ min: 0, max: 3 }),
      to: fc.integer({ min: 0, max: 3 }),
    }),
  },
  fc.record({
    kind: fc.constant("gc" as const),
    model: fc.integer({ min: 0, max: 2 }),
  }),
  {
    weight: 4,
    arbitrary: fc.oneof(
      ...V2_RECORD_STEP_KINDS.map((kind) =>
        fc.integer({ min: 0, max: 3 }).map((n) =>
          ({
            kind,
            model: n,
            workflow: n,
            vault: n,
            extension: n,
          }) as unknown as V2StoreStep
        )
      ),
    ),
  },
);

type Mutation = "flip_raw_byte" | "delete_v2_version" | "drop_manifest_entry";

/** the versions a rename left on old names, each naming its new name */
async function renameMarkers(datastoreRoot: string): Promise<number> {
  let markers = 0;
  for await (
    const file of walkFs(join(datastoreRoot, "data"), { includeDirs: false })
  ) {
    if (
      file.name === "metadata.yaml" &&
      /^renamedTo:/m.test(await Deno.readTextFile(file.path))
    ) markers++;
  }
  return markers;
}

const RENAMED_HISTORY: V2StoreStep[] = [
  { kind: "save", model: 0, name: 0, bytes: 10, keep: 9 },
  { kind: "save", model: 0, name: 0, bytes: 20, keep: 9 },
  { kind: "save", model: 0, name: 0, bytes: 30, keep: 9 },
  { kind: "rename", model: 0, name: 0, to: 1 },
];

// a second rename of an old name can leave a version holding another name's
// metadata, which the migration refuses
const RENAMED_TWICE_THEN_SAVED: V2StoreStep[] = [
  { kind: "save", model: 1, name: 3, bytes: 10, keep: 9 },
  { kind: "rename", model: 1, name: 3, to: 1 },
  { kind: "rename", model: 1, name: 3, to: 0 },
  { kind: "save", model: 0, name: 0, bytes: 10, keep: 9 },
];

const RENAMED_TWICE_THEN_COLLECTED: V2StoreStep[] = [
  { kind: "save", model: 0, name: 0, bytes: 10, keep: 9 },
  { kind: "rename", model: 0, name: 0, to: 2 },
  { kind: "rename", model: 0, name: 0, to: 1 },
  { kind: "gc", model: 0 },
];

async function migrateAndVerify(
  steps: readonly V2StoreStep[],
  mutation: Mutation | undefined,
  pick: number,
): Promise<
  {
    ok: boolean;
    files: number;
    moved: number;
    renames: number;
    detail: string;
  }
> {
  await using store = await v2StoreFixture(steps);
  const renames = await renameMarkers(store.datastoreRoot);
  const signal = AbortSignal.timeout(120_000);
  const walk = await walkV2Datastore(store.datastoreRoot, {
    catalogPath: swampPath(store.repoDir, "data", "_catalog.db"),
    signal,
  });
  const staging = await Deno.makeTempDir({ prefix: "swamp-migrate-test-" });
  await Deno.remove(staging);
  try {
    const built = await buildV3Target({
      v2Root: store.datastoreRoot,
      manifest: walk.manifest,
      stagingDir: staging,
      signal,
    });
    // a mutation targets a data raw where there is one, any moved record else
    const dataRaws = walk.manifest.moved().filter((e) =>
      e.moved!.kind === "data_raw"
    );
    const raws = dataRaws.length > 0 ? dataRaws : walk.manifest.moved();
    let manifest = walk.manifest;
    if (mutation !== undefined && raws.length > 0) {
      const target = raws[pick % raws.length];
      const path = join(store.datastoreRoot, ...target.path.split("/"));
      if (mutation === "flip_raw_byte") {
        const bytes = await Deno.readFile(path);
        bytes[bytes.length - 1] ^= 0x01;
        await Deno.writeFile(path, bytes);
      } else if (mutation === "delete_v2_version") {
        // a data version's directory, or a record's own file
        await Deno.remove(
          target.moved!.kind === "data_raw" ? join(path, "..") : path,
          { recursive: true },
        );
      } else {
        manifest = V2Manifest.fromEntries(
          walk.manifest.entries().filter((e: V2ManifestEntry) =>
            e.path !== target.path
          ),
        );
      }
    }
    const commitStore = SqliteCommitStore.open(built.commitsDbPath);
    try {
      const verdict = await verifyMigration({
        v2: {
          repoDir: store.repoDir,
          datastoreRoot: store.datastoreRoot,
          namespace: "",
        },
        manifest,
        v3: {
          commitStore,
          chunkStore: new ChunkStore(new FileSystemStorage(staging)),
          namespace: "",
        },
        materialise: { scratchDir: join(staging, "materialised") },
        signal,
      });
      return {
        ok: verdict.ok,
        files: verdict.checked["materialised.files"] ?? 0,
        moved: raws.length,
        renames,
        detail: JSON.stringify(verdict.mismatches.slice(0, 3)),
      };
    } finally {
      await commitStore.close();
    }
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
}

Deno.test("verifyMigration (property): a migrated v2 store verifies, and a flipped byte, a deleted version or a dropped manifest entry is refused (swamp-club#5378)", async () => {
  const coverage = {
    passes: 0,
    refusals: 0,
    empty: 0,
    materialised: 0,
    records: 0,
    renames: 0,
  };
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 1, maxLength: 20 }),
      fc.constantFrom<Mutation>(
        "flip_raw_byte",
        "delete_v2_version",
        "drop_manifest_entry",
      ),
      fc.nat(),
      async (steps, mutation, pick) => {
        const clean = await migrateAndVerify(steps, undefined, pick);
        assert(clean.ok, `a faithful migration refused: ${clean.detail}`);
        coverage.passes++;
        if (steps.some((s) => V2_RECORD_STEP_KINDS.includes(s.kind as never))) {
          coverage.records++;
        }
        if (clean.files > 0) coverage.materialised++;
        if (clean.renames > 0) coverage.renames++;
        if (clean.moved === 0) {
          coverage.empty++;
          return;
        }
        const mutated = await migrateAndVerify(steps, mutation, pick);
        assertEquals(mutated.ok, false, `${mutation} was not refused`);
        coverage.refusals++;
      },
    ),
    {
      numRuns: 32,
      examples: [
        [RENAMED_HISTORY, "delete_v2_version", 0],
        [RENAMED_TWICE_THEN_SAVED, "delete_v2_version", 0],
        [RENAMED_TWICE_THEN_COLLECTED, "delete_v2_version", 0],
      ],
    },
  );
  assert(coverage.renames > 0, "no history held a rename that happened");
  console.error(`migration verify coverage: ${JSON.stringify(coverage)}`);
});

Deno.test("verifyMigration: a corrupted chunk behind a moved record is refused only by the materialised compare (swamp-club#5378)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 9000, keep: 5 },
  ]);
  const signal = AbortSignal.timeout(120_000);
  const walk = await walkV2Datastore(store.datastoreRoot, {
    catalogPath: swampPath(store.repoDir, "data", "_catalog.db"),
    signal,
  });
  const staging = await Deno.makeTempDir({ prefix: "swamp-migrate-test-" });
  await Deno.remove(staging);
  try {
    const built = await buildV3Target({
      v2Root: store.datastoreRoot,
      manifest: walk.manifest,
      stagingDir: staging,
      signal,
    });
    let chunks = 0;
    for await (
      const entry of walkFs(join(staging, "_blobs"), { includeDirs: false })
    ) {
      const path = entry.path;
      const bytes = await Deno.readFile(path);
      bytes[0] ^= 0x01;
      await Deno.writeFile(path, bytes);
      chunks++;
    }
    assert(chunks > 0, "the 9000-byte version was stored as chunks");
    const commitStore = SqliteCommitStore.open(built.commitsDbPath);
    try {
      const input = {
        v2: {
          repoDir: store.repoDir,
          datastoreRoot: store.datastoreRoot,
          namespace: "",
        },
        manifest: walk.manifest,
        v3: {
          commitStore,
          chunkStore: new ChunkStore(new FileSystemStorage(staging)),
          namespace: "",
        },
        signal,
      };
      assert((await verifyMigration(input)).ok, "the log itself is unchanged");
      const verdict = await verifyMigration({
        ...input,
        materialise: { scratchDir: join(staging, "materialised") },
      }).catch((error) => ({ ok: false, error }));
      assertEquals(verdict.ok, false);
    } finally {
      await commitStore.close();
    }
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
});

async function verifyFixture(
  steps: readonly V2StoreStep[],
  before?: (datastoreRoot: string) => Promise<void>,
  afterBuild?: (datastoreRoot: string) => Promise<void>,
  cacheHeldLost?: ReadonlySet<string>,
  cacheHeldMarkers?: ReadonlyMap<string, number>,
) {
  await using store = await v2StoreFixture(steps);
  await before?.(store.datastoreRoot);
  const signal = AbortSignal.timeout(120_000);
  const walk = await walkV2Datastore(store.datastoreRoot, {
    catalogPath: swampPath(store.repoDir, "data", "_catalog.db"),
    signal,
  });
  const staging = await Deno.makeTempDir({ prefix: "swamp-migrate-test-" });
  await Deno.remove(staging);
  try {
    const built = await buildV3Target({
      v2Root: store.datastoreRoot,
      manifest: walk.manifest,
      stagingDir: staging,
      signal,
    });
    await afterBuild?.(store.datastoreRoot);
    const commitStore = SqliteCommitStore.open(built.commitsDbPath);
    try {
      return await verifyMigration({
        v2: {
          repoDir: store.repoDir,
          datastoreRoot: store.datastoreRoot,
          namespace: "",
        },
        manifest: walk.manifest,
        v3: {
          commitStore,
          chunkStore: new ChunkStore(new FileSystemStorage(staging)),
          namespace: "",
        },
        signal,
        ...(cacheHeldLost !== undefined ? { cacheHeldLost } : {}),
        ...(cacheHeldMarkers !== undefined ? { cacheHeldMarkers } : {}),
      });
    } finally {
      await commitStore.close();
    }
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
}

Deno.test("verifyMigration: a renamed evaluated definition's old file, shadowed by the same id, moves and is a note (swamp-club#5378)", async () => {
  const verdict = await verifyFixture([
    { kind: "evaluated_definition", model: 0 },
    { kind: "evaluated_definition", model: 3 },
  ] as unknown as V2StoreStep[]);
  assert(verdict.ok, JSON.stringify(verdict.mismatches));
  assert(
    verdict.notes.some((n) =>
      n.check === "v2_enumeration" && n.detail.includes("for the same id")
    ),
    JSON.stringify(verdict.notes),
  );
});

Deno.test("verifyMigration: a v3 namespaced key in a v2 control plane refuses (swamp-club#5378)", async () => {
  const verdict = await verifyFixture(
    [{ kind: "save", model: 0, name: 0, bytes: 10, keep: 5 }],
    async (root) => {
      await Deno.mkdir(join(root, "_control", "ns", "_"), { recursive: true });
      await Deno.writeTextFile(join(root, "_control", "ns", "_", "x"), "v3");
    },
  );
  assert(!verdict.ok);
});

Deno.test("verifyMigration: a latest naming a version the migration leaves behind refuses (swamp-club#5378)", async () => {
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      // version 2 loses its raw: incomplete, so excluded, while latest stays 2
      for await (
        const file of walkFs(join(root, "data"), { includeDirs: false })
      ) {
        if (file.path.endsWith(join("2", "raw"))) await Deno.remove(file.path);
      }
    },
  );
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.detail === "latest names a version the migration does not move" &&
      m.repair === "v2_index_damage"
    ),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest marker behind v2's newest version refuses, tagged for the doctor repair (swamp-club#5827)", async () => {
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for await (
        const file of walkFs(join(root, "data"), { includeDirs: false })
      ) {
        if (file.name === "latest") await Deno.writeTextFile(file.path, "1");
      }
    },
  );
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.detail === "the latest version differs" &&
      m.repair === "v2_index_damage"
    ),
    JSON.stringify(verdict.mismatches),
  );
});

for (
  const [label, after] of [
    ["a renamed name, numbered apart from its new name,", []],
    [
      "a name written again after its rename",
      [{ kind: "save", model: 0, name: 0, bytes: 40, keep: 9 }],
    ],
    [
      "a renamed name whose new name was deleted",
      [{ kind: "delete_name", model: 0, name: 1 }],
    ],
    [
      "a renamed name whose second rename is refused",
      [{ kind: "rename", model: 0, name: 0, to: 2 }],
    ],
    [
      "a name renamed twice over",
      [{ kind: "rename", model: 0, name: 1, to: 2 }],
    ],
  ] as const satisfies readonly (readonly [string, readonly V2StoreStep[]])[]
) {
  Deno.test(`verifyMigration: ${label} verifies against its own latest (swamp-club#6440)`, async () => {
    let markers = 0;
    const verdict = await verifyFixture(
      [...RENAMED_HISTORY, ...after],
      async (root) => {
        markers = await renameMarkers(root);
      },
    );
    assert(markers > 0, "the fixture renamed nothing");
    assert(verdict.ok, JSON.stringify(verdict.mismatches));
  });
}

Deno.test("verifyMigration: a renamed name whose own latest marker lags still refuses (swamp-club#6440)", async () => {
  let lagged = 0;
  const verdict = await verifyFixture(RENAMED_HISTORY, async (root) => {
    for await (
      const file of walkFs(join(root, "data"), { includeDirs: false })
    ) {
      if (file.name === "latest" && dirname(file.path).endsWith("vpc")) {
        await Deno.writeTextFile(file.path, "2");
        lagged++;
      }
    }
  });
  assertEquals(lagged, 1);
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.detail === "the latest version differs" &&
      m.repair === "v2_index_damage"
    ),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a listed version whose metadata.yaml is gone is reported missing, tagged for the doctor repair (swamp-club#5827)", async () => {
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for await (
        const file of walkFs(join(root, "data"), { includeDirs: false })
      ) {
        if (file.path.endsWith(join("1", "metadata.yaml"))) {
          await Deno.remove(file.path);
        }
      }
    },
  );
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.detail ===
        "the v2 repositories list this version's metadata, but it is missing and the manifest does not account for it" &&
      m.repair === "v2_index_damage" && m.actual === undefined
    ),
    JSON.stringify(verdict.mismatches),
  );
});

/** resolves to the removed files' datastore-relative paths */
async function removeVersionFiles(
  root: string,
  suffix: string,
): Promise<string[]> {
  const removed: string[] = [];
  for await (
    const file of walkFs(join(root, "data"), { includeDirs: false })
  ) {
    if (file.path.endsWith(suffix)) {
      await Deno.remove(file.path);
      removed.push(relative(root, file.path).split(SEPARATOR).join("/"));
    }
  }
  return removed;
}

Deno.test("verifyMigration: a missing metadata.yaml the cache still holds is tagged for a restore from the cache, not the doctor repair (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for (
        const path of await removeVersionFiles(root, join("1", "metadata.yaml"))
      ) {
        held.add(path);
      }
    },
    undefined,
    held,
  );
  assertEquals(held.size, 1);
  const missing = verdict.mismatches.filter((m) =>
    m.path !== undefined && held.has(m.path)
  );
  assert(missing.length > 0, JSON.stringify(verdict.mismatches));
  assert(
    missing.every((m) => m.repair === "restore_from_cache"),
    JSON.stringify(missing),
  );
  assert(
    !verdict.mismatches.some((m) => m.repair === "v2_index_damage"),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest naming a version whose raw the cache still holds is tagged for a restore from the cache (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for (const path of await removeVersionFiles(root, join("2", "raw"))) {
        held.add(path);
      }
    },
    undefined,
    held,
  );
  assertEquals(held.size, 1);
  assert(
    verdict.mismatches.some((m) =>
      m.detail === "latest names a version the migration does not move" &&
      m.repair === "restore_from_cache"
    ),
    JSON.stringify(verdict.mismatches),
  );
  assert(
    !verdict.mismatches.some((m) => m.repair === "v2_index_damage"),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest naming the version whose metadata.yaml the cache still holds is tagged for a restore, though v2 cannot resolve it (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for (
        const path of await removeVersionFiles(
          root,
          join("2", "metadata.yaml"),
        )
      ) held.add(path);
    },
    undefined,
    held,
  );
  assertEquals(held.size, 1);
  assert(!verdict.ok);
  assert(
    verdict.mismatches.every((m) => m.repair !== "v2_index_damage"),
    JSON.stringify(verdict.mismatches),
  );
  assert(
    verdict.mismatches.some((m) =>
      m.path?.endsWith("/latest") && m.repair === "restore_from_cache"
    ),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest marker that cannot be read as a file reads as no marker, as a missing one does, instead of throwing (swamp-club#5867)", async () => {
  const verdictWith = (marker: (path: string) => Promise<void>) =>
    verifyFixture(
      [
        { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
        { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
      ] as V2StoreStep[],
      undefined,
      async (root) => {
        for await (
          const file of walkFs(join(root, "data"), { includeDirs: false })
        ) {
          if (file.name === "latest") {
            await Deno.remove(file.path);
            await marker(file.path);
          }
        }
      },
    );
  const unreadable = await verdictWith((path) => Deno.mkdir(path));
  const missing = await verdictWith(() => Promise.resolve());
  assertEquals(unreadable.ok, missing.ok);
  assertEquals(unreadable.mismatches, missing.mismatches);
});

Deno.test("verifyMigration: a version lost everywhere under a latest naming a cache-held version waits for the restore too, as doctor leaves the whole name (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 30, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      await removeVersionFiles(root, join("2", "metadata.yaml"));
      for (
        const path of await removeVersionFiles(
          root,
          join("3", "metadata.yaml"),
        )
      ) held.add(path);
    },
    undefined,
    held,
  );
  assert(!verdict.ok);
  assert(
    verdict.mismatches.some((m) =>
      m.path?.endsWith(`/2/metadata.yaml`) && m.repair === "restore_from_cache"
    ),
    JSON.stringify(verdict.mismatches),
  );
  assert(
    verdict.mismatches.every((m) => m.repair !== "v2_index_damage"),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: under a latest marker that names no version, a version lost everywhere stays the doctor's, beside a newer one the cache holds (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 30, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      for await (
        const file of walkFs(join(root, "data"), { includeDirs: false })
      ) {
        if (file.name === "latest") {
          await Deno.writeTextFile(file.path, "garbage");
        }
      }
      await removeVersionFiles(root, join("2", "raw"));
      for (
        const path of await removeVersionFiles(
          root,
          join("3", "raw"),
        )
      ) held.add(path);
    },
    undefined,
    held,
  );
  const tagOf = (version: string) =>
    verdict.mismatches.find((m) => m.path?.endsWith(`/${version}/raw`))?.repair;
  assertEquals(
    tagOf("2"),
    "v2_index_damage",
    JSON.stringify(verdict.mismatches),
  );
  assertEquals(
    tagOf("3"),
    "restore_from_cache",
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest naming a version the bucket lost whole, which the cache holds, waits for the restore with its name (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      await removeVersionFiles(root, join("1", "metadata.yaml"));
      for (const file of ["metadata.yaml", "raw"]) {
        for (
          const path of await removeVersionFiles(root, join("2", file))
        ) held.add(path);
      }
      for (const path of held) {
        await Deno.remove(join(root, dirname(path)));
        break;
      }
    },
    undefined,
    held,
  );
  assertEquals(held.size, 2);
  assert(!verdict.ok);
  assert(
    verdict.mismatches.every((m) => m.repair !== "v2_index_damage"),
    JSON.stringify(verdict.mismatches),
  );
  assert(
    verdict.mismatches.some((m) =>
      m.path?.endsWith("/1/metadata.yaml") && m.repair === "restore_from_cache"
    ),
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a latest marker the bucket lost is read from its cache copy, so its name waits for the restore as doctor leaves it (swamp-club#5867)", async () => {
  const run = async (withMarker: boolean) => {
    const held = new Set<string>();
    const markers = new Map<string, number>();
    const verdict = await verifyFixture(
      [
        { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
        { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
        { kind: "save", model: 0, name: 0, bytes: 30, keep: 5 },
      ] as V2StoreStep[],
      async (root) => {
        await removeVersionFiles(root, join("1", "metadata.yaml"));
        for (const path of await removeVersionFiles(root, join("3", "raw"))) {
          held.add(path);
        }
        for (const path of await removeVersionFiles(root, "latest")) {
          held.add(path);
          if (withMarker) markers.set(path, 3);
        }
      },
      undefined,
      held,
      markers,
    );
    return verdict.mismatches.find((m) => m.path?.endsWith("/1/metadata.yaml"))
      ?.repair;
  };
  assertEquals(await run(true), "restore_from_cache");
  assertEquals(await run(false), "v2_index_damage");
});

Deno.test("verifyMigration: a cache-held path of another version leaves a lost version's tag for the doctor repair (swamp-club#5867)", async () => {
  const held = new Set<string>();
  const verdict = await verifyFixture(
    [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 20, keep: 5 },
      { kind: "save", model: 0, name: 0, bytes: 30, keep: 5 },
    ] as V2StoreStep[],
    async (root) => {
      await removeVersionFiles(root, join("1", "metadata.yaml"));
      for (
        const path of await removeVersionFiles(root, join("2", "metadata.yaml"))
      ) {
        held.add(path);
      }
    },
    undefined,
    held,
  );
  const tags = new Map(
    verdict.mismatches.filter((m) => m.path?.endsWith("metadata.yaml"))
      .map((m) => [m.path!.split("/").at(-2), m.repair]),
  );
  assertEquals(
    tags.get("1"),
    "v2_index_damage",
    JSON.stringify(verdict.mismatches),
  );
  assertEquals(
    tags.get("2"),
    "restore_from_cache",
    JSON.stringify(verdict.mismatches),
  );
});

Deno.test("verifyMigration: a run start or auto-definition whose bytes differ from the moved file refuses, though its count matches (swamp-club#5378)", async () => {
  for (
    const [kind, dir] of [["run", "workflow-runs"], [
      "auto_definition",
      "auto-definitions",
    ]] as const
  ) {
    let changed = "";
    const verdict = await verifyFixture(
      [{ kind, model: 0, workflow: 0 }] as unknown as V2StoreStep[],
      undefined,
      async (root) => {
        for await (
          const file of walkFs(join(root, dir), { includeDirs: false })
        ) {
          if (kind === "run" && !file.path.includes("starts")) continue;
          await Deno.writeTextFile(file.path, "\n# changed\n", {
            append: true,
          });
          changed = file.path;
          break;
        }
      },
    );
    assert(changed !== "", `the fixture wrote no ${dir} file to change`);
    assert(!verdict.ok, `${kind}: ${JSON.stringify(verdict.checked)}`);
  }
});
