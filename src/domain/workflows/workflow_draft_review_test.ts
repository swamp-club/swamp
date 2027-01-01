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
import { workflowOfDraft } from "./workflow_draft.ts";
import {
  reviewWorkflowDraft,
  type WorkflowDraftNoticeCode,
} from "./workflow_draft_review.ts";

const reads = {
  name: "look",
  task: { type: "behavior", behavior: "servers", methodName: "list" },
};
const review = (steps: unknown[], rest: Record<string, unknown> = {}) =>
  reviewWorkflowDraft(
    workflowOfDraft("draft", { jobs: [{ name: "main", steps }], ...rest }),
  );
const withInput = (value: string) =>
  review([{ ...reads, task: { ...reads.task, inputs: { value } } }]);
const codes = (result: ReturnType<typeof review>): WorkflowDraftNoticeCode[] =>
  result.notices.map((n) => n.code);

Deno.test("reviewWorkflowDraft: names every behavior and workflow that runs, calls in expressions included", () => {
  const { runs, notices } = review([
    reads,
    {
      name: "new",
      task: {
        type: "behavior",
        behaviorType: "@acme/disk",
        behaviorName: "disk",
        methodName: "read",
        inputs: { limit: 20 },
      },
    },
    { name: "nested", task: { type: "workflow", workflowIdOrName: "report" } },
    {
      name: "checked",
      task: {
        type: "assert",
        message: "It is clean",
        expr: 'model.method("hidden", "wipe", {}).ok == true',
      },
    },
  ]);
  assertEquals(
    runs.map((r) => [r.kind, r.target, r.method, r.type]),
    [
      ["behavior", "servers", "list", undefined],
      ["new_behavior", "disk", "read", "@acme/disk"],
      ["workflow", "report", undefined, undefined],
      ["behavior", "hidden", "wipe", undefined],
    ],
  );
  assertEquals(runs[1].inputs, { limit: 20 });
  assertEquals(notices, []);
});

for (
  const [what, expression, expected] of [
    ["a vault read", '${{ vault.get("prod", "key") }}', ["vault"]],
    [
      "a vault read through another name",
      '${{ cel.bind(v, vault, v.get("prod", "key")) }}',
      ["vault"],
    ],
    ["the word in a text", '${{ "vault.get(1)" }}', []],
    ["an environment read", "${{ env.HOME }}", ["env"]],
    ["an expression that can't be read", "${{ a b }}", [
      "unreadable_expression",
    ]],
    [
      "a method chosen at run time",
      '${{ model.method(inputs.m, "run", {}) }}',
      [
        "computed_run",
      ],
    ],
  ] as const
) {
  Deno.test(`reviewWorkflowDraft: ${what} gives ${expected.join() || "no notice"}`, () => {
    const result = withInput(expression);
    assertEquals(codes(result), [...expected]);
    for (const notice of result.notices) assertEquals(notice.at.length, 1);
  });
}

Deno.test("reviewWorkflowDraft: notices a schedule, a signal, guidance and a target chosen at run time", () => {
  assertEquals(
    codes(review([reads], { trigger: { schedule: "0 8 * * *" } })),
    ["schedule"],
  );
  assertEquals(
    codes(review([reads], { trigger: { signal: { key: "go" } } })),
    ["signal"],
  );
  assertEquals(
    codes(
      review([reads], { guidance: { description: "Use it", body: "Do it" } }),
    ),
    ["guidance"],
  );
  const chosen = review([{
    ...reads,
    task: { ...reads.task, behavior: "${{ inputs.which }}" },
  }]);
  assertEquals(codes(chosen), ["computed_run"]);
  assertEquals(chosen.runs[0].computed, true);
});

Deno.test("reviewWorkflowDraft: a notice names the job and step, whatever is in their names", () => {
  const { notices } = review([{
    ...reads,
    name: 'a "b"]].x',
    task: { ...reads.task, inputs: { key: '${{ vault.get("v", "k") }}' } },
  }]);
  assertEquals(notices[0].at, ['main / a "b"]].x: task.inputs.key']);
});
