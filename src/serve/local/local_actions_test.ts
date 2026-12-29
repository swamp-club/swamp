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

import { assert, assertEquals } from "@std/assert";
import {
  actionCommand,
  actionErrorCode,
  attachedReply,
  FORWARDED_READS,
  isDelegatedAction,
  swampifyHandOffRequest,
  swampifyLaunchRequest,
} from "./local_actions.ts";

const RUN = "321991e2-f182-4bb2-9937-f94c18ed1bfd";

Deno.test("isDelegatedAction: only approve, reject, resume and cancel", () => {
  for (
    const t of [
      "workflow.approve",
      "workflow.reject",
      "workflow.resume",
      "workflow.cancel",
    ]
  ) assertEquals(isDelegatedAction(t), true, t);
  for (
    const t of ["workflow.run", "workflow.search", "cancel", "data.delete", 1]
  ) {
    assertEquals(isDelegatedAction(t), false, String(t));
  }
});

Deno.test("actionCommand: approve and reject name the workflow, the step and the run", () => {
  const payload = {
    workflowIdOrName: "gated",
    stepName: "example",
    runId: RUN,
  };
  assertEquals(actionCommand("workflow.approve", payload), {
    kind: "command",
    args: ["workflow", "approve", "gated", "example", `--run=${RUN}`, "--json"],
    detached: false,
    runId: RUN,
  });
  assertEquals(
    actionCommand("workflow.reject", payload),
    {
      kind: "command",
      args: [
        "workflow",
        "reject",
        "gated",
        "example",
        `--run=${RUN}`,
        "--json",
      ],
      detached: false,
      runId: RUN,
    },
  );
});

Deno.test("actionCommand: a decision's reason is one --reason= argument", () => {
  const payload = {
    workflowIdOrName: "gated",
    stepName: "example",
    runId: RUN,
  };
  for (const verb of ["approve", "reject"] as const) {
    const command = actionCommand(`workflow.${verb}`, {
      ...payload,
      reason: "--force\nchecked the ticket",
    });
    assertEquals(command, {
      kind: "command",
      args: [
        "workflow",
        verb,
        "gated",
        "example",
        `--run=${RUN}`,
        "--reason=--force\nchecked the ticket",
        "--json",
      ],
      detached: false,
      runId: RUN,
    });
    for (const reason of [undefined, "", "   ", 42]) {
      const without = actionCommand(`workflow.${verb}`, { ...payload, reason });
      assertEquals(
        without.kind === "command" &&
          without.args.some((a) => a.startsWith("--reason")),
        false,
      );
    }
  }
});

Deno.test("actionCommand: resume runs on its own; cancel waits", () => {
  const payload = { workflowIdOrName: "@acme/deploy", runId: RUN };
  assertEquals(actionCommand("workflow.resume", payload), {
    kind: "command",
    args: ["workflow", "resume", "@acme/deploy", `--run=${RUN}`, "--json"],
    detached: true,
    runId: RUN,
  });
  assertEquals(actionCommand("workflow.cancel", payload), {
    kind: "command",
    args: ["workflow", "cancel", "@acme/deploy", `--run=${RUN}`, "--json"],
    detached: false,
    runId: RUN,
  });
});

Deno.test("actionCommand: refuses anything that could read as a flag or is missing", () => {
  const cases: Array<[Parameters<typeof actionCommand>[0], unknown]> = [
    ["workflow.approve", {
      workflowIdOrName: "--all",
      stepName: "s",
      runId: RUN,
    }],
    ["workflow.approve", { workflowIdOrName: "w", stepName: "-x", runId: RUN }],
    ["workflow.approve", { workflowIdOrName: "w", runId: RUN }],
    ["workflow.resume", { workflowIdOrName: "w", runId: "--all" }],
    ["workflow.resume", { workflowIdOrName: "w", runId: "abc def" }],
    ["workflow.cancel", { workflowIdOrName: "w" }],
    ["workflow.cancel", { runId: RUN }],
    ["workflow.cancel", { workflowIdOrName: "  ", runId: RUN }],
    ["workflow.cancel", null],
  ];
  for (const [type, payload] of cases) {
    assertEquals(
      actionCommand(type, payload).kind,
      "invalid",
      JSON.stringify(payload),
    );
  }
});

Deno.test("attachedReply: a successful command's JSON is the result's data", () => {
  assertEquals(
    attachedReply("workflow.approve", "r1", {
      code: 0,
      stdout: '{"approved":true,"allGatesDecided":true}\n',
      stderr: "",
    }),
    {
      type: "workflow.approve",
      id: "r1",
      payload: { data: { approved: true, allGatesDecided: true } },
    },
  );
});

Deno.test("attachedReply: a failed command is an error frame with its message", () => {
  assertEquals(
    attachedReply("workflow.cancel", "r2", {
      code: 1,
      stdout: '{"error":"Run not found"}',
      stderr: "",
    }),
    {
      type: "error",
      id: "r2",
      error: { code: "workflow_cancel_failed", message: "Run not found" },
    },
  );
  assertEquals(
    attachedReply("workflow.reject", "r3", {
      code: 1,
      stdout: "",
      stderr: "\x1b[31merror\x1b[0m: something broke\nA second line\n",
    }).type,
    "error",
  );
  assertEquals(actionErrorCode("workflow.approve"), "workflow_approve_failed");
});

Deno.test("actionCommand: a decision passes its gate attempt as one argument", () => {
  const payload = {
    workflowIdOrName: "deploy",
    stepName: "gate",
    runId: "11111111-2222-3333-4444-555555555555",
    suspendedAt: "2026-11-06T10:00:00.000Z",
  };
  const command = actionCommand("workflow.approve", payload);
  assertEquals(command.kind, "command");
  if (command.kind === "command") {
    assertEquals(
      command.args.includes("--suspended-at=2026-11-06T10:00:00.000Z"),
      true,
    );
  }
});

Deno.test("actionCommand: a value that is not a time is refused, not dropped", () => {
  for (const suspendedAt of ["--repo-dir=/elsewhere", "yesterday", 7]) {
    assertEquals(
      actionCommand("workflow.reject", {
        workflowIdOrName: "deploy",
        stepName: "gate",
        runId: "11111111-2222-3333-4444-555555555555",
        suspendedAt,
      }).kind,
      "invalid",
    );
  }
});

Deno.test("swampifyLaunchRequest: needs the trust confirmation, a brief and an agent that can't read as a flag", () => {
  assertEquals(
    swampifyLaunchRequest({
      text: "Automate it",
      harness: "claude",
      trustConfirmed: true,
    }),
    { text: "Automate it", harness: "claude" },
  );
  for (
    const payload of [
      { text: "Automate it", harness: "claude" },
      { text: "Automate it", harness: "claude", trustConfirmed: "yes" },
      { text: " ", harness: "claude", trustConfirmed: true },
      { text: "Automate it", harness: "--yolo", trustConfirmed: true },
      { text: "Automate it", trustConfirmed: true },
      null,
    ]
  ) {
    assert("error" in swampifyLaunchRequest(payload), JSON.stringify(payload));
  }
});

Deno.test("swampifyHandOffRequest: needs a brief and an agent that can't read as a flag, but no trust", () => {
  assertEquals(
    swampifyHandOffRequest({ text: "Automate it", harness: "claude" }),
    { text: "Automate it", harness: "claude" },
  );
  for (
    const payload of [
      { text: " ", harness: "claude" },
      { text: "Automate it", harness: "--yolo" },
      { text: "Automate it" },
      null,
    ]
  ) {
    assert(
      "error" in swampifyHandOffRequest(payload),
      JSON.stringify(payload),
    );
  }
});

Deno.test("actionCommand: app.approve runs the CLI with what the operator saw", () => {
  assertEquals(
    actionCommand("app.approve", { name: "@acme/cost", capabilityKey: "k" }),
    {
      kind: "command",
      args: [
        "app",
        "approve",
        "@acme/cost",
        "--local",
        "--capability-key=k",
        "--json",
      ],
      detached: false,
      runId: "",
    },
  );
});

Deno.test("actionCommand: an app name can never read as a flag", () => {
  assertEquals(actionCommand("app.revoke", { name: "--help" }).kind, "invalid");
});

Deno.test("FORWARDED_READS: writes to app approvals never reach the child", () => {
  assertEquals(FORWARDED_READS.has("app.list"), true);
  assertEquals(FORWARDED_READS.has("app.approve"), false);
  assertEquals(FORWARDED_READS.has("app.revoke"), false);
});

Deno.test("FORWARDED_READS: the behavior page's method details reach the child", () => {
  assertEquals(FORWARDED_READS.has("model.method.describe"), true);
});

Deno.test("FORWARDED_READS: an app's data.subscribe reaches the child, run.attach does not", () => {
  assertEquals(FORWARDED_READS.has("data.subscribe"), true);
  // the child starts no runs, so run.attach there could only answer not_found
  assertEquals(FORWARDED_READS.has("run.attach"), false);
});
