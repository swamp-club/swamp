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
 * control-plane records are owned by the access kind and unreadable from
 * expressions, both keyed on CONTROL_PLANE_MODEL_TYPES; a swamp/* type left out
 * would store records a data:* grant reaches
 */

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { z } from "zod";
import { Definition } from "../../domain/definitions/definition.ts";
import {
  type ModelDefinition,
  modelRegistry,
} from "../../domain/models/model.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { Job } from "../../domain/workflows/job.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { resolveOrCreateDefinition } from "../models/direct_execution.ts";
import { createWorkflowValidateDeps } from "./validate.ts";

const NAMES = ["a", "b", "c", "hidden"] as const;
const arbArgs = fc.dictionary(
  fc.constantFrom(...NAMES),
  fc.constantFrom("x", "y"),
  { maxKeys: NAMES.length },
);

Deno.test("workflow validate reports missing exactly the global arguments a run would lack", async () => {
  const type = ModelType.create(
    `@test-6618/parity-${crypto.randomUUID().slice(0, 8)}`,
  );
  const method = {
    description: "m",
    execute: () => Promise.resolve({}),
  };
  const modelDef: ModelDefinition = {
    type,
    version: "2026.12.30.1",
    globalArguments: z.object({
      a: z.string(),
      b: z.string(),
      c: z.string(),
      hidden: z.string(),
    }),
    methods: {
      plain: { ...method, arguments: z.object({}) },
      hides: {
        ...method,
        arguments: z.object({ hidden: z.string().optional() }),
      },
    },
  };
  modelRegistry.register(modelDef);
  try {
    await fc.assert(
      fc.asyncProperty(
        arbArgs,
        arbArgs,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("plain", "hides"),
        async (stored, given, authored, explicit, methodName) => {
          const dir = await Deno.makeTempDir({ prefix: "swamp-parity-" });
          try {
            const autoDir = swampPath(dir, SWAMP_SUBDIRS.autoDefinitions);
            const repo = new YamlDefinitionRepository(
              dir,
              undefined,
              undefined,
              autoDir,
            );
            const autoRepo = new YamlDefinitionRepository(
              dir,
              undefined,
              autoDir,
              false,
            );
            await (authored ? repo : autoRepo).save(
              type,
              Definition.create({
                name: "it",
                type: type.normalized,
                globalArguments: stored,
              }),
            );
            const results = await createWorkflowValidateDeps(
              {
                getPath: () => "workflows/w.yaml",
              } as unknown as WorkflowRepository,
              repo,
            ).validate(Workflow.create({
              name: "w",
              jobs: [Job.create({
                name: "j",
                steps: [Step.create({
                  name: "s",
                  task: StepTask.directExecution(
                    type.normalized,
                    "it",
                    methodName,
                    explicit ? {} : given,
                    explicit ? given : undefined,
                  ),
                })],
              })],
            }));
            const said = results.find((r) => r.name.startsWith("Step inputs"));
            const missing = (said?.error ?? "")
              .replace("Missing required inputs: ", "")
              .split(", ").filter(Boolean).sort();

            const run = await resolveOrCreateDefinition(
              {
                lookupDefinition: (name) =>
                  findDefinitionByIdOrName(repo, name),
                getModelDef: () => modelDef,
                saveDefinition: (t, d) => autoRepo.save(t, d),
                getDefinitionPath: () => "",
                isAutoDefinition: (d, t) => repo.isAutoDefinition(d, t),
                authorizeRunOnlyArgs: () => {},
              },
              type.normalized,
              "it",
              methodName,
              explicit ? {} : given,
              type,
              modelDef,
              explicit ? given : undefined,
            );
            assert(run.ok);
            const held = {
              ...run.definition.globalArguments,
              ...run.routedInputs.methodArguments,
            };
            assertEquals(
              missing,
              NAMES.filter((name) => !Object.hasOwn(held, name)),
            );
          } finally {
            const cleanup = Deno.remove(dir, { recursive: true });
            await (Deno.build.os === "windows"
              ? cleanup.catch(() => {})
              : cleanup);
          }
        },
      ),
      { numRuns: 150 },
    );
  } finally {
    modelRegistry.invalidateType(type);
  }
});
