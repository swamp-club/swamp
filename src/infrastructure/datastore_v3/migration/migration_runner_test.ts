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
import { DatabaseSync } from "node:sqlite";
import { exists, walk } from "@std/fs";
import { join } from "@std/path";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import { DATASTORE_FORMAT_MARKER_FILE } from "../../../domain/datastore/datastore_format.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { v3NamespacedStore } from "../v3_datastore_binding.ts";
import { ControlPlaneScheduleStateRepository } from "../../persistence/control_plane_schedule_state_repository.ts";
import {
  V2_RECORD_STEP_KINDS,
  type V2RecordStep,
  v2StoreFixture,
} from "./v2_store_fixture.ts";
import {
  cutOverMigration,
  CutoverStoppedForTesting,
  MigrationRefusedError,
  MISMATCHES_FILE,
  rehearseMigration,
  revertMigration,
  runDirOf,
} from "./migration_runner.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import {
  FreezeRefusedError,
  otherSwampProcesses,
  parseProcessTable,
} from "./v2_freeze.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { ModelChanges } from "../../../domain/datastore_v3/repository_changes.ts";
import { v3SharedCommitsDbPath } from "../v3_datastore.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { readModelStateDir } from "../record_path_guard.ts";
import { LEFT_IN_V3_FILE, type LeftInV3 } from "./left_in_v3.ts";
import {
  modelCommit,
  savePut,
  versionOp,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";

/** a local filesystem, so the walk trusts stats without reading the mount table */
const localFilesystem = () => Promise.resolve("apfs");

const noOthers = () => Promise.resolve([]);

const CONTROL_KEYS: Record<string, string> = {
  "federation/link/instances/hub-1.json": '{"hub":"https://hub.example"}',
  "federation/tokens/peer-a": "token-a",
  "parked/run-1.json": '{"runId":"run-1"}',
  "schedule-pauses/wf-1.json": '{"paused":true}',
  "token-secrets/encryption-key": "key-bytes",
  "token-secrets/tok-1": "sealed-secret",
};

/** every key and its bytes, read through the store serve uses */
async function controlPlaneOf(root: string, v3 = false) {
  const plain = new FileSystemControlPlaneStore(root);
  const store = v3 ? v3NamespacedStore(plain, "") : plain;
  const out: Record<string, string> = {};
  for (
    const prefix of [
      "federation/",
      "parked/",
      "schedule-pauses/",
      "schedule-states/",
      "token-secrets/",
    ]
  ) {
    for (const key of await store.list(prefix)) {
      out[key] = new TextDecoder().decode((await store.get(key))!);
    }
  }
  return out;
}

async function withRepo(
  fn: (
    store: Awaited<ReturnType<typeof v2StoreFixture>>,
    setupFor: (runId: string, target: string) => {
      repoDir: string;
      v2Root: string;
      layout: "checkout";
      targetPath: string;
      runId: string;
    },
  ) => Promise<void>,
) {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 200_000, keep: 10 },
    { kind: "save", model: 1, name: 1, bytes: 50, keep: 10 },
    ...V2_RECORD_STEP_KINDS.map((kind) =>
      ({
        kind,
        model: 0,
        workflow: 0,
        vault: 0,
        extension: 0,
      }) as unknown as V2RecordStep
    ),
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  await Deno.mkdir(join(store.datastoreRoot, "config/pulled-extensions"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(store.datastoreRoot, "config/pulled-extensions/x.ts"),
    "export {};",
  );
  const control = new FileSystemControlPlaneStore(store.datastoreRoot);
  await new ControlPlaneScheduleStateRepository(control).save({
    workflowId: "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e",
    workflowName: "nightly",
    lastEvaluatedFireTime: "2026-12-03T00:00:00.000Z",
    cronExpression: "0 0 * * *",
  });
  for (const [key, text] of Object.entries(CONTROL_KEYS)) {
    await control.put(key, new TextEncoder().encode(text));
  }
  await fn(store, (runId, target) => ({
    repoDir: store.repoDir,
    v2Root: store.datastoreRoot,
    layout: "checkout",
    targetPath: join(store.repoDir, target),
    runId,
  }));
}

async function datastoreBlock(repoDir: string) {
  return (await new RepoMarkerRepository().read(RepoPath.create(repoDir)))
    ?.datastore;
}

Deno.test("migration runner: rehearse, cut over, revert and cut over again", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const first = setupFor("run-1", "v3-a");
    const rehearsal = await rehearseMigration(first, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.refusals, []);
    assertEquals(rehearsal.versions, 3);

    await store.apply([{
      kind: "save",
      model: 1,
      name: 1,
      bytes: 60,
      keep: 10,
    }]);
    const cut = await cutOverMigration(first, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.versions, 4);
    assertEquals(cut.changedSinceRehearsal > 0, true);
    assertEquals(
      await exists(join(first.targetPath, DATASTORE_FORMAT_MARKER_FILE)),
      true,
    );
    assertEquals(await exists(join(store.datastoreRoot, "data")), false);
    assertEquals(
      await exists(join(store.datastoreRoot, "config/pulled-extensions/x.ts")),
      true,
    );
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
    assertEquals(cut.controlPlaneFiles, Object.keys(CONTROL_KEYS).length + 1);
    assertEquals(
      await controlPlaneOf(first.targetPath, true),
      await controlPlaneOf(store.datastoreRoot),
    );
    assertEquals(
      (await new ControlPlaneScheduleStateRepository(
        v3NamespacedStore(
          new FileSystemControlPlaneStore(first.targetPath),
          "",
        ),
      ).list()).map((state) => state.workflowName),
      ["nightly"],
    );
    const run = JSON.parse(
      await Deno.readTextFile(
        join(store.repoDir, ".swamp/migrate-v3/run-1/run.json"),
      ),
    );
    assertEquals(run.state, "switched");
    assertEquals(run.cutover.cursor > 0, true);
    const outputs = await Array.fromAsync(
      walk(join(store.datastoreRoot, "outputs"), { includeDirs: false }),
    );
    assertEquals(outputs.filter((e) => e.name.endsWith(".yaml")), []);
    assertEquals(
      await exists(
        join(store.datastoreRoot, "config/upstream_extensions.json"),
      ),
      false,
    );

    const reverted = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assertEquals(reverted.restored.length > 0, true);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await datastoreBlock(store.repoDir), undefined);
    assertEquals(
      await exists(
        join(store.datastoreRoot, "config/upstream_extensions.json"),
      ),
      true,
    );

    const second = setupFor("run-2", "v3-b");
    await rehearseMigration(second, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const again = await cutOverMigration(second, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(again.versions, 4);
    assertEquals(
      await controlPlaneOf(second.targetPath, true),
      await controlPlaneOf(store.datastoreRoot),
    );
  });
});

Deno.test("migration runner: a v2 write during the cut-over rolls back to v2", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const before = await datastoreBlock(store.repoDir);
    let calls = 0;
    let lateScan = 0;
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: async () => {
            // the second scan runs after the switch: a writer that slipped in
            if (++lateScan === 2) {
              await store.apply([
                { kind: "save", model: 0, name: 0, bytes: 7, keep: 10 },
              ]);
            }
            return [];
          },
          verify: () => {
            calls++;
            return Promise.resolve({ ok: true, mismatches: [] });
          },
        }),
      MigrationRefusedError,
    );
    assertEquals(calls, 1);
    assertEquals(await datastoreBlock(store.repoDir), before);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await exists(setup.targetPath), false);
    const rehearsed = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    })
      .catch((error) => error);
    assertEquals(rehearsed instanceof Error, false, String(rehearsed));
  });
});

Deno.test("migration runner: a verifier mismatch refuses before anything changes", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          verify: () =>
            Promise.resolve({ ok: false, mismatches: ["x: differs"] }),
        }),
      MigrationRefusedError,
      "x: differs",
    );
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await exists(setup.targetPath), false);
    assertEquals(await datastoreBlock(store.repoDir), undefined);
  });
});

Deno.test({
  name:
    "migration runner: the control plane is copied no wider than its source, keys at 0600 and directories at 0700 at most (swamp-club#5378)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withRepo(async (store, setupFor) => {
      const source = join(store.datastoreRoot, "_control");
      // a v2 store's writes take the umask, so its secrets may be readable
      await Deno.chmod(source, 0o755);
      await Deno.chmod(join(source, "token-secrets"), 0o750);
      await Deno.chmod(join(source, "token-secrets", "encryption-key"), 0o644);
      await Deno.chmod(join(source, "token-secrets", "tok-1"), 0o600);
      await Deno.chmod(join(source, "parked", "run-1.json"), 0o400);
      const signal = AbortSignal.timeout(120_000);
      const setup = setupFor("run-modes", "v3-modes");
      await rehearseMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
      });
      await cutOverMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
        scan: noOthers,
      });

      // serve on v3 reads the solo namespace's keys under ns/_
      const target = join(setup.targetPath, "_control", "ns", "_");
      const modeOf = async (path: string) =>
        ((await Deno.stat(path)).mode ?? 0) & 0o777;
      for (
        const above of [
          join(setup.targetPath, "_control"),
          join(setup.targetPath, "_control", "ns"),
        ]
      ) {
        assertEquals((await modeOf(above)) & ~0o700, 0, above);
      }
      let files = 0;
      for await (const entry of walk(target)) {
        const relative = entry.path.slice(target.length);
        const from = join(source, relative);
        const mode = await modeOf(entry.path);
        const sourceMode = await modeOf(from);
        const cap = entry.isDirectory ? 0o700 : 0o600;
        assertEquals(
          mode & ~sourceMode,
          0,
          `${relative} wider than its source`,
        );
        assertEquals(
          mode & ~cap,
          0,
          `${relative} wider than ${cap.toString(8)}`,
        );
        if (entry.isFile) files++;
      }
      assertEquals(files > 0, true);
      assertEquals(
        await modeOf(join(target, "token-secrets", "encryption-key")),
        0o600,
      );
      assertEquals(await modeOf(join(target, "parked", "run-1.json")), 0o400);
      assertEquals(await modeOf(join(target, "token-secrets")), 0o700 & 0o750);
    });
  },
});

Deno.test("migration runner: a signal after the switch rolls back to v2 before the cut-over ends", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal: AbortSignal.timeout(120_000),
    });
    const before = await datastoreBlock(store.repoDir);
    const abort = new AbortController();
    let scans = 0;
    await assertRejects(() =>
      cutOverMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal: abort.signal,
        scan: () => {
          // the second scan runs after the target is installed and the
          // config switched: the operator's Ctrl-C lands here
          if (++scans === 2) abort.abort();
          return Promise.resolve([]);
        },
      })
    );
    assertEquals(scans, 2);
    assertEquals(await datastoreBlock(store.repoDir), before);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await exists(setup.targetPath), false);
  });
});

Deno.test("migration runner: a move aside that fails part-way rolls back with every v2 record where it was", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const before = await datastoreBlock(store.repoDir);
    const output = (await Array.fromAsync(
      walk(join(store.datastoreRoot, "outputs"), { includeDirs: false }),
    )).find((e) => e.name.endsWith(".yaml"))!;
    const relative = output.path.slice(store.datastoreRoot.length + 1);
    // a non-empty directory where the output's move lands makes that rename
    // fail after data/ and the other directories have already moved
    const blocker = join(runDirOf(store.repoDir, "run-1"), "v2", relative);
    await Deno.mkdir(join(blocker, "x"), { recursive: true });
    await assertRejects(() =>
      cutOverMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
        scan: noOthers,
      })
    );
    assertEquals(await datastoreBlock(store.repoDir), before);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await exists(output.path), true);
    assertEquals(await exists(setup.targetPath), false);
    const after = await walkV2Datastore(store.datastoreRoot);
    assertEquals(after.manifest.moved().length > 0, true);
    const strays = await Array.fromAsync(
      Deno.readDir(runDirOf(store.repoDir, "run-1")),
    );
    assertEquals(
      strays.filter((e) => e.name.startsWith("strays-")).length <= 1,
      true,
    );
  });
});

Deno.test("migration runner: a revert re-run after a partial revert finishes without setting v2 aside", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const v2Before = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().filter((e) => e.moved!.kind !== "control_plane")
      .map((e) => `${e.path}=${e.sha256}`).sort();
    await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    // a revert that died after bringing data/ back
    await Deno.remove(join(store.datastoreRoot, "data"), { recursive: true })
      .catch(() => {});
    await Deno.rename(
      join(runDirOf(store.repoDir, "run-1"), "v2", "data"),
      join(store.datastoreRoot, "data"),
    );
    await revertMigration(store.repoDir, "run-1", { scan: noOthers });
    const v2After = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().filter((e) => e.moved!.kind !== "control_plane")
      .map((e) => `${e.path}=${e.sha256}`).sort();
    assertEquals(v2After, v2Before);
  });
});

Deno.test("migration runner: a run id that is a path, a changed target and a symlinked control plane key refuse", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    await assertRejects(
      () =>
        rehearseMigration(setupFor("../escape", "v3"), {
          filesystemTypeOf: localFilesystem,
          signal,
        }),
      MigrationRefusedError,
      "run id",
    );
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(
          { ...setup, targetPath: join(store.repoDir, "other") },
          { filesystemTypeOf: localFilesystem, signal, scan: noOthers },
        ),
      MigrationRefusedError,
      "was rehearsed for",
    );
    if (Deno.build.os !== "windows") {
      await Deno.symlink(
        join(store.datastoreRoot, "_control", "parked", "run-1.json"),
        join(store.datastoreRoot, "_control", "parked", "link.json"),
        { type: "file" },
      );
      await assertRejects(
        () =>
          cutOverMigration(setup, {
            filesystemTypeOf: localFilesystem,
            signal,
            scan: noOthers,
          }),
        MigrationRefusedError,
      );
      assertEquals(await exists(setup.targetPath), false);
      assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    }
  });
});

Deno.test("migration runner: a version v2's catalog marks pending stays out of the move and the guard agrees", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    // a deferred write in flight: the next version's files are written and
    // its catalog row is pending, while latest still names the one before
    const nameDir = join(
      store.datastoreRoot,
      "data/test/fixture/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11/vpc",
    );
    const latest = Number(await Deno.readTextFile(join(nameDir, "latest")));
    const next = latest + 1;
    await Deno.mkdir(join(nameDir, String(next)));
    await Deno.copyFile(
      join(nameDir, String(latest), "raw"),
      join(nameDir, String(next), "raw"),
    );
    await Deno.writeTextFile(
      join(nameDir, String(next), "metadata.yaml"),
      (await Deno.readTextFile(
        join(nameDir, String(latest), "metadata.yaml"),
      )).replace(/^version: \d+$/m, `version: ${next}`),
    );
    const db = new DatabaseSync(
      join(store.datastoreRoot, "data", "_catalog.db"),
    );
    try {
      db.exec(
        `CREATE TEMP TABLE pending AS SELECT * FROM catalog WHERE data_name = 'vpc' AND version = ${latest};
         UPDATE pending SET version = ${next}, is_pending = 1;
         INSERT INTO catalog SELECT * FROM pending;`,
      );
    } finally {
      db.close();
    }
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.counts.excluded.pending_version > 0, true);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.counts.excluded.pending_version > 0, true);
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
  });
});

for (const step of ["installed", "moved", "switched"] as const) {
  Deno.test(`migration runner: a cut-over that dies after ${step} is finished by revert, with v2 back exactly`, async () => {
    await withRepo(async (store, setupFor) => {
      const signal = AbortSignal.timeout(120_000);
      const setup = setupFor("run-1", "v3");
      await rehearseMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
      });
      const fingerprint = async () =>
        (await walkV2Datastore(store.datastoreRoot)).manifest.moved()
          .map((e) => `${e.path}=${e.sha256}`).sort();
      const v2Before = await fingerprint();
      const configBefore = await datastoreBlock(store.repoDir);
      await assertRejects(
        () =>
          cutOverMigration(setup, {
            filesystemTypeOf: localFilesystem,
            signal,
            scan: noOthers,
            stopAfterForTesting: step,
          }),
        CutoverStoppedForTesting,
      );
      const died = JSON.parse(
        await Deno.readTextFile(
          join(runDirOf(store.repoDir, "run-1"), "run.json"),
        ),
      );
      assertEquals(died.state, "switching");
      const report = await revertMigration(store.repoDir, "run-1", {
        scan: noOthers,
      });
      assertEquals(report.finishedCutover, true);
      assertEquals(await fingerprint(), v2Before);
      assertEquals(await datastoreBlock(store.repoDir), configBefore);
      assertEquals(await exists(setup.targetPath), false);
      const again = await cutOverMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
        scan: noOthers,
      });
      assertEquals(again.versions > 0, true);
      assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
    });
  });
}

Deno.test("migration runner: a rehearsal refuses when the target's disk is short, and changes nothing", async () => {
  await withRepo(async (_store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal: AbortSignal.timeout(120_000),
          freeBytes: () => Promise.resolve(1024),
        }),
      MigrationRefusedError,
      "MB free",
    );
    assertEquals(await exists(setup.targetPath), false);
    assertEquals(await exists(`${setup.targetPath}.migrate-v3-staging`), false);
  });
});

Deno.test("migration runner: a version floor in a model with no data left is carried, with no flag needed", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    // a model that holds no data any more: its placeholder borrows another's
    const empty = join(
      store.datastoreRoot,
      "data/test/fixture/9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
    );
    await Deno.mkdir(empty, { recursive: true });
    await Deno.writeTextFile(join(empty, "gone..version-floor"), "9\n");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.droppedFloors, []);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.versions > 0, true);
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
  });
});

Deno.test("migration runner: a repeat rehearsal frees its old staging copy before checking disk space", async () => {
  await withRepo(async (_store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const staging = `${setup.targetPath}.migrate-v3-staging`;
    assertEquals(await exists(staging), true);
    let stagingAtCheck: boolean | undefined;
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      freeBytes: async () => {
        stagingAtCheck = await exists(staging);
        return Number.MAX_SAFE_INTEGER;
      },
    });
    assertEquals(stagingAtCheck, false);
  });
});

Deno.test("migration runner: a cut-over that dies after marking v3 is reverted as a switch, keeping the target and counting what v3 wrote", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const configBefore = await datastoreBlock(store.repoDir);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          stopAfterForTesting: "marked",
        }),
      CutoverStoppedForTesting,
    );
    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assertEquals(report.finishedCutover, false);
    assertEquals(report.commitsAfterSwitch, 0);
    assertEquals(report.leftInV3?.controlPlaneUnchecked, true);
    assertEquals(
      await exists(join(setup.targetPath, DATASTORE_FORMAT_MARKER_FILE)),
      true,
    );
    assertEquals(await datastoreBlock(store.repoDir), configBefore);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(store.repoDir, "run-1"), "run.json"),
      ),
    );
    assertEquals(run.state, "reverted");
  });
});

async function cutOver(
  setupFor: Parameters<Parameters<typeof withRepo>[0]>[1],
): Promise<ReturnType<typeof setupFor>> {
  const signal = AbortSignal.timeout(120_000);
  const setup = setupFor("run-1", "v3");
  await rehearseMigration(setup, { filesystemTypeOf: localFilesystem, signal });
  await cutOverMigration(setup, {
    filesystemTypeOf: localFilesystem,
    signal,
    scan: noOthers,
  });
  return setup;
}

/** commits v3 writes after the switch, as a serve on it would */
async function commitOnV3(targetPath: string, count: number): Promise<void> {
  const store = SqliteCommitStore.open(v3SharedCommitsDbPath(targetPath));
  try {
    for (let seq = 1; seq <= count; seq++) {
      await store.append(
        modelCommit(seq, [await savePut("a", seq), versionOp("a", seq)], {
          principal: "user:alice",
          txnId: crypto.randomUUID(),
        }),
      );
    }
  } finally {
    await store.close();
  }
}

async function readLeftInV3(repoDir: string): Promise<LeftInV3> {
  return JSON.parse(
    await Deno.readTextFile(join(runDirOf(repoDir, "run-1"), LEFT_IN_V3_FILE)),
  );
}

Deno.test("migration runner: a filesystem revert after v3 has commits of its own lists them and the control plane keys changed since, before restoring v2", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = await cutOver(setupFor);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(store.repoDir, "run-1"), "run.json"),
      ),
    );
    await commitOnV3(setup.targetPath, 3);
    const control = v3NamespacedStore(
      new FileSystemControlPlaneStore(setup.targetPath),
      "",
    );
    await control.put(
      "schedule-pauses/after-switch",
      new TextEncoder().encode("{}"),
    );
    // v3's own records, which a v2 serve never reads, are not listed
    await control.put("leader/after-switch", new TextEncoder().encode("{}"));
    await control.put(
      "leases/2/after-switch",
      new TextEncoder().encode("{}"),
    );
    // a coarse clock could stamp the write in the cut-over's own second
    const later = new Date(Date.parse(run.cutover.at) + 60_000);
    for await (
      const file of walk(join(setup.targetPath, "_control"), {
        includeDirs: false,
        match: [/after-switch$/],
      })
    ) {
      await Deno.utime(file.path, later, later);
    }

    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });

    assertEquals(report.commitsAfterSwitch, 3);
    assertEquals(report.leftInV3?.commits, 3);
    assertEquals(report.leftInV3?.folded, 0);
    assertEquals(report.leftInV3?.controlPlaneKeys, 1);
    assertEquals(
      report.leftInV3?.file,
      join(runDirOf(store.repoDir, "run-1"), LEFT_IN_V3_FILE),
    );
    const left = await readLeftInV3(store.repoDir);
    assertEquals(left.switchCursor, run.cutover.cursor);
    assertEquals(left.headCursor, run.cutover.cursor + 3);
    assertEquals(
      left.commits.map((c) => c.cursor),
      [1, 2, 3].map((n) => run.cutover.cursor + n),
    );
    assertEquals(left.commits[0].principal, "user:alice");
    assertEquals(left.commits[0].kind, "model");
    assertEquals(left.controlPlaneKeys, [
      "_control/schedule-pauses/after-switch",
    ]);
    assertEquals(await exists(v3SharedCommitsDbPath(setup.targetPath)), true);
  });
});

Deno.test("migration runner: a revert straight after the cut-over lists nothing, though the cut-over copied the control plane", async () => {
  await withRepo(async (store, setupFor) => {
    await cutOver(setupFor);
    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assertEquals(report.leftInV3?.commits, 0);
    assertEquals(report.leftInV3?.controlPlaneKeys, 0);
    const left = await readLeftInV3(store.repoDir);
    assertEquals(left.commits, []);
    assertEquals(left.controlPlaneKeys, []);
  });
});

Deno.test("migration runner: a revert after v3 compacted some of its own commits lists the rest and counts the folded ones", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = await cutOver(setupFor);
    await commitOnV3(setup.targetPath, 4);
    const v3 = SqliteCommitStore.open(v3SharedCommitsDbPath(setup.targetPath));
    let switchCursor: number;
    try {
      switchCursor = v3.highWaterMark().cursor - 4;
      await v3.compactHistory(switchCursor + 2);
    } finally {
      await v3.close();
    }
    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assertEquals(report.commitsAfterSwitch, 4);
    assertEquals(report.leftInV3?.folded, 2);
    assertEquals(report.leftInV3?.commits, 2);
    assertEquals(
      (await readLeftInV3(store.repoDir)).commits.map((c) => c.cursor),
      [switchCursor + 3, switchCursor + 4],
    );
  });
});

Deno.test("migration runner: a filesystem revert whose listing fails still restores v2, says why, and leaves no partial list", async () => {
  await withRepo(async (store, setupFor) => {
    const configBefore = await datastoreBlock(store.repoDir);
    const setup = await cutOver(setupFor);
    await commitOnV3(setup.targetPath, 2);
    const db = new DatabaseSync(v3SharedCommitsDbPath(setup.targetPath));
    try {
      db.prepare(
        "UPDATE commits SET body = '{}' WHERE cursor = (SELECT MAX(cursor) FROM commits)",
      ).run();
    } finally {
      db.close();
    }
    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assert(report.leftInV3Unlisted !== undefined);
    assertEquals(report.leftInV3, undefined);
    assertEquals(report.commitsAfterSwitch, 2);
    assertEquals(await datastoreBlock(store.repoDir), configBefore);
    const left = await Array.fromAsync(
      Deno.readDir(runDirOf(store.repoDir, "run-1")),
    );
    assertEquals(
      left.filter((e) => e.name.startsWith(LEFT_IN_V3_FILE)),
      [],
    );
  });
});

Deno.test("migration runner: a switch that cannot be recorded rolls back to v2", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const configBefore = await datastoreBlock(store.repoDir);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          failRecordingSwitchForTesting: true,
        }),
      Error,
      "recording the switch failed",
    );
    assertEquals(await datastoreBlock(store.repoDir), configBefore);
    assertEquals(await exists(join(store.datastoreRoot, "data")), true);
    assertEquals(await exists(setup.targetPath), false);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(store.repoDir, "run-1"), "run.json"),
      ),
    );
    assertEquals(run.state, "rehearsed");
  });
});

Deno.test("migration runner: after a cut-over dies, cut-over and rehearse of any run point to revert", async () => {
  await withRepo(async (_store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          stopAfterForTesting: "moved",
        }),
      CutoverStoppedForTesting,
    );
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "migrate-v3 revert --run run-1",
    );
    await assertRejects(
      () =>
        rehearseMigration(setup, { filesystemTypeOf: localFilesystem, signal }),
      MigrationRefusedError,
      "migrate-v3 revert --run run-1",
    );
    await assertRejects(
      () =>
        rehearseMigration(setupFor("run-2", "v3-other"), {
          filesystemTypeOf: localFilesystem,
          signal,
        }),
      MigrationRefusedError,
      "migrate-v3 revert --run run-1",
    );
  });
});

Deno.test("migration runner: while one run's cut-over is stopped part-way, another rehearsed run cannot cut over or revert, and an unreadable run record counts as stopped", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const other = setupFor("run-2", "v3-b");
    await rehearseMigration(other, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const setup = setupFor("run-1", "v3-a");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          stopAfterForTesting: "installed",
        }),
      CutoverStoppedForTesting,
    );
    await assertRejects(
      () =>
        cutOverMigration(other, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "migrate-v3 revert --run run-1",
    );
    assertEquals(await exists(other.targetPath), false);
    await revertMigration(store.repoDir, "run-1", { scan: noOthers });

    // a record half-written by a dying process reads as a stopped run
    await Deno.writeTextFile(
      join(runDirOf(store.repoDir, "run-1"), "run.json"),
      '{"v":1,"st',
    );
    await assertRejects(
      () =>
        cutOverMigration(other, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "migrate-v3 revert --run run-1",
    );
  });
});

Deno.test("migration runner: a read model built in the checkout during a cut-over is set aside by the rollback, so the next cut-over goes through", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    let scans = 0;
    // the scan just before the guard: a v3 command started its read model
    const lateReadModel = async () => {
      scans++;
      if (scans === 2) {
        await Deno.mkdir(readModelStateDir(store.repoDir), { recursive: true });
      }
      return [];
    };
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: lateReadModel,
        }),
      MigrationRefusedError,
      "rolled back",
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.versions > 0, true);
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
  });
});

Deno.test("migration runner: a production store's leftovers (an empty latest, a stale pid, empty claim dirs, a summary index, a probe file) cut over cleanly", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const root = store.datastoreRoot;
    const marker = (await walkV2Datastore(root)).manifest.moved()
      .find((e) => e.moved!.kind === "data_latest")!;
    await Deno.writeTextFile(join(root, marker.path), "");
    await Deno.writeTextFile(join(root, "serve.pid"), "12345\n");
    await Deno.writeTextFile(join(root, "serve.pid.json"), '{"pid":12345}');
    await Deno.writeTextFile(join(root, "retention-last-attempt.json"), "{}");
    await Deno.writeTextFile(
      join(root, ".swamp-health-check-6d7669b7-1099-438a-a722-8bc26d5dc25c"),
      "health-check",
    );
    await Deno.mkdir(join(root, "_output_summaries", "v1"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(root, "_output_summaries", "v1", "a.ndjson"),
      "",
    );
    await Deno.mkdir(join(root, "workflow-run-claims", crypto.randomUUID()), {
      recursive: true,
    });
    const setup = setupFor("run-1", "v3");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.refusals, []);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.versions > 0, true);
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
    assertEquals(await exists(join(root, "serve.pid")), true);
    assertEquals(
      await exists(join(root, "_output_summaries", "v1", "a.ndjson")),
      true,
    );
  });
});

async function externalLayout(
  store: Awaited<ReturnType<typeof v2StoreFixture>>,
): Promise<string> {
  // the datastore moves out of the checkout; serve's control plane stays in it
  const external = join(store.repoDir, "external-store");
  await Deno.mkdir(external);
  for (
    const dir of [
      "data",
      "outputs",
      "workflow-runs",
      "workflows-evaluated",
      "definitions-evaluated",
      "auto-definitions",
      "config",
    ]
  ) {
    if (await exists(join(store.datastoreRoot, dir))) {
      await Deno.rename(join(store.datastoreRoot, dir), join(external, dir));
    }
  }
  return external;
}

Deno.test("migration runner: with an external datastore, serve's control plane in the checkout is listed, copied and guarded", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const external = await externalLayout(store);
    const setup = {
      ...setupFor("run-1", "v3"),
      v2Root: external,
      layout: "external" as const,
    };
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    let scans = 0;
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: async () => {
            if (++scans === 2) {
              await new FileSystemControlPlaneStore(store.datastoreRoot).put(
                "parked/late.json",
                new TextEncoder().encode("{}"),
              );
            }
            return [];
          },
        }),
      MigrationRefusedError,
      "rolled back",
    );
    await new FileSystemControlPlaneStore(store.datastoreRoot).delete(
      "parked/late.json",
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.controlPlaneFiles, Object.keys(CONTROL_KEYS).length + 1);
    assertEquals(
      await controlPlaneOf(setup.targetPath, true),
      await controlPlaneOf(store.datastoreRoot),
    );
  });
});

Deno.test("migration runner: a staging directory holding files a migration never writes is not removed", async () => {
  await withRepo(async (_store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    const staging = `${setup.targetPath}.migrate-v3-staging`;
    await Deno.mkdir(staging, { recursive: true });
    await Deno.writeTextFile(join(staging, "mine.txt"), "keep me");
    await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal: AbortSignal.timeout(120_000),
        }),
      MigrationRefusedError,
      "not removed",
    );
    assertEquals(await Deno.readTextFile(join(staging, "mine.txt")), "keep me");
  });
});

Deno.test("migration runner: a revert leaves v2's own excluded files where they were", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    const indexes = (await Array.fromAsync(
      walk(join(store.datastoreRoot, "workflow-runs"), { includeDirs: false }),
    )).filter((e) => e.name.startsWith(".runs-index")).map((e) => e.path);
    assertEquals(indexes.length > 0, true);
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    await revertMigration(store.repoDir, "run-1", { scan: noOthers });
    for (const path of indexes) assertEquals(await exists(path), true, path);
  });
});

Deno.test("migration runner: a torn write (a name whose only version is empty files, with an empty latest) is reported by the rehearsal and refuses the cut-over", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const torn = join(
      store.datastoreRoot,
      "data/test/fixture/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11/torn-log",
    );
    await Deno.mkdir(join(torn, "1"), { recursive: true });
    await Deno.writeTextFile(join(torn, "1", "raw"), "");
    await Deno.writeTextFile(join(torn, "1", "metadata.yaml"), "");
    await Deno.writeTextFile(join(torn, "latest"), "");
    const setup = setupFor("run-1", "v3");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(
      rehearsal.refusals.filter((r) => r.includes("torn-log")).length,
      3,
      rehearsal.refusals.join("\n"),
    );
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "cannot be moved",
    );
  });
});

Deno.test("migration runner: a torn newest version refuses its name's latest too, and the rehearsal still reports cleanly", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const marker = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().find((e) => e.moved!.kind === "data_latest")!;
    const nameDir = join(store.datastoreRoot, marker.path, "..");
    const latest = Number(await Deno.readTextFile(join(nameDir, "latest")));
    await Deno.mkdir(join(nameDir, String(latest + 1)));
    await Deno.writeTextFile(join(nameDir, String(latest + 1), "raw"), "");
    await Deno.writeTextFile(
      join(nameDir, String(latest + 1), "metadata.yaml"),
      "",
    );
    await Deno.writeTextFile(join(nameDir, "latest"), "");
    const setup = setupFor("run-1", "v3");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(
      rehearsal.refusals.some((r) => r.startsWith(marker.path)),
      true,
      rehearsal.refusals.join("\n"),
    );
  });
});

Deno.test("migration runner: a path whose metadata names another path's version refuses the rehearsal naming both paths, never as a duplicate write", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const metadata = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().find((e) =>
        e.moved!.kind === "data_metadata" && e.data?.version === 1
      )!;
    const versionDir = join(store.datastoreRoot, metadata.path, "..");
    const copyDir = join(versionDir, "..", "..", "copy-of-it", "1");
    await Deno.mkdir(copyDir, { recursive: true });
    for (const file of ["raw", "metadata.yaml"]) {
      await Deno.copyFile(join(versionDir, file), join(copyDir, file));
    }
    await Deno.writeTextFile(join(copyDir, "..", "latest"), "1");
    const setup = setupFor("run-1", "v3");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const refused = rehearsal.refusals.filter((r) => r.includes("copy-of-it"));
    assertEquals(refused.length, 3, rehearsal.refusals.join("\n"));
    assert(refused.every((r) => r.includes("metadata_name_mismatch")));
    assert(
      refused.some((r) =>
        r.includes(
          `collides with ${metadata.path.replace(/\/metadata\.yaml$/, "")}`,
        )
      ),
      refused.join("\n"),
    );
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "cannot be moved",
    );
  });
});

Deno.test("migration runner: a v2 lock past its ttl is stale, as v2 treats it, and a fresh one refuses", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const modelDir = join(
      store.datastoreRoot,
      "data/test/fixture/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
    );
    const lockOf = (acquiredAt: Date) =>
      JSON.stringify({
        holder: "swamp@elsewhere",
        hostname: "elsewhere",
        pid: 1,
        acquiredAt: acquiredAt.toISOString(),
        ttlMs: 30_000,
        nonce: crypto.randomUUID(),
      });
    await Deno.writeTextFile(
      join(modelDir, ".lock"),
      lockOf(new Date(Date.now() + 3_600_000)),
    );
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      Error,
      "locks are held",
    );
    await Deno.writeTextFile(
      join(modelDir, ".lock"),
      lockOf(new Date("2026-11-06T00:03:27.657Z")),
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.versions > 0, true);
  });
});

/** the three torn shapes production holds, written into the fixture */
async function tearStore(root: string): Promise<string> {
  const model = join(
    root,
    "data/test/fixture/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
  );
  // a name whose only version is torn
  await Deno.mkdir(join(model, "torn-only", "1"), { recursive: true });
  await Deno.writeTextFile(join(model, "torn-only", "1", "raw"), "");
  await Deno.writeTextFile(join(model, "torn-only", "1", "metadata.yaml"), "");
  await Deno.writeTextFile(join(model, "torn-only", "latest"), "");
  // a torn newest version above good ones, with an empty latest
  const marker = (await walkV2Datastore(root)).manifest.moved()
    .find((e) =>
      e.moved!.kind === "data_latest" && e.path.startsWith("data/")
    )!;
  const nameDir = join(root, marker.path, "..");
  const next = Number(await Deno.readTextFile(join(nameDir, "latest"))) + 1;
  await Deno.mkdir(join(nameDir, String(next)));
  await Deno.writeTextFile(join(nameDir, String(next), "raw"), "");
  await Deno.writeTextFile(join(nameDir, String(next), "metadata.yaml"), "");
  await Deno.writeTextFile(join(nameDir, "latest"), "");
  // an empty record
  await Deno.mkdir(join(root, "auto-definitions/test/fixture"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(root, "auto-definitions/test/fixture/oauth-1.yaml"),
    "",
  );
  return marker.path;
}

/** every file under the checkout's .swamp but the migration's own, by sha */
async function filesOf(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const entry of walk(root, { includeDirs: false })) {
    const rel = entry.path.slice(root.length + 1).split("\\").join("/");
    // SQLite rewrites a -shm index whenever anyone reads the database
    if (
      rel.startsWith("migrate-v3/") || rel.startsWith("_read_model_v3/") ||
      rel.endsWith("-shm")
    ) {
      continue;
    }
    const bytes = await Deno.readFile(entry.path);
    // a read-only reader leaves an empty -wal behind; one holding pages is data
    if (rel.endsWith("-wal") && bytes.length === 0) continue;
    out[rel] = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
  }
  return out;
}

Deno.test("migration runner: --set-aside-empty moves empty files aside under the freeze, repoints latest, and revert puts every byte back", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const marker = await tearStore(store.datastoreRoot);
    const before = await filesOf(store.datastoreRoot);
    const setup = setupFor("run-1", "v3");
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.emptySetAside.length, 3);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "--set-aside-empty",
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
      setAsideEmpty: true,
    });
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
    assertEquals(cut.versions > 0, true);
    // the repointed latest moved aside with v2's records names a good version
    const aside = join(runDirOf(store.repoDir, "run-1"), "v2", marker);
    assertEquals(/^[1-9][0-9]*$/.test(await Deno.readTextFile(aside)), true);
    await revertMigration(store.repoDir, "run-1", { scan: noOthers });
    assertEquals(await filesOf(store.datastoreRoot), before);
  });
});

Deno.test("migration runner: a cut-over that dies right after the set-aside is put back exactly by revert, and can cut over again", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    await tearStore(store.datastoreRoot);
    const before = await filesOf(store.datastoreRoot);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          setAsideEmpty: true,
          stopAfterForTesting: "set_aside",
        }),
      CutoverStoppedForTesting,
    );
    assertEquals(
      JSON.parse(
        await Deno.readTextFile(
          join(runDirOf(store.repoDir, "run-1"), "run.json"),
        ),
      ).state,
      "setting_aside",
    );
    await assertRejects(
      () =>
        rehearseMigration(setupFor("run-2", "v3b"), {
          filesystemTypeOf: localFilesystem,
          signal,
        }),
      MigrationRefusedError,
      "revert",
    );
    const report = await revertMigration(store.repoDir, "run-1", {
      scan: noOthers,
    });
    assertEquals(report.finishedCutover, true);
    assertEquals(await filesOf(store.datastoreRoot), before);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
      setAsideEmpty: true,
    });
    assertEquals(cut.versions > 0, true);
  });
});

Deno.test("migration runner: --set-aside-empty refuses, changing nothing, when a planned file is no longer empty", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    await tearStore(store.datastoreRoot);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await Deno.writeTextFile(
      join(store.datastoreRoot, "auto-definitions/test/fixture/oauth-1.yaml"),
      "id: written-since\n",
    );
    const before = await filesOf(store.datastoreRoot);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          setAsideEmpty: true,
        }),
      Error,
      "not empty any more",
    );
    assertEquals(await filesOf(store.datastoreRoot), before);
  });
});

Deno.test("migration runner: versions set aside as empty still hold their numbers back on v3, as v2 would", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const marker = await tearStore(store.datastoreRoot);
    const name = marker.split("/").at(-2)!;
    const modelId = marker.split("/").at(-3)!;
    const type = marker.split("/").slice(1, -3).join("/");
    const tornVersion = Math.max(
      ...(await Array.fromAsync(
        Deno.readDir(join(store.datastoreRoot, marker, "..")),
      )).filter((e) => /^[1-9][0-9]*$/.test(e.name)).map((e) => Number(e.name)),
    );
    const before = await filesOf(store.datastoreRoot);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
      setAsideEmpty: true,
    });
    const v3 = SqliteCommitStore.open(v3SharedCommitsDbPath(setup.targetPath));
    try {
      const highWater = (modelOf: string, dataName: string, t: string) =>
        v3.dataHighWater(
          "",
          new ModelChanges(ModelType.create(t), modelOf).partition,
          dataName,
        );
      assertEquals(await highWater(modelId, name, type), tornVersion);
      assertEquals(
        await highWater(
          "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
          "torn-only",
          "test/fixture",
        ),
        1,
      );
    } finally {
      await v3.close();
    }
    await revertMigration(store.repoDir, "run-1", { scan: noOthers });
    assertEquals(await filesOf(store.datastoreRoot), before);
  });
});

Deno.test("migration runner: a held lock on a model the set-aside would touch refuses before anything moves", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    await tearStore(store.datastoreRoot);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await Deno.writeTextFile(
      join(
        store.datastoreRoot,
        "data/test/fixture/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11/.lock",
      ),
      JSON.stringify({
        holder: "swamp@elsewhere",
        hostname: "elsewhere",
        pid: 1,
        acquiredAt: new Date(Date.now() + 3_600_000).toISOString(),
        ttlMs: 30_000,
        nonce: crypto.randomUUID(),
      }),
    );
    const before = await filesOf(store.datastoreRoot);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
          setAsideEmpty: true,
        }),
      Error,
      "models the set-aside would touch",
    );
    assertEquals(await filesOf(store.datastoreRoot), before);
  });
});

Deno.test("migration runner: revert goes ahead past an agent's audit hook, and a writer in the same repo still refuses it (swamp-club#5705)", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    // the real filter over a process table, this process as pid 200
    const scanOf = (rows: string) => () =>
      Promise.resolve(otherSwampProcesses(
        parseProcessTable(
          `  200   100  1000 swamp datastore migrate-v3 revert\n${rows}`,
        ),
        200,
      ));
    await assertRejects(
      () =>
        revertMigration(store.repoDir, "run-1", {
          scan: scanOf(
            "  210     1  1000 swamp audit record --from-hook\n" +
              "  220     1  1000 swamp model method run alpha execute\n",
          ),
        }),
      FreezeRefusedError,
      "Other swamp processes are running",
    );
    const reverted = await revertMigration(store.repoDir, "run-1", {
      scan: scanOf("  210     1  1000 swamp audit record --from-hook\n"),
    });
    assertEquals(reverted.restored.length > 0, true);
  });
});

Deno.test("migration runner: the cut-over extends the rehearsal's staged build with what changed (new versions, a removed version, new records) and verifies it in full", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    // settled files: one written just before the rehearsal is rightly re-read
    const old = new Date(Date.now() - 60_000);
    for (
      const entry of (await walkV2Datastore(store.datastoreRoot)).manifest
        .entries()
    ) {
      await Deno.utime(join(store.datastoreRoot, entry.path), old, old);
    }
    const rehearsal = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(rehearsal.refusals, []);
    await store.apply([
      { kind: "save", model: 1, name: 1, bytes: 60, keep: 10 },
      { kind: "save", model: 2, name: 3, bytes: 7, keep: 10 },
      { kind: "delete_version", model: 0, name: 0, back: 1 },
      { kind: "output", model: 1 },
    ]);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build, { mode: "incremental" });
    assertEquals(cut.changedSinceRehearsal > 0, true);
    assertEquals(cut.fingerprintTrust !== undefined, true);
    if (Deno.build.os !== "windows") {
      assertEquals(cut.fingerprintTrust!.off, undefined);
      assertEquals(cut.fingerprintTrust!.trusted > 0, true);
    }
  });
});

Deno.test("migration runner: a version rewritten since the rehearsal, or a staged build bound to another run, is built in full, saying why", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    // a valid edit of a version v2 already held, which v3 cannot reissue
    const metadata = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().find((e) => e.moved!.kind === "data_metadata")!;
    const at = join(store.datastoreRoot, metadata.path);
    await Deno.writeTextFile(at, (await Deno.readTextFile(at)) + "# edited\n");
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build?.mode, "full");
    assertStringIncludes(
      cut.build?.reason ?? "",
      "changed since the rehearsal",
    );
  });
  await withRepo(async (_store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const path = join(runDirOf(setup.repoDir, "run-1"), "staging-binding.json");
    const binding = JSON.parse(await Deno.readTextFile(path));
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...binding, runId: "another" }),
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build, {
      mode: "full",
      reason: "the staged copy is another run's",
    });
  });
  await withRepo(async (_store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    // a binding that does not parse to its shape binds nothing
    await Deno.writeTextFile(
      join(runDirOf(setup.repoDir, "run-1"), "staging-binding.json"),
      "null",
    );
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build, {
      mode: "full",
      reason: "the rehearsal left no staged copy to extend",
    });
  });
});

Deno.test("migration runner: a record removed since the rehearsal, or a data name deleted, builds in full, naming why", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    const output = (await walkV2Datastore(store.datastoreRoot)).manifest
      .moved().find((e) => e.moved!.kind === "output")!;
    await Deno.remove(join(store.datastoreRoot, output.path));
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build, {
      mode: "full",
      reason: `${output.path} was removed since the rehearsal`,
    });
  });
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    await store.apply([{ kind: "delete_name", model: 1, name: 1 }]);
    const cut = await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals(cut.build?.mode, "full");
    assertStringIncludes(
      cut.build?.reason ?? "",
      "lost versions or its latest",
    );
  });
});

const refusingVerify = () =>
  Promise.resolve({ ok: false, mismatches: ["x: differs"] });

async function runStateOf(repoDir: string, runId: string) {
  return JSON.parse(
    await Deno.readTextFile(join(runDirOf(repoDir, runId), "run.json")),
  ).state;
}

function damageReportOf(repoDir: string, runId: string) {
  return exists(join(runDirOf(repoDir, runId), "damage.json"));
}

async function removeModelMetadata(datastoreRoot: string, modelId: string) {
  const removed: string[] = [];
  for await (
    const entry of walk(join(datastoreRoot, "data"), { includeDirs: false })
  ) {
    if (entry.name === "metadata.yaml" && entry.path.includes(modelId)) {
      await Deno.remove(entry.path);
      removed.push(entry.path);
    }
  }
  return removed;
}

Deno.test("migration runner: a refused rehearsal records the run as refused and leaves no damage report", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal: AbortSignal.timeout(120_000),
          verify: refusingVerify,
        }),
      MigrationRefusedError,
      "x: differs",
    );
    assertEquals(await runStateOf(store.repoDir, "run-1"), "refused");
    assertEquals(await damageReportOf(store.repoDir, "run-1"), false);
  });
});

Deno.test("migration runner: a refused repeat rehearsal removes the earlier damage report, and the cut-over refuses before freezing until a rehearsal passes", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(await runStateOf(store.repoDir, "run-1"), "rehearsed");
    assertEquals(await damageReportOf(store.repoDir, "run-1"), true);

    await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          verify: refusingVerify,
        }),
      MigrationRefusedError,
      "x: differs",
    );
    assertEquals(await runStateOf(store.repoDir, "run-1"), "refused");
    assertEquals(await damageReportOf(store.repoDir, "run-1"), false);

    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "last rehearsal was refused",
    );
    assertEquals(
      await exists(join(runDirOf(store.repoDir, "run-1"), "freeze.jsonl")),
      false,
    );
    assertEquals(await datastoreBlock(store.repoDir), undefined);
    assertEquals(await exists(setup.targetPath), false);

    await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(await runStateOf(store.repoDir, "run-1"), "rehearsed");
    assertEquals(await damageReportOf(store.repoDir, "run-1"), true);
    await cutOverMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
      scan: noOthers,
    });
    assertEquals((await datastoreBlock(store.repoDir))?.format, 3);
  });
});

Deno.test("migration runner: a rehearsal that dies leaves the run rehearsing; the cut-over refuses and the next rehearsal hashes every file again", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    // settled files, so a rehearsal may trust the hashes of the one before it
    const old = new Date(Date.now() - 60_000);
    for (
      const entry of (await walkV2Datastore(store.datastoreRoot)).manifest
        .entries()
    ) {
      await Deno.utime(join(store.datastoreRoot, entry.path), old, old);
    }
    const first = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    if (Deno.build.os !== "windows") {
      const reused = await rehearseMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal,
      });
      assertEquals(reused.filesRead < first.filesRead, true);
    }

    const dying = new AbortController();
    await assertRejects(() =>
      rehearseMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal: dying.signal,
        verify: () => {
          dying.abort();
          return Promise.reject(dying.signal.reason);
        },
      })
    );
    assertEquals(await runStateOf(store.repoDir, "run-1"), "rehearsing");
    assertEquals(await damageReportOf(store.repoDir, "run-1"), false);
    await assertRejects(
      () =>
        cutOverMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal,
          scan: noOthers,
        }),
      MigrationRefusedError,
      "last rehearsal did not finish",
    );

    const again = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal,
    });
    assertEquals(again.filesRead, first.filesRead);
    assertEquals(await runStateOf(store.repoDir, "run-1"), "rehearsed");
  });
});

Deno.test("migration runner: a refused run has nothing to revert", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    await assertRejects(() =>
      rehearseMigration(setup, {
        filesystemTypeOf: localFilesystem,
        signal: AbortSignal.timeout(120_000),
        verify: refusingVerify,
      })
    );
    await assertRejects(
      () => revertMigration(store.repoDir, "run-1", { scan: noOthers }),
      MigrationRefusedError,
      "nothing to revert",
    );
  });
});

Deno.test({
  name:
    "migration runner: when the refused run cannot be recorded, the verifier's refusal still surfaces and the run stays rehearsing",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withRepo(async (store, setupFor) => {
      const setup = setupFor("run-1", "v3");
      const runDir = runDirOf(store.repoDir, "run-1");
      try {
        await assertRejects(
          () =>
            rehearseMigration(setup, {
              filesystemTypeOf: localFilesystem,
              signal: AbortSignal.timeout(120_000),
              verify: async () => {
                await Deno.chmod(runDir, 0o555);
                return { ok: false, mismatches: ["x: differs"] };
              },
            }),
          MigrationRefusedError,
          "x: differs",
        );
      } finally {
        await Deno.chmod(runDir, 0o755);
      }
      assertEquals(await runStateOf(store.repoDir, "run-1"), "rehearsing");
    });
  },
});

Deno.test("migration runner: a model whose every version lost its metadata refuses the rehearsal, naming each version", async () => {
  await withRepo(async (store, setupFor) => {
    const removed = await removeModelMetadata(
      store.datastoreRoot,
      store.modelIds[1],
    );
    assertEquals(removed.length > 0, true);
    const setup = setupFor("run-1", "v3");
    const refused = await rehearseMigration(setup, {
      filesystemTypeOf: localFilesystem,
      signal: AbortSignal.timeout(120_000),
    }).catch((error) => error);
    assertEquals(
      refused instanceof MigrationRefusedError,
      true,
      String(refused),
    );
    const lost = (refused as MigrationRefusedError).details.filter((d) =>
      d.startsWith("v2_enumeration:") && d.includes(store.modelIds[1])
    );
    assertEquals(lost.length, removed.length, lost.join("\n"));
    for (const detail of lost) {
      assertStringIncludes(detail, "is missing");
      assertStringIncludes(detail, "metadata.yaml");
    }
    assertEquals(await runStateOf(store.repoDir, "run-1"), "refused");
  });
});

Deno.test("migration runner: a refusal lists 20 mismatches and writes every one, structured, to mismatches.json in the run directory (swamp-club#5827)", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    const findings = Array.from({ length: 25 }, (_, i) => ({
      check: "commit" as const,
      path: `data/x/${i}`,
      detail: "differs",
    }));
    const error = await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal: AbortSignal.timeout(120_000),
          verify: () =>
            Promise.resolve({
              ok: false,
              mismatches: findings.map((f) => `commit: differs ${f.path}`),
              findings,
              unlisted: 3,
            }),
        }),
      MigrationRefusedError,
    );
    const file = join(runDirOf(store.repoDir, "run-1"), MISMATCHES_FILE);
    assertStringIncludes(error.message, "… and 5 more");
    assertStringIncludes(
      error.message,
      `The first 25 mismatches are listed in ${file}; 3 more were counted, not listed.`,
    );
    assertEquals(error.message.includes("doctor datastores --repair"), false);
    assertEquals(JSON.parse(await Deno.readTextFile(file)), {
      mismatches: findings,
      unlisted: 3,
    });
  });
});

Deno.test("migration runner: a latest marker behind the newest version refuses, flagged for doctor datastores --repair (swamp-club#5827)", async () => {
  await withRepo(async (store, setupFor) => {
    const setup = setupFor("run-1", "v3");
    let lagged: string | undefined;
    for await (
      const entry of walk(join(store.datastoreRoot, "data"), {
        match: [/latest$/],
      })
    ) {
      if (!entry.isFile) continue;
      const latest = Number(await Deno.readTextFile(entry.path));
      if (latest > 1) {
        await Deno.writeTextFile(entry.path, String(latest - 1));
        lagged = entry.path;
        break;
      }
    }
    assertEquals(lagged !== undefined, true);
    const error = await assertRejects(
      () =>
        rehearseMigration(setup, {
          filesystemTypeOf: localFilesystem,
          signal: AbortSignal.timeout(120_000),
        }),
      MigrationRefusedError,
      "the latest version differs",
    );
    assertStringIncludes(error.message, "'swamp doctor datastores --repair'");
    const written = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(store.repoDir, "run-1"), MISMATCHES_FILE),
      ),
    );
    assertEquals(
      written.mismatches.some((m: { repair?: string; detail: string }) =>
        m.repair === "v2_index_damage" &&
        m.detail === "the latest version differs"
      ),
      true,
    );
  });
});
