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
import { exists } from "@std/fs";
import { join } from "@std/path";
import fc from "fast-check";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { v2StoreFixture } from "./v2_store_fixture.ts";
import {
  cutOverMigration,
  type MigrationVerify,
  rehearseMigration,
  runDirOf,
} from "./migration_runner.ts";

const localFilesystem = () => Promise.resolve("apfs");

const refusing: MigrationVerify = () =>
  Promise.resolve({ ok: false, mismatches: ["x: differs"] });

type Outcome = "passes" | "refused" | "dies";

async function rehearse(
  setup: Parameters<typeof rehearseMigration>[0],
  outcome: Outcome,
): Promise<void> {
  const dying = new AbortController();
  const verify: MigrationVerify | undefined = outcome === "refused"
    ? refusing
    : outcome === "dies"
    ? () => {
      dying.abort();
      return Promise.reject(dying.signal.reason);
    }
    : undefined;
  await rehearseMigration(setup, {
    filesystemTypeOf: localFilesystem,
    signal: outcome === "dies" ? dying.signal : AbortSignal.timeout(120_000),
    ...(verify !== undefined ? { verify } : {}),
  }).catch((error) => {
    if (outcome === "passes") throw error;
  });
}

/** whether the cut-over gets past its check of the run state */
async function cutOverAccepts(
  setup: Parameters<typeof cutOverMigration>[0],
): Promise<boolean> {
  // a refusing verifier stops an accepted cut-over before anything switches
  const error = await cutOverMigration(setup, {
    filesystemTypeOf: localFilesystem,
    signal: AbortSignal.timeout(120_000),
    scan: () => Promise.resolve([]),
    verify: refusing,
  }).then(() => undefined, (error) => error);
  if (error === undefined) throw new Error("the cut-over switched");
  return !String(error).includes("last rehearsal");
}

Deno.test("rehearseMigration: after any sequence of rehearsals, the run is rehearsed, holds a damage report and can cut over exactly when the last one passed", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom<Outcome>("passes", "refused", "dies"), {
        minLength: 1,
        maxLength: 4,
      }),
      async (outcomes) => {
        await using store = await v2StoreFixture([
          { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
          { kind: "save", model: 1, name: 1, bytes: 50, keep: 10 },
        ]);
        await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
          swampVersion: "test",
          initializedAt: new Date(0).toISOString(),
        });
        const setup = {
          repoDir: store.repoDir,
          v2Root: store.datastoreRoot,
          layout: "checkout" as const,
          targetPath: join(store.repoDir, "v3"),
          runId: "run-1",
        };
        const runDir = runDirOf(store.repoDir, "run-1");
        for (const outcome of outcomes) {
          await rehearse(setup, outcome);
          const state = JSON.parse(
            await Deno.readTextFile(join(runDir, "run.json")),
          ).state;
          const passed = outcome === "passes";
          assertEquals(state === "rehearsed", passed, state);
          assertEquals(await exists(join(runDir, "damage.json")), passed);
          assertEquals(await cutOverAccepts(setup), passed);
        }
      },
    ),
    { numRuns: 8 },
  );
});
