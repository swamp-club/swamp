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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { refuseRunOfBehavior } from "./run_selector.ts";

const RUN = "run-1";

function query(input: Parameters<typeof refuseRunOfBehavior>[0]): string {
  const error = refuseRunOfBehavior({ runId: RUN, ...input });
  assertEquals(error?.code, "validation_failed");
  assertStringIncludes(error!.message, "--workflow");
  return error!.message.slice(error!.message.indexOf("swamp data query"));
}

Deno.test("refuseRunOfBehavior: names the query that reads what the run wrote", () => {
  assertEquals(
    query({ modelIdOrName: "seen", dataName: "result", includeContent: true }),
    `swamp data query 'workflowRunId == "run-1" && model("seen") && name == "result" && version >= 0' --select content`,
  );
  assertEquals(
    query({ modelIdOrName: "seen", dataName: "result", includeContent: false }),
    `swamp data query 'workflowRunId == "run-1" && model("seen") && name == "result" && version >= 0'`,
  );
  assertEquals(
    query({ modelIdOrName: "seen" }),
    `swamp data query 'workflowRunId == "run-1" && model("seen") && version >= 0'`,
  );
});

Deno.test("refuseRunOfBehavior: a behavior type narrows the query by type and name", () => {
  assertEquals(
    query({ modelIdOrName: "edge-1", modelType: "swamp.serve-share" }),
    `swamp data query 'workflowRunId == "run-1" && modelType == "swamp/serve-share" && modelName == "edge-1" && version >= 0'`,
  );
});

Deno.test("refuseRunOfBehavior: a resolved behavior is named by id, an unresolved one as given", () => {
  const resolved = { modelIdOrName: "id-1", modelType: "a/b", byId: true };
  assertEquals(
    query({ ...resolved, expectedName: "seen" }),
    `swamp data query 'workflowRunId == "run-1" && modelType == "a/b" && modelId == "id-1" && version >= 0'`,
  );
  assertEquals(
    query({ modelIdOrName: "nosuch", byId: true }),
    `swamp data query 'workflowRunId == "run-1" && model("nosuch") && version >= 0'`,
  );
  assertEquals(
    query({
      modelIdOrName: "gone",
      recordedOwner: { modelType: "a/b", modelId: "id-2", modelName: "gone" },
    }),
    `swamp data query 'workflowRunId == "run-1" && modelType == "a/b" && modelId == "id-2" && version >= 0'`,
  );
});

Deno.test("refuseRunOfBehavior: quotes in a name are escaped for CEL and the shell", () => {
  assertEquals(
    query({ modelIdOrName: `it's "x"` }),
    `swamp data query 'workflowRunId == "run-1" && model("it'"'"'s \\"x\\"") && version >= 0'`,
  );
});

Deno.test("refuseRunOfBehavior: a type that is not one is refused as such", () => {
  const error = refuseRunOfBehavior({
    runId: RUN,
    modelIdOrName: "seen",
    modelType: "",
  });
  assertEquals(error?.message, "Not a behavior type: ");
});

Deno.test("refuseRunOfBehavior: allows a run of a workflow, no run, an empty run and no behavior", () => {
  for (
    const input of [
      { runId: RUN, workflowName: "deploy" },
      { runId: RUN, workflowName: "deploy", modelIdOrName: "result" },
      { modelIdOrName: "seen" },
      { runId: "", modelIdOrName: "seen" },
      { runId: RUN },
    ]
  ) assertEquals(refuseRunOfBehavior(input), undefined);
});
