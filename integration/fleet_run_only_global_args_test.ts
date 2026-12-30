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

/**
 * Affinity pinning baseline (swamp-club#4271), through the fleet harness:
 * the worker that runs an affinity group's first step keeps the group, a
 * pinned worker that drains or drops fails the group's next step, and
 * releasing the key frees it. Fleet fan-out binds each lane's affinity key
 * at plan time; these rows must not change for workflows that do not fan
 * out. Placement for each status is pinned in
 * src/domain/remote/scheduler_test.ts ("placement table").
 */

import { assertEquals } from "@std/assert";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Fleet } from "./fleet_harness.ts";

Deno.test({
  name:
    "fleet: a step's own global argument reaches the worker over the models/ definition's, which stays as written",
  // the fleet's gateway and sockets are torn down with it
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await using fleet = await Fleet.start();
    const worker = await fleet.addWorker("w-a", { labels: { tier: "web" } });
    const type = ModelType.create(`test/fleet-args-${crypto.randomUUID()}`);
    modelRegistry.register({
      type,
      version: "2026.12.30.1",
      globalArguments: z.object({ v: z.string(), w: z.string() }),
      methods: {
        run: {
          description: "Dispatched to a fleet worker",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
    try {
      const { definitionRepo, outputRepo } = fleet.repoContext;
      const definition = Definition.create({
        name: "job",
        type: type.normalized,
        globalArguments: { v: "authored", w: "kept" },
      });
      await definitionRepo.save(type, definition);
      const path = definitionRepo.getPath(type, definition.id);
      const before = await Deno.readTextFile(path);
      const step = (name: string, globalArgs?: Record<string, unknown>) =>
        fleet.saveWorkflow({
          name,
          inputs: {},
          jobs: [{
            name: "main",
            steps: [{
              name: "go",
              labels: { tier: "web" },
              task: {
                type: "model_method",
                modelType: type.normalized,
                modelName: "job",
                methodName: "run",
                ...(globalArgs ? { globalArgs } : {}),
              },
            }],
          }],
        });
      await step("given", { v: "given" });
      await step("none");
      assertEquals((await fleet.runWorkflow("given")).status, "succeeded");
      assertEquals((await fleet.runWorkflow("none")).status, "succeeded");

      assertEquals(worker.received.map((d) => d.globalArgs), [
        { v: "given", w: "kept" },
        { v: "authored", w: "kept" },
      ]);
      assertEquals(await Deno.readTextFile(path), before);
      assertEquals(
        (await outputRepo.findAll(type)).map((o) =>
          o.provenance.runOnlyArguments
        ).sort(),
        [["v"], undefined],
      );
    } finally {
      modelRegistry.invalidateType(type);
    }
  },
});
