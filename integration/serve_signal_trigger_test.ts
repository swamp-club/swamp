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
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import type { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import {
  claimSignalStart,
  currentSignalStart,
} from "../src/domain/workflows/signal_start_claim.ts";
import { SIGNAL_TRIGGER_PRINCIPAL } from "../src/domain/access/service_principal.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import { createSignalRunStarter } from "../src/serve/signal_start.ts";
import {
  handleSignalHttpRequest,
  matchSignalRoute,
  type SignalHttpDeps,
} from "../src/serve/signal_http.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import {
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";
import { ctxWith, workflowGrant } from "./serve_signal_harness.ts";
import { startProcessHost } from "./process_host.ts";

await initializeLogging({});

const KEY = "pr-opened";
const opts = { sanitizeOps: false, sanitizeResources: false };
const WAIT_SCHEMA = {
  type: "object" as const,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const } },
};

/** started by a signal for one PR, then waits on the same key for that PR */
async function triggeredWorkflow(repo: ServeRepo): Promise<Workflow> {
  const workflow = Workflow.create({
    name: `on-pr-${crypto.randomUUID().slice(0, 8)}`,
    autoResume: false,
    inputs: {
      required: ["pr", "title"],
      properties: { pr: { type: "string" }, title: { type: "string" } },
    },
    trigger: {
      signal: {
        key: KEY,
        scope: "pr",
        inputs: { title: "${{ signal.payload.title }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "review",
        task: StepTask.waitForSignal(3600, WAIT_SCHEMA, KEY, undefined, "pr"),
      })],
    })],
  });
  await repo.repoContext.workflowRepo.save(workflow);
  return workflow;
}

const SERVICE_RUN: Grant = grant({
  subject: { kind: "service", name: SIGNAL_TRIGGER_PRINCIPAL.id },
  actions: ["run", "read", "write"],
  resource: { kind: "workflow", pattern: "*" },
});

function serveCtx(
  repo: ServeRepo,
  grants: Grant[],
  audit?: AuditEvent[],
): ConnectionContext & { activeRunRegistry: ActiveRunRegistry } {
  return {
    ...ctxWith(repo, grants, audit ? { audit } : {}),
    activeRunRegistry: new ActiveRunRegistry(),
  };
}

function signalByKey(
  ctx: ConnectionContext,
  workflow: string,
  scope: string,
  payload: unknown,
  options: {
    acceptsStarted?: boolean;
    idempotencyKey?: string;
    key?: string;
  } = {},
): Promise<Frame[]> {
  return sendRequest(ctx, {
    type: "workflow.signal",
    id: `signal-${crypto.randomUUID()}`,
    payload: {
      workflow,
      key: options.key ?? KEY,
      scope,
      payload,
      acceptsPending: true,
      acceptsReceipt: true,
      ...(options.acceptsStarted === false ? {} : { acceptsStarted: true }),
      ...(options.idempotencyKey !== undefined
        ? { idempotencyKey: options.idempotencyKey }
        : {}),
    },
  });
}

function replyOf(frames: Frame[]): Record<string, unknown> {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const frame = frames.find((f) => f.type === "workflow.signal");
  assert(frame, JSON.stringify(frames));
  return frame.payload as Record<string, unknown>;
}

function waitStore(repo: ServeRepo) {
  const waits = repo.repoContext.signalWaits;
  assert(waits?.supported, "the test repo holds wait records");
  return waits.store;
}

async function runsOf(
  repo: ServeRepo,
  workflow: Workflow,
): Promise<WorkflowRun[]> {
  return await repo.repoContext.workflowRunRepo.findAllByWorkflowId(
    createWorkflowId(workflow.id),
  );
}

async function settled(ctx: { activeRunRegistry: ActiveRunRegistry }) {
  await waitFor(
    () => ctx.activeRunRegistry.list().length === 0,
    "every run a signal started has left the registry",
  );
}

async function suspendedRun(
  repo: ServeRepo,
  workflow: Workflow,
  runId: string,
): Promise<WorkflowRun> {
  let found: WorkflowRun | undefined;
  await waitFor(async () => {
    found = (await runsOf(repo, workflow)).find((run) =>
      run.id === runId && run.status === "suspended"
    );
    return found !== undefined;
  }, `run ${runId} suspends at its wait`);
  return found!;
}

Deno.test({
  name:
    "serve signal trigger: a signal for a trigger key with no run starts one, attributed to the sender, with the mapped inputs",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const audit: AuditEvent[] = [];
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ], audit);

      const reply = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "Fix it" }),
      );
      const started = reply.started as Record<string, unknown>;
      assert(started, JSON.stringify(reply));
      assertEquals(started.workflowName, workflow.name);
      assertEquals(started.key, KEY);
      assertEquals(started.scope, "PR-7");

      const run = await suspendedRun(repo, workflow, started.runId as string);
      assertEquals(run.triggerSource, "signal");
      assertEquals(run.initiatedBy, "user:caller");
      assertEquals(run.inputs, { pr: "PR-7", title: "Fix it" });
      assert(
        audit.some((e) => e.action === "workflow.signal.started"),
        JSON.stringify(audit.map((e) => e.action)),
      );
      assertEquals(
        JSON.stringify(audit).includes("Fix it"),
        false,
        "the payload is never audited",
      );
      await settled(ctx);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: the next signal for the item wakes its waiting run, and once that run ends the item starts a new one",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read", "run"], workflow.name),
        SERVICE_RUN,
      ]);
      const first = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "One" }),
      ).started as Record<string, unknown>;
      const runId = first.runId as string;
      await suspendedRun(repo, workflow, runId);
      await settled(ctx);

      const woke = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { verdict: "ship" }),
      );
      assertEquals((woke.data as Record<string, unknown>).runId, runId);
      assertEquals((await runsOf(repo, workflow)).length, 1);

      const resumed = await sendRequest(ctx, {
        type: "workflow.resume",
        id: `resume-${crypto.randomUUID()}`,
        payload: { workflowIdOrName: workflow.name, runId },
      });
      assertEquals(errorFrame(resumed), undefined, JSON.stringify(resumed));
      await waitFor(
        async () =>
          (await currentSignalStart(waitStore(repo), {
            workflowId: workflow.id,
            key: KEY,
            scope: "PR-7",
          })).kind === "free",
        "the ended run releases its item",
      );

      const next = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "Two" }),
      ).started as Record<string, unknown>;
      assert(next, "a second run starts once the first has ended");
      assert(next.runId !== runId);
      await suspendedRun(repo, workflow, next.runId as string);
      await settled(ctx);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a retry with the same idempotency key answers the run it started, and starts no other",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ]);
      const first = replyOf(
        await signalByKey(ctx, workflow.name, "PR-9", { title: "x" }, {
          idempotencyKey: "delivery-1",
        }),
      ).started as Record<string, unknown>;
      const again = replyOf(
        await signalByKey(ctx, workflow.name, "PR-9", { title: "x" }, {
          idempotencyKey: "delivery-1",
        }),
      ).started as Record<string, unknown>;
      assertEquals(again.runId, first.runId);
      assertEquals(again.duplicate, true);
      await suspendedRun(repo, workflow, first.runId as string);
      assertEquals((await runsOf(repo, workflow)).length, 1);
      await settled(ctx);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a payload the trigger cannot map is refused invalid_payload and starts nothing",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ]);
      const frames = await signalByKey(ctx, workflow.name, "PR-1", {
        other: true,
      });
      const error = errorFrame(frames)?.error as {
        details?: Record<string, unknown>;
      };
      assertEquals(error?.details?.refusal, "invalid_payload");
      assertEquals(JSON.stringify(frames).includes("signal.payload"), false);
      assertEquals((await runsOf(repo, workflow)).length, 0);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a grant denying the signal-trigger service run refuses the signal start_denied and audits the denial",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const audit: AuditEvent[] = [];
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read", "run"], workflow.name),
        { ...SERVICE_RUN, id: crypto.randomUUID(), effect: "deny" },
      ], audit);
      const frames = await signalByKey(ctx, workflow.name, "PR-1", {
        title: "x",
      });
      const error = errorFrame(frames)?.error as {
        details?: Record<string, unknown>;
      };
      assertEquals(
        error?.details?.refusal,
        "start_denied",
        JSON.stringify(frames),
      );
      assertEquals((await runsOf(repo, workflow)).length, 0);
      assert(
        audit.some((e) =>
          e.outcome === "denied" &&
          e.principalId === SIGNAL_TRIGGER_PRINCIPAL.id
        ),
        JSON.stringify(audit.map((e) => [e.action, e.outcome, e.principalId])),
      );
      assertEquals(
        (await currentSignalStart(waitStore(repo), {
          workflowId: workflow.id,
          key: KEY,
          scope: "PR-1",
        })).kind,
        "free",
      );
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a sender who may only signal, or a client from before started, is told only the receipt",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const signalOnly = serveCtx(repo, [
        workflowGrant(["signal"], workflow.name),
        SERVICE_RUN,
      ]);
      const hidden = replyOf(
        await signalByKey(signalOnly, workflow.name, "PR-1", { title: "x" }),
      );
      assertEquals(Object.keys(hidden), ["accepted"]);
      await waitFor(
        async () => (await runsOf(repo, workflow)).length === 1,
        "the run starts all the same",
      );
      assertEquals(
        JSON.stringify(hidden).includes((await runsOf(repo, workflow))[0].id),
        false,
      );

      const older = serveCtx(repo, [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ]);
      const receipt = replyOf(
        await signalByKey(older, workflow.name, "PR-2", { title: "y" }, {
          acceptsStarted: false,
        }),
      );
      assertEquals(Object.keys(receipt), ["accepted"]);
      await settled(signalOnly);
      await settled(older);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a run suspended at another wait keeps its item, so the next signal is held for it only if it maps, starts nothing, and is taken when the run waits on the key",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = Workflow.create({
        name: `on-pr-${crypto.randomUUID().slice(0, 8)}`,
        autoResume: false,
        inputs: {
          required: ["pr", "title"],
          properties: { pr: { type: "string" }, title: { type: "string" } },
        },
        trigger: {
          signal: {
            key: KEY,
            scope: "pr",
            inputs: { title: "${{ signal.payload.title }}" },
          },
        },
        jobs: [Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(
                3600,
                WAIT_SCHEMA,
                "reviewed",
                undefined,
                "pr",
              ),
            }),
            Step.create({
              name: "merge",
              task: StepTask.waitForSignal(
                3600,
                WAIT_SCHEMA,
                KEY,
                undefined,
                "pr",
              ),
              dependsOn: [
                { step: "review", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        })],
      });
      await repo.repoContext.workflowRepo.save(workflow);
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read", "run"], workflow.name),
        SERVICE_RUN,
      ]);
      const first = replyOf(
        await signalByKey(ctx, workflow.name, "PR-5", { title: "One" }),
      ).started as Record<string, unknown>;
      const runId = first.runId as string;
      await suspendedRun(repo, workflow, first.runId as string);
      await settled(ctx);
      assertEquals(
        (await currentSignalStart(waitStore(repo), {
          workflowId: workflow.id,
          key: KEY,
          scope: "PR-5",
        })).kind,
        "held",
      );

      // held, it would start the next run if not taken, so it must map too
      const unmappable = errorFrame(
        await signalByKey(ctx, workflow.name, "PR-5", { verdict: "ship" }),
      )?.error as { message: string; details?: { refusal?: string } };
      assertEquals(unmappable.details?.refusal, "invalid_payload");
      assertStringIncludes(
        unmappable.message,
        "starts the item's next run if that run does not take it",
      );

      const second = replyOf(
        await signalByKey(ctx, workflow.name, "PR-5", {
          verdict: "ship",
          title: "Two",
        }),
      );
      assert(second.pending, JSON.stringify(second));
      assertEquals(
        (second.pending as Record<string, unknown>).heldForRun,
        true,
      );
      assertEquals((await runsOf(repo, workflow)).length, 1);

      const reviewed = replyOf(
        await signalByKey(ctx, workflow.name, "PR-5", { verdict: "ok" }, {
          key: "reviewed",
        }),
      );
      assertEquals((reviewed.data as Record<string, unknown>).runId, runId);
      const resumed = await sendRequest(ctx, {
        type: "workflow.resume",
        id: `resume-${crypto.randomUUID()}`,
        payload: { workflowIdOrName: workflow.name, runId },
      });
      assertEquals(errorFrame(resumed), undefined, JSON.stringify(resumed));
      // the merge step takes the held signal without a new one, so the run ends
      await waitFor(
        async () =>
          (await runsOf(repo, workflow)).some((run) =>
            run.id === runId && run.status === "succeeded"
          ),
        "the run takes the held signal at its wait on the key and succeeds",
      );
      assertEquals((await runsOf(repo, workflow)).length, 1);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: two serves on one store, each sent a signal for one item at once, start one run between them, which takes the other signal held for it",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const grants = [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ];
      const here = serveCtx(repo, grants);
      const answers: Record<string, unknown>[] = [];
      let other: ReturnType<typeof serveCtx> | undefined;
      const host = startProcessHost<"signal", Record<string, unknown>>(
        "second-serve",
        (post) => {
          const ctx = serveCtx(repo, grants);
          other = ctx;
          return () => {
            signalByKey(ctx, workflow.name, "PR-7", {
              title: "From two",
              verdict: "ship",
            })
              .then((frames) => post(replyOf(frames)))
              .catch((error) => post({ error: String(error) }));
          };
        },
        (answer) => void answers.push(answer),
      );
      try {
        host.postMessage("signal");
        answers.push(replyOf(
          await signalByKey(here, workflow.name, "PR-7", {
            title: "From one",
            verdict: "ship",
          }),
        ));
        await waitFor(() => answers.length === 2, "both serves answer");
      } finally {
        host.terminate();
      }

      assertEquals(
        answers.filter((answer) => answer.started !== undefined).length,
        1,
        JSON.stringify(answers),
      );
      assertEquals(
        answers.filter((answer) =>
          (answer.pending as Record<string, unknown> | undefined)
            ?.heldForRun === true
        ).length,
        1,
        JSON.stringify(answers),
      );
      await waitFor(
        async () =>
          (await runsOf(repo, workflow)).some((run) =>
            run.status === "succeeded"
          ),
        "the one run takes the other signal, held for it, at its wait and succeeds",
      );
      assertEquals((await runsOf(repo, workflow)).length, 1);
      await settled(here);
      if (other) await settled(other);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a workflow renamed between authorization and launch is not started under either name, and its item is released",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = serveCtx(repo, [SERVICE_RUN]);
      const claim = await claimSignalStart(waitStore(repo), {
        workflowId: workflow.id,
        workflowName: workflow.name,
        key: KEY,
        scope: "PR-9",
        runId: crypto.randomUUID(),
        receiptId: crypto.randomUUID(),
        receivedAt: new Date().toISOString(),
        submittedBy: "user:caller",
      }, new Date());
      assert(claim.kind === "acquired", claim.kind);
      // renamed on disk after the signal was authorized under the old name
      await repo.repoContext.workflowRepo.save(
        Workflow.fromData({
          ...workflow.toData(),
          name: `renamed-${crypto.randomUUID().slice(0, 8)}`,
        }),
      );

      const result = await createSignalRunStarter(ctx, {
        principal: null,
        sourceIp: "127.0.0.1",
      })({
        workflow,
        start: claim.start,
        inputs: { pr: "PR-9", title: "Old name" },
      });

      assertEquals(result.kind, "started");
      await waitFor(
        async () =>
          (await currentSignalStart(waitStore(repo), {
            workflowId: workflow.id,
            key: KEY,
            scope: "PR-9",
          })).kind === "free",
        "the launch that found no workflow under the authorized name releases the item",
      );
      assertEquals((await runsOf(repo, workflow)).length, 0);
      await settled(ctx);
    });
  },
});

const TOKEN = "caller-token.secret";

function httpDeps(ctx: ConnectionContext): SignalHttpDeps {
  return {
    ctx,
    authenticate: (token) =>
      Promise.resolve(
        token === TOKEN
          ? {
            ok: true as const,
            principalId: "user:caller",
            collectives: [],
            groups: [],
            tokenName: "caller-token",
            tokenCreatedAt: "2026-01-01T00:00:00.000Z",
          }
          : {
            ok: false as const,
            error: "Unknown token",
            reason: "secret-mismatch" as const,
          },
      ),
  };
}

Deno.test({
  name:
    "serve signal trigger: over HTTP a started run is answered 202 started, and the server's own fields stay out",
  ...opts,
  fn: async () => {
    resetRateLimitState();
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = serveCtx(repo, [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ]);
      const matched = matchSignalRoute("/api/v1/signal");
      assert(matched, "the path is the by-key signal route");
      const response = await handleSignalHttpRequest(
        new Request("http://serve.test/api/v1/signal", {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            workflow: workflow.name,
            key: KEY,
            scope: "PR-3",
            payload: { title: "z" },
          }),
        }),
        matched,
        "198.51.100.7",
        httpDeps(ctx),
      );
      const body = await response.json() as Record<string, unknown>;
      assertEquals(response.status, 202, JSON.stringify(body));
      assertEquals(body.status, "started");
      assertEquals(Object.keys(body).sort(), ["data", "status"]);
      const data = body.data as Record<string, unknown>;
      await suspendedRun(repo, workflow, data.runId as string);
      await settled(ctx);
    });
  },
});
