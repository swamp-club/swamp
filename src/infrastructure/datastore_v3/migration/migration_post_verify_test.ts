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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import { putOp } from "../../../domain/datastore_v3/op.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";
import { createIntent, modelRef } from "../../../domain/datastore_v3/intent.ts";
import { modelCommit } from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { UserError } from "../../../domain/errors.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  cutOverMigration,
  rehearseMigration,
  runDirOf,
} from "./migration_runner.ts";
import { verifySwitchedMigration } from "./migration_post_verify.ts";
import {
  V2_RECORD_STEP_KINDS,
  type V2RecordStep,
  v2StoreFixture,
} from "./v2_store_fixture.ts";

/** a local filesystem, so the walk trusts stats without reading the mount table */
const localFilesystem = () => Promise.resolve("apfs");

const noOthers = () => Promise.resolve([]);

async function switched(
  fn: (repoDir: string, targetPath: string) => Promise<void>,
  beforeRehearsal?: (repoDir: string) => Promise<void>,
) {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 200, keep: 10 },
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
  const signal = AbortSignal.timeout(120_000);
  const setup = {
    repoDir: store.repoDir,
    v2Root: store.datastoreRoot,
    layout: "checkout" as const,
    targetPath: join(store.repoDir, "v3"),
    runId: "main",
  };
  // a key of serve's control plane, written as serve writes it
  await new FileSystemControlPlaneStore(store.datastoreRoot).put(
    "parked/run-1.json",
    new TextEncoder().encode('{"parked":true}'),
  );
  await beforeRehearsal?.(store.repoDir);
  await rehearseMigration(setup, { filesystemTypeOf: localFilesystem, signal });
  await cutOverMigration(setup, {
    filesystemTypeOf: localFilesystem,
    signal,
    scan: noOthers,
  });
  await fn(store.repoDir, setup.targetPath);
}

Deno.test("verifySwitchedMigration: a switched datastore verifies against v2 as it was frozen (swamp-club#5378)", async () => {
  await switched(async (repoDir) => {
    const verdict = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(verdict.ok, JSON.stringify(verdict.mismatches.slice(0, 3)));
    assertEquals(verdict.notes, []);
    assertEquals(verdict.commitsAfterSwitch, 0);
    assert((verdict.checked["v2.versions"] ?? 0) > 0);
  });
});

Deno.test("verifySwitchedMigration: a write after the switch is a note, a v2 version gone from the freeze refuses (swamp-club#5378)", async () => {
  await switched(async (repoDir, targetPath) => {
    const store = SqliteCommitStore.open(join(targetPath, "commits.db"));
    let latestKey: string | undefined;
    try {
      const keys = await store.partitionKeys("", 100);
      const model = keys.find((k) => k.toString().startsWith("model--"))!;
      const state = await store.partitionState("", model);
      latestKey = state.recordKeys().find((k) => k.endsWith("/latest"))!;
      const segments = latestKey.split("/");
      const name = segments[segments.length - 2];
      const identity = model.identity as { type: string; id: string };
      await store.append(
        modelCommit(
          state.seq + 1,
          [
            await putOp({
              intent: createIntent({
                kind: "data.save",
                name,
                version: 99,
                model: modelRef(
                  (await import("../../../domain/models/model_type.ts"))
                    .ModelType.create(identity.type),
                  identity.id,
                ),
              }),
              key: RecordKey.create(latestKey),
              inline: btoa("99"),
            }),
          ],
          {
            partition: PartitionKey.parse(model.toString()),
            txnId: "after-the-switch",
          },
        ),
      );
    } finally {
      await store.close();
    }
    const after = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(after.ok, JSON.stringify(after.mismatches.slice(0, 3)));
    assertEquals(after.commitsAfterSwitch, 1);
    assert(after.notes.some((n) => n.key === latestKey));

    // v2 is not written after the freeze; a version gone from it refuses
    const aside = join(runDirOf(repoDir, "main"), "v2");
    const versionDir = join(
      aside,
      ...latestKey!.split("/").slice(0, -1),
      "1",
    );
    await Deno.remove(versionDir, { recursive: true });
    const gone = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(!gone.ok);
  });
});

Deno.test("verifySwitchedMigration: refuses a run that has not switched (swamp-club#5378)", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-post-verify-" });
  try {
    await assertRejects(
      () =>
        verifySwitchedMigration(repoDir, "main", AbortSignal.timeout(10_000)),
      UserError,
      "no migration run",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifySwitchedMigration: the target holds the control plane as v2 had it; a key changed since the switch is a note, one changed before it refuses (swamp-club#5378)", async () => {
  await switched(async (repoDir, targetPath) => {
    const clean = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(clean.ok, JSON.stringify(clean.mismatches.slice(0, 3)));
    assertEquals(clean.checked["v3.control_plane"], 1);

    const keyPath = join(
      targetPath,
      "_control",
      "ns",
      "_",
      "parked",
      "run-1.json",
    );
    await Deno.writeTextFile(keyPath, '{"parked":false}');
    const later = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(later.ok, JSON.stringify(later.mismatches.slice(0, 3)));
    assert(later.notes.some((n) => n.path === "_control/parked/run-1.json"));

    // the same bytes, but dated before the switch: not the target's own write
    await Deno.utime(keyPath, new Date(0), new Date(0));
    const before = await verifySwitchedMigration(
      repoDir,
      "main",
      AbortSignal.timeout(60_000),
    );
    assert(!before.ok);
  });
});

Deno.test("verifySwitchedMigration: a version v2's catalog held pending stays excluded after the switch moved the catalog aside (swamp-club#5378)", async () => {
  await switched(
    async (repoDir) => {
      const verdict = await verifySwitchedMigration(
        repoDir,
        "main",
        AbortSignal.timeout(60_000),
      );
      assert(verdict.ok, JSON.stringify(verdict.mismatches.slice(0, 3)));
      assertEquals(verdict.checked["v2.excluded.pending_version"], 2);
    },
    (repoDir) => {
      const db = new DatabaseSync(
        join(repoDir, ".swamp", "data", "_catalog.db"),
      );
      try {
        const changed = db.prepare(
          "UPDATE catalog SET is_pending = 1 WHERE version = 1",
        ).run();
        assertEquals(Number(changed.changes) > 0, true);
      } finally {
        db.close();
      }
      return Promise.resolve();
    },
  );
});
