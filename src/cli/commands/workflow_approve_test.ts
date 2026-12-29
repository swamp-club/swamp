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
import type { WorkflowApproveData } from "../../libswamp/workflows/approve.ts";
import { captureStdout, hintTestContext } from "./command_hint_test_helpers.ts";
import {
  describePendingGates,
  remoteResumeDecision,
  renderApproveResult,
  serveIsResuming,
  workflowApproveCommand,
} from "./workflow_approve.ts";

Deno.test("serveIsResuming: true only when serve reports it resumed the run", () => {
  assertEquals(serveIsResuming({ autoResumed: true }), true);
  assertEquals(serveIsResuming({ autoResumed: false }), false);
  assertEquals(serveIsResuming({}), false);
});

const RUN_ID = "8603d973-24ca-4f36-9c04-7b7c39a4a41a";

function approval(
  overrides: Partial<WorkflowApproveData> = {},
): WorkflowApproveData {
  return {
    runId: RUN_ID,
    workflowName: "wipe-drive",
    stepName: "gate",
    approved: true,
    decidedBy: "tester",
    reason: null,
    allGatesDecided: true,
    ...overrides,
  };
}

Deno.test("renderApproveResult: prints the resume command unquoted on one line", () => {
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext(), approval())
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID}`,
  ]);
});

Deno.test("renderApproveResult: names the real server instead of a placeholder", () => {
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext(), approval(), {
      server: "ws://localhost:9090",
      serveResuming: false,
    })
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID} --server ws://localhost:9090`,
  ]);
});

Deno.test("renderApproveResult: leaves --server out when the server came from the environment", () => {
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext(), approval(), { serveResuming: false })
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID}`,
  ]);
});

Deno.test("renderApproveResult: prints no resume command when serve resumes the run", () => {
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext(), approval(), {
      server: "ws://localhost:9090",
      serveResuming: true,
    })
  );
  assertEquals(lines, []);
});

Deno.test("renderApproveResult: prints the parent's resume command for a nested run", () => {
  const resumeCommand =
    "swamp workflow resume parent-wf --run 0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a";
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({
        awaitingParent: {
          workflowId: "parent-id",
          workflowName: "parent-wf",
          runId: "0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a",
          resumeCommand,
        },
      }),
    )
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID}`,
    `Once it finishes, resume the parent run: ${resumeCommand}`,
  ]);
});

Deno.test("renderApproveResult: --quiet prints no commands", () => {
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext({ verbosity: "quiet" }), approval())
  );
  assertEquals(lines, []);
});

Deno.test("renderApproveResult: JSON mode prints only the approval", () => {
  const data = approval();
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext({ outputMode: "json" }), data)
  );
  assertEquals(lines.map((l) => JSON.parse(l)), [data]);
});

Deno.test("renderApproveResult: through serve, names the real server in the parent's resume command", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({
        awaitingParent: {
          workflowId: "parent-id",
          workflowName: "parent-wf",
          runId: "0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a",
          resumeCommand:
            "swamp workflow resume parent-wf --run 0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a --server <url>",
        },
      }),
      { server: "ws://localhost:9090", serveResuming: false },
    )
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID} --server ws://localhost:9090`,
    "Once it finishes, resume the parent run unless serve resumes it automatically: swamp workflow resume parent-wf --run 0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a --server ws://localhost:9090",
  ]);
});

Deno.test("renderApproveResult: a workflow name carrying an escape sequence never reaches stdout raw (swamp-club#3027)", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({ workflowName: "wipe\u001b]0;pwned\u0007drive" }),
    )
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume $'wipe\\x1b]0;pwned\\x07drive' --run ${RUN_ID}`,
  ]);
  assertEquals(lines.join("\n").includes("\u001b"), false);
});

Deno.test("renderApproveResult: a run its owner resumes says so, with a local resume command, for the run and its parent (swamp-club#4245)", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({
        ownerResumes: true,
        awaitingParent: {
          resumeCommand: "swamp workflow resume parent --run parent-run",
        },
      } as Partial<WorkflowApproveData>),
      { server: "wss://serve.example", serveResuming: false },
    )
  );
  assertEquals(lines, [
    `If you started this run: swamp workflow resume wipe-drive --run ${RUN_ID}`,
    "Once it finishes, resume the parent run: swamp workflow resume parent --run parent-run",
  ]);
});

Deno.test("renderApproveResult: a partly approved run its owner resumes gets the local resume command, never --server (swamp-club#4290)", () => {
  const data = approval({
    allGatesDecided: false,
    ownerResumes: true,
    awaitingParent: {
      resumeCommand: "swamp workflow resume parent --run parent-run",
    },
  } as Partial<WorkflowApproveData>);
  const lines = captureStdout(() =>
    renderApproveResult(hintTestContext(), data, {
      server: "wss://serve.example",
      serveResuming: false,
    })
  );
  assertEquals(lines, [
    `If you started this run: swamp workflow resume wipe-drive --run ${RUN_ID}`,
    "Once it finishes, resume the parent run: swamp workflow resume parent --run parent-run",
  ]);
  const json = captureStdout(() =>
    renderApproveResult(hintTestContext({ outputMode: "json" }), data, {
      server: "wss://serve.example",
      serveResuming: false,
    })
  );
  const parsed = JSON.parse(json.join("\n"));
  assertEquals(parsed.ownerResumes, true);
  assertEquals(parsed.allGatesDecided, false);
});

Deno.test("workflowApproveCommand: has a --resume option", () => {
  const option = workflowApproveCommand.getOption("resume");
  assertEquals(option?.name, "resume");
});

Deno.test("remoteResumeDecision: never resumes a run serve or its owner resumes", () => {
  assertEquals(
    remoteResumeDecision({ allGatesDecided: true, autoResumed: true }),
    "serve_resuming",
  );
  assertEquals(
    remoteResumeDecision({ allGatesDecided: true, ownerResumes: true }),
    "owner_resumes",
  );
  assertEquals(remoteResumeDecision({ allGatesDecided: false }), "pending");
  assertEquals(
    remoteResumeDecision({ allGatesDecided: true, autoResumed: false }),
    "resume",
  );
  assertEquals(remoteResumeDecision({ allGatesDecided: true }), "resume");
});

Deno.test("describePendingGates: names each gate by kind, qualifying a step name used in two jobs", () => {
  assertEquals(
    describePendingGates(approval({
      allGatesDecided: false,
      pendingGates: {
        approvals: [
          { jobName: "a", stepName: "gate" },
          { jobName: "b", stepName: "gate" },
        ],
        signalWaits: [{ jobName: "a", stepName: "deploy" }],
        nestedRuns: [{ jobName: "a", stepName: "call-child" }],
      },
    })),
    "a/gate (approval), b/gate (approval), deploy (signal), call-child (nested run)",
  );
  assertEquals(
    describePendingGates(approval({ allGatesDecided: false })),
    "other gates are still pending",
  );
});

Deno.test("renderApproveResult: --resume on a run it resumes prints no resume or parent command", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({
        awaitingParent: {
          resumeCommand: "swamp workflow resume parent --run parent-run",
        },
      } as Partial<WorkflowApproveData>),
      undefined,
      { resuming: true },
    )
  );
  assertEquals(lines, []);
});

Deno.test("renderApproveResult: --resume on a run with gates left keeps the resume command", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({ allGatesDecided: false }),
      undefined,
      { resuming: false },
    )
  );
  assertEquals(lines, [
    `After approval: swamp workflow resume wipe-drive --run ${RUN_ID}`,
  ]);
});

Deno.test("renderApproveResult: --resume in JSON mode adds resuming to the approval", () => {
  const data = approval();
  for (const resuming of [true, false]) {
    const lines = captureStdout(() =>
      renderApproveResult(
        hintTestContext({ outputMode: "json" }),
        data,
        undefined,
        { resuming },
      )
    );
    assertEquals(lines.map((l) => JSON.parse(l)), [{ ...data, resuming }]);
  }
});

Deno.test("remoteResumeDecision: a replay never starts a resume", () => {
  assertEquals(
    remoteResumeDecision({ replayed: true, allGatesDecided: true }),
    "pending",
  );
});

Deno.test("workflowApproveCommand: supports receipt keys and job selection", () => {
  assertEquals(
    workflowApproveCommand.getOption("idempotency-key") !== undefined,
    true,
  );
  assertEquals(workflowApproveCommand.getOption("job") !== undefined, true);
});

Deno.test("renderApproveResult: a replay with --resume explains that no resume ran", () => {
  const lines = captureStdout(() =>
    renderApproveResult(
      hintTestContext(),
      approval({ replayed: true, decidedAt: "2026-01-01T00:00:00.000Z" }),
      undefined,
      { resuming: false },
    )
  );
  assertEquals(lines, [
    "This replay did not resume the run. Check its status before resuming.",
  ]);
});
