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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { CommitLogUnitOfWork } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  ConfigChanges,
  recordKeyOf,
} from "../../domain/datastore_v3/repository_changes.ts";
import { runAsUserConfigEdit } from "./config_edit_scope.ts";
import { ReadModelState } from "./read_model_state.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import {
  READ_MODEL_LOCK_FILE,
  READ_MODEL_STATE_FILE,
} from "./sqlite_read_model.ts";
import { initializeV3Datastore, openV3Datastore } from "./v3_datastore.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-config-base-clear-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("a user's committed config edit clears its edit base while another command holds the read model's lock, so their next edit is not refused as a conflict", async () => {
  await withTempDir(async (dir) => {
    const datastorePath = join(dir, "datastore");
    const repoDir = join(dir, "repo");
    await initializeV3Datastore(datastorePath, "test");
    const v3 = openV3Datastore({ repoDir, datastorePath });
    const deploy = new ConfigChanges("workflow", "deploy");
    const key = recordKeyOf(["config", "workflows", "workflow-deploy.yaml"]);
    const partition = deploy.partition.toString();
    try {
      await v3.catchUp();
      // the version the user's edit started from, as a catch-up records it
      const state = ReadModelState.open(
        join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE),
      );
      try {
        state.recordConfigBase(
          v3.namespace,
          partition,
          key.toString(),
          undefined,
        );
      } finally {
        state.close();
      }
      const engine = v3.engineFor(() => Promise.resolve(), () => {
        throw new Error("no run repository needed");
      });
      // another command's catch-up holds the read model's lock meanwhile
      const held = await Deno.open(
        join(readModelStateDir(repoDir), READ_MODEL_LOCK_FILE),
        { read: true, write: true, create: true },
      );
      try {
        await held.lock(true);
        await runAsUserConfigEdit(() =>
          engine.runRoot({}, async () => {
            const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
            await unit.stageOps([
              deploy.write(
                "definition.create",
                key,
                new TextEncoder().encode("name: deploy\n"),
                "absent",
              ),
            ]);
            await unit.commit();
          })
        );
      } finally {
        held.close();
      }
      assertEquals(
        v3.readModel.configBases(v3.namespace, deploy.partition),
        [],
      );
    } finally {
      await v3.close();
    }
  });
});
