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

import { join } from "@std/path";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import type {
  AfterSwitch,
  MigrationVerdict,
} from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  assertRunId,
  FREEZE_MANIFEST,
  type MigrationRunRecord,
  runDirOf,
} from "./migration_runner.ts";
import { v3SharedCommitsDbPath } from "../v3_datastore.ts";
import { readManifestFile } from "./manifest_file.ts";
import { verifyMigration } from "./migration_verify.ts";

const PAGE = 500;

export interface SwitchedVerdict extends MigrationVerdict {
  readonly runId: string;
  readonly targetPath: string;
  /** the target log's head at the switch; absent for a run that kept none */
  readonly switchCursor?: number;
  readonly commitsAfterSwitch: number;
}

/** what every commit after the switch touched, read from the live log */
async function touchedAfter(
  store: SqliteCommitStore,
  cursor: number,
  signal: AbortSignal,
): Promise<{ after: AfterSwitch; commits: number }> {
  const keys = new Set<string>();
  const names = new Set<string>();
  let commits = 0;
  for (let from = cursor;;) {
    signal.throwIfAborted();
    const page = await store.changesSince(from, PAGE);
    for (const change of page) {
      commits++;
      const partition = change.commit.partition.toString();
      for (const op of change.commit.ops) {
        if (!("key" in op)) continue;
        const key = op.key.toString();
        keys.add(`${partition}\0${key}`);
        const segments = key.split("/");
        if (segments[0] === "data" && segments.length >= 5) {
          // a version's files, or a name's latest marker
          const name = segments[segments.length - 1] === "latest"
            ? segments[segments.length - 2]
            : segments[segments.length - 3];
          names.add(`${partition}\0${name}`);
        }
        if (op.kind === "data-version") {
          names.add(`${partition}\0${op.metadata.name}`);
        }
      }
    }
    if (page.length < PAGE) break;
    from = page[page.length - 1].cursor;
  }
  return {
    commits,
    after: {
      touchedKey: (partition, key) => keys.has(`${partition}\0${key}`),
      touchedName: (partition, name) => names.has(`${partition}\0${name}`),
    },
  };
}

/**
 * verifies a switched migration against the live v3 datastore: what v2 held at
 * the freeze must be there, and what writes made since only shows as notes
 */
export async function verifySwitchedMigration(
  repoDir: string,
  runId: string,
  signal: AbortSignal,
): Promise<SwitchedVerdict> {
  assertRunId(runId);
  const runDir = runDirOf(repoDir, runId);
  let run: MigrationRunRecord & { cutover?: { cursor?: number } };
  try {
    run = JSON.parse(await Deno.readTextFile(join(runDir, "run.json")));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw markErrorPaths(
        new UserError(
          `There is no migration run ${runId} in ${repoDir}. Pass the --run the cut-over used.`,
        ),
        [repoDir],
      );
    }
    throw error;
  }
  if (run.state !== "switched") {
    throw new UserError(
      `Migration run ${runId} is ${run.state}, not switched: verify checks a datastore after its cut-over.`,
    );
  }
  const manifest = await readManifestFile(join(runDir, FREEZE_MANIFEST));
  // a checkout's v2 records were moved aside into the run at the switch
  const datastoreRoot = run.layout === "checkout"
    ? join(runDir, "v2")
    : run.v2Root;
  const store = SqliteCommitStore.open(v3SharedCommitsDbPath(run.targetPath));
  try {
    const cursor = run.cutover?.cursor;
    const touched = cursor === undefined
      ? { after: "unknown" as const, commits: 0 }
      : await touchedAfter(store, cursor, signal);
    const verdict = await verifyMigration({
      v2: {
        repoDir,
        datastoreRoot,
        namespace: "",
        // a checkout's catalog moved aside with its data directory
        ...(run.layout === "checkout"
          ? { catalogPath: join(datastoreRoot, "data", "_catalog.db") }
          : {}),
      },
      manifest,
      v3: {
        commitStore: store,
        chunkStore: new ChunkStore(new FileSystemStorage(run.targetPath)),
        namespace: "",
        controlPlaneRoot: run.targetPath,
      },
      ...(run.cutover?.at === undefined
        ? {}
        : { switchedAtMs: Date.parse(run.cutover.at) }),
      signal,
      afterSwitch: touched.after,
    });
    return {
      ...verdict,
      runId,
      targetPath: run.targetPath,
      ...(cursor === undefined ? {} : { switchCursor: cursor }),
      commitsAfterSwitch: touched.commits,
    };
  } finally {
    await store.close();
  }
}
