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

import { assertEquals, assertRejects } from "@std/assert";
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
  MigrationRefusedError,
  rehearseMigration,
  revertMigration,
} from "./migration_runner.ts";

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
    const rehearsal = await rehearseMigration(first, { signal });
    assertEquals(rehearsal.refusals, []);
    assertEquals(rehearsal.versions, 3);

    await store.apply([{
      kind: "save",
      model: 1,
      name: 1,
      bytes: 60,
      keep: 10,
    }]);
    const cut = await cutOverMigration(first, { signal, scan: noOthers });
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

    const reverted = await revertMigration(store.repoDir, "run-1");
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
    await rehearseMigration(second, { signal });
    const again = await cutOverMigration(second, { signal, scan: noOthers });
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
    await rehearseMigration(setup, { signal });
    const before = await datastoreBlock(store.repoDir);
    let calls = 0;
    let lateScan = 0;
    await assertRejects(
      () =>
        cutOverMigration(setup, {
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
    const rehearsed = await rehearseMigration(setup, { signal })
      .catch((error) => error);
    assertEquals(rehearsed instanceof Error, false, String(rehearsed));
  });
});

Deno.test("migration runner: a verifier mismatch refuses before anything changes", async () => {
  await withRepo(async (store, setupFor) => {
    const signal = AbortSignal.timeout(120_000);
    const setup = setupFor("run-1", "v3");
    await rehearseMigration(setup, { signal });
    await assertRejects(
      () =>
        cutOverMigration(setup, {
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
      await rehearseMigration(setup, { signal });
      await cutOverMigration(setup, { signal, scan: noOthers });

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
    await rehearseMigration(setup, { signal: AbortSignal.timeout(120_000) });
    const before = await datastoreBlock(store.repoDir);
    const abort = new AbortController();
    let scans = 0;
    await assertRejects(() =>
      cutOverMigration(setup, {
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
