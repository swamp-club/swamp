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
import fc from "fast-check";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { Workflow, type WorkflowInput } from "./workflow.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { hasControlCharacter } from "../control_characters.ts";
import {
  GUIDANCE_DESCRIPTION_MAX_LENGTH,
  WorkflowGuidanceSchema,
} from "./workflow_guidance.ts";

const job = Job.create({
  name: "job1",
  steps: [Step.create({
    name: "step1",
    task: StepTask.model("test-model", "run"),
  })],
});

const arbDescription = fc.string({
  minLength: 1,
  maxLength: GUIDANCE_DESCRIPTION_MAX_LENGTH,
  unit: "grapheme",
}).filter((text) => text.trim().length > 0 && !hasControlCharacter(text));

const arbBody = fc.string({ minLength: 1, maxLength: 2000, unit: "grapheme" })
  .filter((text) => text.trim().length > 0);

Deno.test("WorkflowGuidance: any valid guidance survives a YAML round trip unchanged", () => {
  fc.assert(
    fc.property(arbDescription, arbBody, (description, body) => {
      const guidance = WorkflowGuidanceSchema.parse({ description, body });
      const workflow = Workflow.create({
        name: "guided",
        jobs: [job],
        guidance,
      });
      const yaml = stringifyYaml(
        JSON.parse(JSON.stringify(workflow.toData())),
      );
      const read = Workflow.fromData(parseYaml(yaml) as WorkflowInput);
      assertEquals(read.guidance, guidance);
    }),
  );
});
