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

import "../src/domain/models/models.ts";
import { assertEquals } from "@std/assert";
import fc from "fast-check";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import { assertCheckoutsAgree } from "./usecase_v3_fixtures.ts";
import type { StepAction } from "./v3_local_writer_host.ts";
import {
  assertSavesInOrder,
  droppedWorkTest,
  latestCount,
  Process,
  savesData,
  seeded,
} from "./v3_dropped_work_fixtures.ts";

droppedWorkTest(
  "over random schedules with refused, failed and discarded runs, every save builds on the last commit",
  async (repos, datastorePath, fault) => {
    const type = repos.modelType.normalized;
    const processes = [
      new Process("a"),
      new Process("same-checkout"),
      new Process("other-checkout"),
    ];
    try {
      await processes[0].open(repos.repoA, type);
      const modelId = await seeded(processes[0]);
      await processes[1].open(repos.repoA, type);
      await processes[2].open(repos.repoB, type);
      const run = fc.record({
        process: fc.integer({ min: 0, max: 2 }),
        actions: fc.array(
          fc.constantFrom<StepAction>("save", "save", "both"),
          { minLength: 1, maxLength: 3 },
        ),
        discard: fc.boolean(),
      });
      await fc.assert(
        fc.asyncProperty(
          fc.array(run, { minLength: 2, maxLength: 5 }),
          fc.array(fc.constantFrom("lands", "refused", "failed"), {
            maxLength: 12,
          }),
          async (runs, outcomes) => {
            const pending = [...outcomes];
            const refused = new Set<string>();
            fault.refuses = (commit) => {
              if (!savesData(commit)) return false;
              // a refusal is final: the same commit is never accepted later
              if (refused.has(commit.txnId)) {
                fault.error = () =>
                  new CommitRejectedError("version-live", "taken");
                return true;
              }
              const outcome = pending.shift() ?? "lands";
              if (outcome === "lands") return false;
              if (outcome === "refused") refused.add(commit.txnId);
              fault.error = () =>
                outcome === "refused"
                  ? new CommitRejectedError("version-live", "taken")
                  : new Error("the disk is full");
              return true;
            };
            const ids = runs.map(() => crypto.randomUUID());
            for (const [i, { process, actions, discard }] of runs.entries()) {
              processes[process].send({
                kind: "steps",
                id: ids[i],
                model: "m",
                modelId,
                data: "d",
                actions,
                discard,
              });
            }
            for (const [i, { process }] of runs.entries()) {
              await processes[process].ended(ids[i]);
            }
            fault.refuses = () => false;
            const latest = await assertSavesInOrder(datastorePath);
            for (const process of processes) {
              assertEquals(
                await latestCount(process, modelId, crypto.randomUUID()),
                latest,
              );
            }
          },
        ),
        { numRuns: 15 },
      );
      for (const process of processes) await process.close();
      await assertCheckoutsAgree(repos, datastorePath, "random schedules");
    } finally {
      for (const process of processes) process[Symbol.dispose]();
    }
  },
);
