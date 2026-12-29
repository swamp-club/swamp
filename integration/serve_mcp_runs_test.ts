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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { IntegrationLookup } from "../src/domain/access/integration_directory.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createWorkflowRunId } from "../src/domain/workflows/workflow_id.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createMcpRoute } from "../src/serve/mcp/mcp_route.ts";
import { HIDDEN_RUN_TEXT } from "../src/serve/mcp/tools.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import type { ServerTokenAuthResult } from "../src/serve/token_auth.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  saveGatedWorkflow,
  type ServeCtxOptions,
  type ServeRepo,
  testDelegationOf,
  withServeRepo,
} from "./serve_request_harness.ts";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
type Era = "modern" | "legacy";

const CLIENT = "integration:mcp-claude";

const MINTED = "direct:token";

interface TokenHolder {
  principalId: string;
  client: string;
  collectives: string[];
}

const PEOPLE: Record<string, TokenHolder> = {
  caller: { principalId: `user:${CALLER.id}`, client: CLIENT, collectives: [] },
  reader: { principalId: "user:reader", client: CLIENT, collectives: [] },
  nobody: { principalId: "user:nobody", client: CLIENT, collectives: [] },
  // the caller's own minted token while the caller has no sign-in to borrow from
  minted: { principalId: `user:${CALLER.id}`, client: MINTED, collectives: [] },
  // the same minted token while the caller's sign-in is in acme
  mintedMember: {
    principalId: `user:${CALLER.id}`,
    client: MINTED,
    collectives: ["acme"],
  },
  member: {
    principalId: `user:${CALLER.id}`,
    client: CLIENT,
    collectives: ["acme"],
  },
};

const EVERY_ACTION = grant({
  actions: ["read", "write", "run", "approve", "signal"],
  resource: { kind: "workflow", pattern: "*" },
});

const READER = grant({
  subject: { kind: "user", name: "reader" },
  actions: ["read"],
  resource: { kind: "workflow", pattern: "*" },
});

function tokenOf(name: string): ServerTokenAuthResult {
  const holder = PEOPLE[name];
  return {
    ok: true,
    principalId: holder.principalId,
    collectives: holder.collectives,
    groups: [],
    tokenName: name,
    tokenCreatedAt: "2026-11-01T00:00:00.000Z",
    client: holder.client,
    ...(holder.client === MINTED
      ? {}
      : { delegation: testDelegationOf(holder.client) }),
  } as ServerTokenAuthResult;
}

function routeFor(ctx: ConnectionContext) {
  return createMcpRoute({
    ctx,
    enabled: () => true,
    authenticate: (token) => Promise.resolve(tokenOf(token.split(".")[0])),
    origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
    readHealth: () => Promise.resolve({}),
  });
}

type ToolResult = {
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type Caller = (
  name: string,
  args: Record<string, unknown>,
  as?: string,
) => Promise<ToolResult>;

function callerOf(route: ReturnType<typeof routeFor>, era: Era): Caller {
  return async (name, args, as = "caller") => {
    const params: Record<string, unknown> = { name, arguments: args };
    const headers: Record<string, string> = {
      authorization: `Bearer ${as}.secret`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (era === "modern") {
      params._meta = {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      headers["mcp-protocol-version"] = MODERN;
      headers["mcp-method"] = "tools/call";
      headers["mcp-name"] = name;
    } else {
      headers["mcp-protocol-version"] = LEGACY;
    }
    const response = await route.handle(
      new Request("http://127.0.0.1:8080/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params,
        }),
      }),
      `10.1.0.${Math.floor(Math.random() * 250) + 1}`,
    );
    assertEquals(response.status, 200);
    const text = await response.text();
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data === undefined ? text : data.slice(6))
      .result as ToolResult;
  };
}

async function settled(ctx: ConnectionContext): Promise<void> {
  await waitFor(
    () => (ctx.activeRunRegistry?.size ?? 0) === 0,
    "runs left the registry",
  );
}

async function withMcp(
  grants: ReturnType<typeof grant>[],
  fn: (
    call: (era: Era) => Caller,
    repo: ServeRepo,
    ctx: ConnectionContext,
  ) => Promise<void>,
  options: ServeCtxOptions = {},
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const ctx = createServeCtx(repo, grants, { ...options, detached: true });
    const route = routeFor(ctx);
    try {
      await fn((era) => callerOf(route, era), repo, ctx);
    } finally {
      // a run still writing would hold the temp dir open
      await settled(ctx).catch(() => {});
    }
  });
}

async function storedRun(repo: ServeRepo, name: string, runId: string) {
  const workflow = await repo.repoContext.workflowRepo.findByName(name);
  return await repo.repoContext.workflowRunRepo.findById(
    workflow!.id,
    createWorkflowRunId(runId),
  );
}

interface Gated {
  name: string;
  runId: string;
  gate: Record<string, unknown>;
}

async function startGated(
  call: Caller,
  repo: ServeRepo,
  ctx: ConnectionContext,
  options: { autoResume?: boolean } = {},
): Promise<Gated> {
  const name = `gated-${crypto.randomUUID()}`;
  if (options.autoResume) {
    await repo.repoContext.workflowRepo.save(Workflow.create({
      name,
      autoResume: true,
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "gate",
          task: StepTask.manualApproval("Approve"),
        })],
      })],
    }));
  } else {
    await saveGatedWorkflow(repo, name, "gate");
  }
  const started = await call("workflow_run", { workflow: name });
  assertEquals(started.isError, undefined, started.content[0].text);
  const runId = started.structuredContent!.runId as string;
  await settled(ctx);
  const listed = await call("workflow_approval_list", { runId });
  const rows = listed.structuredContent!.approvals as Record<string, unknown>[];
  assertEquals(rows.length, 1);
  const row = rows[0];
  return {
    name,
    runId,
    gate: {
      runId,
      workflow: row.workflowName,
      step: row.stepName,
      job: row.jobName,
      suspendedAt: row.suspendedAt,
    },
  };
}

function test(name: string, fn: () => Promise<void>): void {
  Deno.test({
    name: `serve /mcp runs: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

function captureAudit(ctx: ConnectionContext): AuditEvent[] {
  const events: AuditEvent[] = [];
  (ctx as { auditEmitter?: unknown }).auditEmitter = {
    emit: (event: AuditEvent) => events.push(event),
    durableStalled: false,
  };
  (ctx as { instanceId?: string }).instanceId = "test-instance";
  return events;
}

for (const era of ["modern", "legacy"] as const) {
  test(`(${era}) run, follow to the approval gate, approve, and see it finish`, async () => {
    await withMcp([EVERY_ACTION], async (callIn, repo, ctx) => {
      const call = callIn(era);
      const audit = captureAudit(ctx);
      const gated = await startGated(call, repo, ctx, { autoResume: true });

      const paused = await call("workflow_run_get", { runId: gated.runId });
      assertEquals(paused.isError, undefined, paused.content[0].text);
      assertEquals(paused.structuredContent!.status, "suspended");

      const listed = await call("workflow_run_list", { workflow: gated.name });
      const runs = listed.structuredContent!.runs as { runId?: string }[];
      assertEquals(listed.structuredContent!.total, 1);
      assertEquals(runs.length, 1);

      const logs = await call("workflow_run_logs", { runId: gated.runId });
      assertEquals(logs.isError, undefined, logs.content[0].text);
      assertEquals(logs.structuredContent!.runId, gated.runId);

      const approved = await call("workflow_approve", gated.gate);
      assertEquals(approved.isError, undefined, approved.content[0].text);
      await waitFor(
        async () =>
          (await storedRun(repo, gated.name, gated.runId))?.status ===
            "succeeded",
        "the approved run finishes",
      );
      const finished = await call("workflow_run_get", { runId: gated.runId });
      assertEquals(finished.structuredContent!.status, "succeeded");
      // the action route leaves out where the run file lives
      assertEquals("path" in finished.structuredContent!, false);
      assertEquals(finished.content[0].text.includes(repo.repoDir), false);

      const run = (await storedRun(repo, gated.name, gated.runId))!;
      assertEquals(run.client, CLIENT);
      assertStringIncludes(JSON.stringify(run.initiatedBy), CALLER.id);
      const startEvent = audit.find((e) =>
        e.action === "workflow.run" && e.stage === "response"
      );
      assert(startEvent, "the start is audited");
      assertEquals(startEvent.principalId, CALLER.id);
      assertEquals(startEvent.client, CLIENT);
    });
  });
}

test("a retried workflow_run with the same key gets the first run", async () => {
  await withMcp([EVERY_ACTION], async (callIn, repo, ctx) => {
    const call = callIn("modern");
    const name = `gated-${crypto.randomUUID()}`;
    await saveGatedWorkflow(repo, name, "gate");
    const first = await call("workflow_run", {
      workflow: name,
      idempotencyKey: "retry-1",
    });
    await settled(ctx);
    const second = await call("workflow_run", {
      workflow: name,
      idempotencyKey: "retry-1",
    });
    assertEquals(
      second.structuredContent!.runId,
      first.structuredContent!.runId,
    );
    assertEquals(second.structuredContent!.replayed, true);
  });
});

test("reject fails the run at its gate, and cancel ends a suspended run", async () => {
  await withMcp([EVERY_ACTION], async (callIn, repo, ctx) => {
    const call = callIn("modern");
    const rejected = await startGated(call, repo, ctx);
    const reply = await call("workflow_reject", {
      ...rejected.gate,
      reason: "not today",
    });
    assertEquals(reply.isError, undefined, reply.content[0].text);
    await waitFor(
      async () =>
        (await storedRun(repo, rejected.name, rejected.runId))?.status ===
          "failed",
      "the rejected run fails",
    );

    const cancelled = await startGated(call, repo, ctx);
    const cancel = await call("workflow_cancel", { runId: cancelled.runId });
    assertEquals(cancel.isError, undefined, cancel.content[0].text);
    assertEquals(cancel.structuredContent!.status, "cancelled");
  });
});

test("a run waiting at its gate is not resumed, and the refusal names the gate", async () => {
  await withMcp([EVERY_ACTION], async (callIn, repo, ctx) => {
    const call = callIn("modern");
    const gated = await startGated(call, repo, ctx);
    const resumed = await call("workflow_resume", {
      runId: gated.runId,
      workflow: gated.name,
    });
    assertEquals(resumed.isError, true);
    assertStringIncludes(resumed.content[0].text, "awaiting_approval");
    assertStringIncludes(resumed.content[0].text, "step gate");
  });
});

test("a signal by wait id answers the wait and the run finishes", async () => {
  await withMcp([EVERY_ACTION], async (callIn, repo, ctx) => {
    const call = callIn("modern");
    const name = `signalled-${crypto.randomUUID()}`;
    await repo.repoContext.workflowRepo.save(Workflow.create({
      name,
      autoResume: true,
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "wait",
          task: StepTask.waitForSignal(
            3600,
            { type: "object", properties: { verdict: { type: "string" } } },
            "verdict",
          ),
        })],
      })],
    }));
    const started = await call("workflow_run", { workflow: name });
    const runId = started.structuredContent!.runId as string;
    await waitFor(
      async () => (await storedRun(repo, name, runId))?.status === "suspended",
      "the run waits for its signal",
    );
    await settled(ctx);
    const waits = await call("workflow_wait_list", { runId });
    const open = waits.structuredContent!.waits as { waitId: string }[];
    assertEquals(open.length, 1);
    const sent = await call("workflow_signal", {
      waitId: open[0].waitId,
      payload: { verdict: "ship" },
    });
    assertEquals(sent.isError, undefined, sent.content[0].text);
    await waitFor(
      async () => (await storedRun(repo, name, runId))?.status === "succeeded",
      "the signalled run finishes",
    );
  });
});

test("each tool refuses a member whose grants lack its action, and leaves the run as it was", async () => {
  await withMcp([EVERY_ACTION, READER], async (callIn, repo, ctx) => {
    const call = callIn("modern");
    const gated = await startGated(call, repo, ctx);

    const runRefused = await call(
      "workflow_run",
      { workflow: gated.name },
      "reader",
    );
    assertEquals(runRefused.isError, true);
    assertStringIncludes(runRefused.content[0].text, "forbidden");
    for (
      const [name, args] of [
        ["workflow_approve", gated.gate],
        ["workflow_reject", gated.gate],
        ["workflow_resume", { runId: gated.runId, workflow: gated.name }],
        ["workflow_cancel", { runId: gated.runId }],
        [
          "workflow_signal",
          { waitId: crypto.randomUUID(), payload: {} },
        ],
      ] as const
    ) {
      const refused = await call(name, args, "reader");
      assertEquals(refused.content[0].text, HIDDEN_RUN_TEXT, name);
    }
    const byKey = await call(
      "workflow_signal",
      { workflow: gated.name, key: "k", payload: {} },
      "reader",
    );
    assertEquals(byKey.isError, true);
    assertEquals(
      (await storedRun(repo, gated.name, gated.runId))!.status,
      "suspended",
    );

    for (const name of ["workflow_run_get", "workflow_run_logs"]) {
      const hidden = await call(name, { runId: gated.runId }, "nobody");
      assertEquals(hidden.content[0].text, HIDDEN_RUN_TEXT, name);
    }
    const runs = await call("workflow_run_list", {}, "nobody");
    assertEquals(runs.structuredContent?.runs ?? [], []);
    const approvals = await call("workflow_approval_list", {}, "nobody");
    assertEquals(approvals.structuredContent?.approvals ?? [], []);
    const waits = await call("workflow_wait_list", {}, "nobody");
    assertEquals(waits.structuredContent?.waits ?? [], []);
  });
});

test("another member's run reads exactly like a run that does not exist", async () => {
  const otherWorkflowsOnly = grant({
    subject: { kind: "user", name: "reader" },
    actions: ["read", "run", "approve", "signal"],
    resource: { kind: "workflow", pattern: "theirs-*" },
  });
  await withMcp(
    [EVERY_ACTION, otherWorkflowsOnly],
    async (callIn, repo, ctx) => {
      const call = callIn("modern");
      const gated = await startGated(call, repo, ctx);
      for (const name of ["workflow_run_get", "workflow_run_logs"]) {
        const theirs = await call(name, { runId: gated.runId }, "reader");
        const missing = await call(
          name,
          { runId: crypto.randomUUID() },
          "reader",
        );
        assertEquals(theirs.content[0].text, missing.content[0].text, name);
        assertEquals(theirs.content[0].text, HIDDEN_RUN_TEXT, name);
      }
      const approve = await call("workflow_approve", gated.gate, "reader");
      const approveMissing = await call(
        "workflow_approve",
        { ...gated.gate, runId: crypto.randomUUID() },
        "reader",
      );
      assertEquals(approve.content[0].text, approveMissing.content[0].text);
      const cancel = await call(
        "workflow_cancel",
        { runId: gated.runId },
        "reader",
      );
      const cancelMissing = await call(
        "workflow_cancel",
        { runId: crypto.randomUUID() },
        "reader",
      );
      assertEquals(cancel.content[0].text, cancelMissing.content[0].text);
    },
  );
});

const READ_ONLY_CEILING: IntegrationLookup = {
  standingOf: () => ({
    kind: "active",
    ceiling: Ceiling.parse({
      version: 1,
      ceiling: [{ actions: ["read"], resource: "workflow:*" }],
    }),
  }),
};

test("an MCP client's ceiling that leaves out run, approve and signal blocks them though the member's grants allow them", async () => {
  await withServeRepo(async (repo) => {
    resetRateLimitState();
    const open = createServeCtx(repo, [EVERY_ACTION], { detached: true });
    const gated = await startGated(
      callerOf(routeFor(open), "modern"),
      repo,
      open,
    );
    const ctx = createServeCtx(repo, [EVERY_ACTION], {
      detached: true,
      integrations: READ_ONLY_CEILING,
    });
    const call = callerOf(routeFor(ctx), "modern");
    try {
      const read = await call("workflow_run_get", { runId: gated.runId });
      assertEquals(read.isError, undefined, read.content[0].text);
      const run = await call("workflow_run", { workflow: gated.name });
      assertEquals(run.isError, true);
      const approve = await call("workflow_approve", gated.gate);
      assertEquals(approve.isError, true);
      const signal = await call("workflow_signal", {
        workflow: gated.name,
        key: "k",
        payload: {},
      });
      assertEquals(signal.isError, true);
      assertEquals(
        (await storedRun(repo, gated.name, gated.runId))!.status,
        "suspended",
      );
    } finally {
      await settled(ctx).catch(() => {});
      await settled(open).catch(() => {});
    }
  });
});

const APP_CLIENTS = 'client.startsWith("integration:mcp-")';
const SELF = "principal.sub == run.initiator.sub";

function denyApprove(
  id: string,
  subject: ReturnType<typeof grant>["subject"],
  condition: string,
) {
  return grant({
    id,
    subject,
    effect: "deny",
    actions: ["approve"],
    resource: { kind: "workflow", pattern: "*" },
    condition,
  });
}

const APPROVER = grant({
  subject: { kind: "user", name: "reader" },
  actions: ["read", "run", "approve"],
  resource: { kind: "workflow", pattern: "*" },
});

function actingAs(call: Caller, who: string): Caller {
  return (name, args) => call(name, args, who);
}

function decideArgs(tool: string, gated: Gated): Record<string, unknown> {
  return tool === "workflow_reject"
    ? { ...gated.gate, reason: "not mine to decide" }
    : gated.gate;
}

async function assertRefused(
  call: Caller,
  repo: ServeRepo,
  gated: Gated,
  as: string,
): Promise<void> {
  for (const tool of ["workflow_approve", "workflow_reject"]) {
    const reply = await call(tool, decideArgs(tool, gated), as);
    assertEquals(reply.isError, true, `${tool} as ${as}`);
    assertEquals(reply.content[0].text, HIDDEN_RUN_TEXT, `${tool} as ${as}`);
  }
  assertEquals(
    (await storedRun(repo, gated.name, gated.runId))!.status,
    "suspended",
  );
}

function canDecide(
  call: Caller,
  runId: string,
  as: string,
): Promise<unknown> {
  return call("workflow_approval_list", { runId }, as).then((listed) =>
    (listed.structuredContent!.approvals as Record<string, unknown>[])[0]
      .canDecide
  );
}

function denialsBy(audit: AuditEvent[], grantId: string, client: string) {
  return audit.filter((e) =>
    e.outcome === "denied" && e.decision?.grantId === grantId &&
    e.client === client
  );
}

async function approvedAndFinished(
  call: Caller,
  repo: ServeRepo,
  gated: Gated,
  as: string,
): Promise<void> {
  const approved = await call("workflow_approve", gated.gate, as);
  assertEquals(approved.isError, undefined, approved.content[0].text);
  await waitFor(
    async () =>
      (await storedRun(repo, gated.name, gated.runId))?.status ===
        "succeeded",
    "the approved run finishes",
  );
}

for (const era of ["modern", "legacy"] as const) {
  test(`(${era}) a deny on approve for MCP clients refuses approve and reject from the app, and the member's minted token still approves`, async () => {
    const denyApps = denyApprove(
      "deny-apps",
      { kind: "user", name: CALLER.id },
      APP_CLIENTS,
    );
    await withMcp([EVERY_ACTION, denyApps], async (callIn, repo, ctx) => {
      const call = callIn(era);
      const gated = await startGated(call, repo, ctx, { autoResume: true });
      const audit = captureAudit(ctx);

      await assertRefused(call, repo, gated, "caller");
      assertEquals(await canDecide(call, gated.runId, "caller"), false);
      assert(
        denialsBy(audit, "deny-apps", CLIENT).length >= 2,
        JSON.stringify(audit),
      );

      assertEquals(await canDecide(call, gated.runId, "minted"), true);
      await approvedAndFinished(call, repo, gated, "minted");
    });
  });
}

test("a self-approval deny written for the person refuses both the app and their minted token, and another member decides", async () => {
  const denySelf = denyApprove(
    "deny-self",
    { kind: "user", name: CALLER.id },
    SELF,
  );
  await withMcp(
    [EVERY_ACTION, APPROVER, denySelf],
    async (callIn, repo, ctx) => {
      const call = callIn("modern");
      const gated = await startGated(call, repo, ctx, { autoResume: true });
      const audit = captureAudit(ctx);

      await assertRefused(call, repo, gated, "caller");
      await assertRefused(call, repo, gated, "minted");
      assert(denialsBy(audit, "deny-self", CLIENT).length >= 2);
      assert(denialsBy(audit, "deny-self", MINTED).length >= 2);

      await approvedAndFinished(call, repo, gated, "reader");

      const theirs = await startGated(actingAs(call, "reader"), repo, ctx, {
        autoResume: true,
      });
      await approvedAndFinished(call, repo, theirs, "minted");
    },
  );
});

test("a self-approval deny written for a collective refuses the app sign-in and the minted token that borrows the collective, but not a minted token with nothing to borrow", async () => {
  const denyCollective = denyApprove(
    "deny-acme",
    { kind: "collective", name: "acme" },
    SELF,
  );
  await withMcp(
    [EVERY_ACTION, APPROVER, denyCollective],
    async (callIn, repo, ctx) => {
      const call = callIn("modern");
      const gated = await startGated(call, repo, ctx, { autoResume: true });
      const audit = captureAudit(ctx);

      await assertRefused(call, repo, gated, "member");
      assert(denialsBy(audit, "deny-acme", CLIENT).length >= 2);
      await assertRefused(call, repo, gated, "mintedMember");
      assert(denialsBy(audit, "deny-acme", MINTED).length >= 2);

      await approvedAndFinished(call, repo, gated, "minted");

      const theirs = await startGated(actingAs(call, "reader"), repo, ctx, {
        autoResume: true,
      });
      await approvedAndFinished(call, repo, theirs, "member");
    },
  );
});
