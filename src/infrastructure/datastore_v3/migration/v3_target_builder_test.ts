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
import { join, SEPARATOR } from "@std/path";
import {
  V2_RECORD_STEP_KINDS,
  type V2RecordStep,
  v2StoreFixture,
} from "./v2_store_fixture.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import { buildV3Target, MigrationBuildError } from "./v3_target_builder.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";

Deno.test("buildV3Target: every live v2 version lands in v3 with v2's bytes, versions and latest", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 70_000, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 30, keep: 10 },
    { kind: "delete_version", model: 0, name: 0, back: 1 },
    { kind: "save", model: 1, name: 2, bytes: 9000, keep: 10 },
    { kind: "append", model: 1, name: 2 },
  ]);
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const stagingDir = join(store.repoDir, "staging");
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir,
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(built.versions, 3);
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      const sha = await v3.recordSha256(
        "",
        PartitionKey.parse(entry.moved!.partition!),
        RecordKey.create(entry.moved!.key),
      );
      assertEquals(sha, entry.sha256, entry.path);
    }
    const vpc = manifest.moved().find((e) => e.data?.name === "vpc")!;
    const state = await v3.partitionState(
      "",
      PartitionKey.parse(vpc.moved!.partition!),
    );
    assertEquals([...state.versions("vpc")].sort(), [1, 3]);
  } finally {
    await v3.close();
  }
});

const MODEL = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11";
const WF = "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
const RUN = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";

Deno.test("buildV3Target: metadata that names another name or version than its path refuses the build, naming both, instead of committing a duplicate", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  // a manifest taken before the metadata changed, as a walk racing an edit has
  const manifest = (await walkV2Datastore(store.datastoreRoot)).manifest;
  const metadata = manifest.moved().find((e) =>
    e.moved!.kind === "data_metadata"
  )!;
  const path = join(store.datastoreRoot, metadata.path);
  await Deno.writeTextFile(
    path,
    (await Deno.readTextFile(path)).replace(/^name: .*$/m, "name: other"),
  );
  const refused = await assertRejects(
    () =>
      buildV3Target({
        v2Root: store.datastoreRoot,
        manifest,
        stagingDir: join(store.repoDir, "staging"),
        signal: AbortSignal.timeout(60_000),
      }),
    MigrationBuildError,
  );
  assertStringIncludes(refused.message, '"other"');
  assertStringIncludes(refused.message, `"${metadata.data!.name}" version 1`);
});

Deno.test("buildV3Target: outputs, runs, evaluated records, auto-definitions, the config tier and the lockfile land in v3 with v2's bytes", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  const files: Record<string, string> = {
    [`outputs/test/fixture/run/${MODEL}-2026-12-03T10-00-00-000Z.yaml`]:
      `id: 11111111-2222-4333-8444-555555555555\ndefinitionId: ${MODEL}\nmethodName: run\n`,
    [`workflow-runs/${WF}/workflow-run-${RUN}.yaml`]:
      `id: ${RUN}\nworkflowId: ${WF}\n`,
    [`workflow-runs/${WF}/starts/${RUN}/${"a".repeat(64)}.yaml`]: `step: one\n`,
    [`workflows-evaluated/runs/${RUN}/evaluated-workflow.yaml`]:
      `id: ${WF}\nname: deploy\n`,
    ["workflows-evaluated/workflow-deploy.yaml"]: `id: ${WF}\nname: deploy\n`,
    ["definitions-evaluated/test/fixture/vpc.yaml"]:
      `id: ${MODEL}\nname: vpc\n`,
    [`auto-definitions/test/fixture/${MODEL}.yaml`]:
      `id: ${MODEL}\nname: auto\n`,
    ["config/models/test/fixture/vpc.yaml"]: `id: ${MODEL}\nname: vpc\n`,
    ["config/workflows/workflow-deploy.yaml"]: `id: ${WF}\nname: deploy\n`,
    ["config/vaults/local/main.yaml"]: `id: ${RUN}\nname: main\n`,
    ["config/upstream_extensions.json"]: `{}`,
  };
  for (const [path, text] of Object.entries(files)) {
    const full = join(store.datastoreRoot, path);
    await Deno.mkdir(join(full, ".."), { recursive: true });
    await Deno.writeTextFile(full, text);
  }
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  assertEquals(manifest.refusals().map((e) => e.path), []);
  for (const path of Object.keys(files)) {
    assertEquals(manifest.get(path)?.moved !== undefined, true, path);
  }
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(built.records, Object.keys(files).length);
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      assertEquals(
        await v3.recordSha256(
          "",
          PartitionKey.parse(entry.moved!.partition!),
          RecordKey.create(entry.moved!.key),
        ),
        entry.sha256,
        entry.path,
      );
    }
  } finally {
    await v3.close();
  }
});

Deno.test("buildV3Target: every record kind v2's own repositories write moves with its bytes", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    ...V2_RECORD_STEP_KINDS.flatMap((kind) =>
      [0, 1].map((i) =>
        ({
          kind,
          model: i,
          workflow: i,
          vault: i,
          extension: i,
        }) as unknown as V2RecordStep
      )
    ),
  ]);
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  assertEquals(
    manifest.refusals().map((e) => `${e.path}: ${e.excluded!.detail}`),
    [],
  );
  const kinds = new Set(manifest.moved().map((e) => e.moved!.kind));
  for (
    const kind of [
      "output",
      "run_record",
      "run_start",
      "run_snapshot",
      "definition_evaluated",
      "workflow_evaluated",
      "config_definition",
      "config_workflow",
      "config_vault",
      "auto_definition",
      "lockfile",
    ] as const
  ) {
    assertEquals(kinds.has(kind), true, kind);
  }
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(60_000),
  });
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      assertEquals(
        await v3.recordSha256(
          "",
          PartitionKey.parse(entry.moved!.partition!),
          RecordKey.create(entry.moved!.key),
        ),
        entry.sha256,
        entry.path,
      );
    }
  } finally {
    await v3.close();
  }
});

Deno.test("buildV3Target: a name with 12,000 versions and a model with 12,000 outputs commit in chunks under the op limit", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 100_000 },
  ]);
  const { manifest: one } = await walkV2Datastore(store.datastoreRoot);
  const latest = one.moved().find((e) => e.moved!.kind === "data_latest")!;
  const nameDir = join(store.datastoreRoot, latest.path, "..");
  const versionOne = join(nameDir, "1");
  const metadata = await Deno.readTextFile(join(versionOne, "metadata.yaml"));
  assertEquals(/^version: 1$/m.test(metadata), true);
  for (let v = 2; v <= 12_000; v++) {
    const dir = join(nameDir, String(v));
    await Deno.mkdir(dir);
    await Deno.copyFile(join(versionOne, "raw"), join(dir, "raw"));
    await Deno.writeTextFile(
      join(dir, "metadata.yaml"),
      metadata.replace(/^version: 1$/m, `version: ${v}`),
    );
  }
  await Deno.writeTextFile(join(nameDir, "latest"), "12000");
  const outputs = join(store.datastoreRoot, "outputs/test/fixture/run");
  await Deno.mkdir(outputs, { recursive: true });
  for (let i = 0; i < 12_000; i++) {
    await Deno.writeTextFile(
      join(outputs, `${MODEL}-${String(i).padStart(6, "0")}.yaml`),
      `id: ${crypto.randomUUID()}\ndefinitionId: ${MODEL}\nmethodName: run\n`,
    );
  }
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  assertEquals(manifest.refusals().length, 0);
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(300_000),
  });
  assertEquals(built.versions, 12_000);
  assertEquals(built.records, 12_000);
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      assertEquals(
        await v3.recordSha256(
          "",
          PartitionKey.parse(entry.moved!.partition!),
          RecordKey.create(entry.moved!.key),
        ),
        entry.sha256,
        entry.path,
      );
    }
  } finally {
    await v3.close();
  }
});

Deno.test("buildV3Target: an empty or garbage latest marker means the highest version, as v2 reads it, and keeps its bytes", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 11, keep: 10 },
    { kind: "save", model: 1, name: 1, bytes: 12, keep: 10 },
  ]);
  const { manifest: first } = await walkV2Datastore(store.datastoreRoot);
  const markers = first.moved().filter((e) => e.moved!.kind === "data_latest");
  assertEquals(markers.length, 2);
  await Deno.writeTextFile(join(store.datastoreRoot, markers[0].path), "");
  await Deno.writeTextFile(join(store.datastoreRoot, markers[1].path), "x\n");
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(60_000),
  });
  const v3 = SqliteCommitStore.open(built.commitsDbPath);
  try {
    for (const entry of manifest.moved()) {
      assertEquals(
        await v3.recordSha256(
          "",
          PartitionKey.parse(entry.moved!.partition!),
          RecordKey.create(entry.moved!.key),
        ),
        entry.sha256,
        entry.path,
      );
    }
  } finally {
    await v3.close();
  }
});

async function latestMarkers(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.name === "latest") found.push(path);
      else if (entry.isDirectory && !entry.isSymlink) await walk(path);
    }
  };
  await walk(join(root, "data"));
  return found;
}

Deno.test("buildV3Target: a name whose latest marker names an older version is reported, and built as v2 reads it (swamp-club#5566)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 20, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 30, keep: 10 },
    { kind: "save", model: 1, name: 1, bytes: 10, keep: 10 },
  ]);
  const healthy = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest: (await walkV2Datastore(store.datastoreRoot)).manifest,
    stagingDir: join(store.repoDir, "staging-healthy"),
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(healthy.backwardsLatest, []);
  const marker = (await latestMarkers(store.datastoreRoot)).find((p) =>
    p.includes(`${SEPARATOR}vpc${SEPARATOR}`)
  )!;
  await Deno.remove(marker, { recursive: true });
  await Deno.writeTextFile(marker, "1");
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(
    built.backwardsLatest.map((b) => [b.name, b.latest, b.greatest]),
    [["vpc", 1, 3]],
  );
});

Deno.test("buildV3Target: versions over a name's declared garbageCollection count are reported for v3's first retention pass, and all are still built (swamp-club#5567)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 2 },
    { kind: "save", model: 0, name: 0, bytes: 20, keep: 2 },
    { kind: "save", model: 0, name: 0, bytes: 30, keep: 2 },
    { kind: "save", model: 0, name: 0, bytes: 40, keep: 2 },
    { kind: "save", model: 1, name: 1, bytes: 10, keep: 10 },
  ]);
  const built = await buildV3Target({
    v2Root: store.datastoreRoot,
    manifest: (await walkV2Datastore(store.datastoreRoot)).manifest,
    stagingDir: join(store.repoDir, "staging"),
    signal: AbortSignal.timeout(60_000),
  });
  assertEquals(built.versions, 5);
  assertEquals(built.overDeclaredLimit.total, 2);
  assertEquals(
    built.overDeclaredLimit.names.map((n) => [n.versions, n.limit, n.trimmed]),
    [[4, 2, 2]],
  );
});
