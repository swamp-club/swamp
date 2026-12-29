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
import { z } from "zod";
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
  endSignalStart,
  SIGNAL_START_RETENTION_MS,
} from "../src/domain/workflows/signal_start_claim.ts";
import { SIGNAL_TRIGGER_PRINCIPAL } from "../src/domain/access/service_principal.ts";
import type { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import {
  createSignalRunStarter,
  sweepSignalStarts,
} from "../src/serve/signal_start.ts";
import { continueInterruptedRuns } from "../src/serve/interrupted_run_continuation.ts";
import {
  claimsFor,
  InMemoryContinuationClaimStore,
} from "../src/domain/workflows/continuation_claim_test_helpers.ts";
import { runShutdownDrain } from "../src/serve/shutdown_drain.ts";
import { interruptShutdownRuns } from "../src/serve/shutdown_interrupt.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { RunInterruption } from "../src/domain/workflows/run_interruption.ts";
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
import { serveCtx, settled, workflowGrant } from "./serve_signal_harness.ts";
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

function signalByKey(
  ctx: ConnectionContext,
  workflow: string,
  scope: string,
  payload: unknown,
  options: {
    acceptsStarted?: boolean;
    idempotencyKey?: string;
    key?: string;
    /** false when the run it starts only ends later in the test */
    awaitRuns?: boolean;
  } = {},
): Promise<Frame[]> {
  return sendRequest(
    ctx,
    {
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
    },
    undefined,
    { awaitRuns: options.awaitRuns },
  );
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

/**
 * the same serve, whose runs claim their wait's key, the first step of opening
 * the wait, only once `opened` resolves
 */
function holdingWaits<T extends ConnectionContext>(
  ctx: T,
  opened: Promise<void>,
): T {
  const waits = ctx.repoContext.signalWaits;
  assert(waits?.supported, "the test repo holds wait records");
  const store = new Proxy(waits.store, {
    get(of, name) {
      const member = Reflect.get(of, name, of);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        if (name === "createKeyRecord") await opened;
        return await member.apply(of, args);
      };
    },
  });
  return {
    ...ctx,
    repoContext: { ...ctx.repoContext, signalWaits: { ...waits, store } },
  };
}

async function runsOf(
  repo: ServeRepo,
  workflow: Workflow,
): Promise<WorkflowRun[]> {
  return await repo.repoContext.workflowRunRepo.findAllByWorkflowId(
    createWorkflowId(workflow.id),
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
      await settled(ctx);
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
      const bothAnswered = Promise.withResolvers<void>();
      const racing = () =>
        holdingWaits(serveCtx(repo, grants), bothAnswered.promise);
      const here = racing();
      const answers: Record<string, unknown>[] = [];
      let other: ReturnType<typeof serveCtx> | undefined;
      const host = startProcessHost<"signal", Record<string, unknown>>(
        "second-serve",
        (post) => {
          const ctx = racing();
          other = ctx;
          return () => {
            signalByKey(ctx, workflow.name, "PR-7", {
              title: "From two",
              verdict: "ship",
            }, { awaitRuns: false })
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
          }, { awaitRuns: false }),
        ));
        await waitFor(() => answers.length === 2, "both serves answer");
      } finally {
        host.terminate();
        bothAnswered.resolve();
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
    "serve signal trigger: signals sent to two serves while both remove the items' old records start one run per item",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const grants = [
        workflowGrant(["signal", "read"], workflow.name),
        SERVICE_RUN,
      ];
      const items = Array.from({ length: 6 }, (_, each) => `PR-old-${each}`);
      const store = waitStore(repo);
      const long = new Date(Date.now() - SIGNAL_START_RETENTION_MS * 2);
      for (const scope of items) {
        const claim = await claimSignalStart(store, {
          workflowId: workflow.id,
          workflowName: workflow.name,
          key: KEY,
          scope,
          runId: crypto.randomUUID(),
          receiptId: crypto.randomUUID(),
          receivedAt: long.toISOString(),
          submittedBy: "user:caller",
        }, long);
        assert(claim.kind === "acquired", claim.kind);
        await endSignalStart(store, claim.start, long);
      }

      const race = async (ctx: ConnectionContext, title: string) => {
        const [, ...frames] = await Promise.all([
          sweepSignalStarts(ctx),
          ...items.map((scope) =>
            signalByKey(ctx, workflow.name, scope, { title, verdict: "ship" }, {
              awaitRuns: false,
            })
          ),
        ]);
        return frames.map(replyOf);
      };
      const bothAnswered = Promise.withResolvers<void>();
      const racing = () =>
        holdingWaits(serveCtx(repo, grants), bothAnswered.promise);
      const here = racing();
      const answers: Record<string, unknown>[] = [];
      let other: ReturnType<typeof serveCtx> | undefined;
      const host = startProcessHost<"race", Record<string, unknown>[]>(
        "second-serve",
        (post) => {
          const ctx = racing();
          other = ctx;
          return () => {
            race(ctx, "From two").then(post)
              .catch((error) => post([{ error: String(error) }]));
          };
        },
        (answer) => void answers.push(...answer),
      );
      try {
        host.postMessage("race");
        answers.push(...await race(here, "From one"));
        await waitFor(
          () => answers.length >= items.length * 2,
          "both serves answer every signal",
        );
      } finally {
        host.terminate();
        bothAnswered.resolve();
      }

      const told = JSON.stringify(answers);
      assertEquals(
        answers.filter((answer) => answer.started !== undefined).length,
        items.length,
        told,
      );
      assertEquals(
        answers.filter((answer) =>
          (answer.pending as Record<string, unknown> | undefined)
            ?.heldForRun === true
        ).length,
        items.length,
        told,
      );
      await waitFor(
        async () =>
          (await runsOf(repo, workflow)).filter((run) =>
            run.status === "succeeded"
          ).length === items.length,
        "each item's one run takes the signal held for it and succeeds",
      );
      assertEquals((await runsOf(repo, workflow)).length, items.length);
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

interface SlowStep {
  /** runs of the step's method so far */
  calls: number;
  /** the runs still going, and later ones, finish */
  finish(): void;
}

/** a signal-triggered workflow whose one step runs until aborted or finished */
async function withSlowTriggeredWorkflow(
  repo: ServeRepo,
  fn: (workflow: Workflow, step: SlowStep) => Promise<void>,
  options: { guard?: string } = {},
): Promise<void> {
  const type = ModelType.create(`test/slow-${crypto.randomUUID()}`);
  const finished = Promise.withResolvers<void>();
  const step: SlowStep = { calls: 0, finish: () => finished.resolve() };
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      wait: {
        description: "runs until aborted or finished",
        arguments: z.object({}),
        execute: (_args, context) => {
          step.calls++;
          const aborted = new Promise<never>((_resolve, reject) => {
            context.signal.addEventListener("abort", () => {
              reject(
                new DOMException("The operation was aborted.", "AbortError"),
              );
            }, { once: true });
          });
          return Promise.race([
            aborted,
            finished.promise.then(() => ({ dataHandles: [] })),
          ]);
        },
      },
    },
  });
  try {
    await repo.repoContext.definitionRepo.save(
      type,
      Definition.create({ name: "slow", type: type.normalized }),
    );
    const workflow = Workflow.create({
      name: `on-pr-${crypto.randomUUID().slice(0, 8)}`,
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
          name: "slow",
          guard: options.guard,
          task: StepTask.model("slow", "wait"),
        })],
      })],
    });
    await repo.repoContext.workflowRepo.save(workflow);
    await fn(workflow, step);
  } finally {
    step.finish();
    modelRegistry.invalidateType(type);
  }
}

async function holderOf(
  repo: ServeRepo,
  workflow: Workflow,
  scope: string,
): Promise<string | undefined> {
  const current = await currentSignalStart(waitStore(repo), {
    workflowId: workflow.id,
    key: KEY,
    scope,
  });
  return current.kind === "held" ? current.start.runId : undefined;
}

/** as serve's shutdown: drain nothing, abort, then save what was cut off */
async function stopServe(
  repo: ServeRepo,
  ctx: { activeRunRegistry: ActiveRunRegistry },
  beforeInterrupt: () => Promise<void> = () => Promise.resolve(),
): Promise<readonly string[]> {
  const aborted = await runShutdownDrain({
    webhookService: null,
    scheduledExecution: null,
    activeRunRegistry: ctx.activeRunRegistry,
    drainTimeoutMs: 0,
    abortGraceMs: 30_000,
  });
  await beforeInterrupt();
  const result = await interruptShutdownRuns(aborted, {
    repoContext: repo.repoContext,
  });
  return result.interrupted;
}

Deno.test({
  name:
    "serve signal trigger: a run two clean stops cut off keeps its item through each, and the signal held for it starts one run once it ends",
  ...opts,
  fn: async () => {
    await withServeRepo((repo) =>
      withSlowTriggeredWorkflow(repo, async (workflow, step) => {
        const grants = [
          workflowGrant(["signal", "read", "run"], workflow.name),
          grant({ actions: ["run", "read", "write"] }),
          SERVICE_RUN,
        ];
        const runRepo = repo.repoContext.workflowRunRepo;
        const first = serveCtx(repo, grants);
        const runId = (replyOf(
          await signalByKey(first, workflow.name, "PR-1", { title: "One" }, {
            awaitRuns: false,
          }),
        ).started as Record<string, unknown>).runId as string;
        await waitFor(() => step.calls === 1, "the run's step to start");
        const held = replyOf(
          await signalByKey(first, workflow.name, "PR-1", { title: "Two" }, {
            awaitRuns: false,
          }),
        );
        assertEquals(
          (held.pending as Record<string, unknown>).heldForRun,
          true,
        );

        // the launch reads the record once it returns: let it read it cancelled
        const findById = runRepo.findById.bind(runRepo);
        let launchRead = false;
        runRepo.findById = async (workflowId, id) => {
          const run = await findById(workflowId, id);
          if (id === runId && run?.status === "cancelled") launchRead = true;
          return run;
        };
        try {
          const interrupted = await stopServe(repo, first, async () => {
            assertEquals(await holderOf(repo, workflow, "PR-1"), runId);
            await waitFor(() => launchRead, "the launch to read the record");
          });
          assertEquals(interrupted, [runId]);
        } finally {
          runRepo.findById = findById;
        }

        const replies: Promise<Frame[]>[] = [];
        const resume = async (ctx: ReturnType<typeof serveCtx>) => {
          const [run] = await runsOf(repo, workflow);
          assertEquals(run.status, "interrupted");
          run.resetUnknownStepsForRecovery();
          await runRepo.save(createWorkflowId(workflow.id), run);
          const calls = step.calls;
          // answered only once the resumed run stops
          replies.push(sendRequest(
            ctx,
            {
              type: "workflow.resume",
              id: `resume-${crypto.randomUUID()}`,
              payload: { workflowIdOrName: workflow.name, runId },
            },
            undefined,
            { awaitRuns: false },
          ));
          await waitFor(() => step.calls > calls, "the resumed step to start");
        };
        const second = serveCtx(repo, grants);
        await resume(second);
        assertEquals((await sweepSignalStarts(second)).acted, 0);
        assertEquals(await holderOf(repo, workflow, "PR-1"), runId);
        assertEquals(await stopServe(repo, second), [runId]);
        assertEquals(await holderOf(repo, workflow, "PR-1"), runId);

        const third = serveCtx(repo, grants);
        await resume(third);
        assertEquals((await sweepSignalStarts(third)).acted, 0);
        assertEquals((await runsOf(repo, workflow)).length, 1);

        step.finish();
        await waitFor(async () => {
          const runs = await runsOf(repo, workflow);
          return runs.length === 2 &&
            runs.every((run) => run.status === "succeeded");
        }, "the held signal's run to start and succeed");
        await settled(third);
        await sweepSignalStarts(third);
        assertEquals((await runsOf(repo, workflow)).length, 2);
        await Promise.all(replies);
      })
    );
  },
});

Deno.test({
  name:
    "serve signal trigger: a run a user cancels frees its item at once, so the signal held for it starts the next run",
  ...opts,
  fn: async () => {
    await withServeRepo((repo) =>
      withSlowTriggeredWorkflow(repo, async (workflow, step) => {
        const ctx = serveCtx(repo, [
          workflowGrant(["signal", "read", "run"], workflow.name),
          SERVICE_RUN,
        ]);
        const runId = (replyOf(
          await signalByKey(ctx, workflow.name, "PR-1", { title: "One" }, {
            awaitRuns: false,
          }),
        ).started as Record<string, unknown>).runId as string;
        await waitFor(() => step.calls === 1, "the run's step to start");
        await signalByKey(ctx, workflow.name, "PR-1", { title: "Two" }, {
          awaitRuns: false,
        });

        assertEquals(
          ctx.activeRunRegistry.cancel(runId, "cancelled by user:alice"),
          true,
        );

        await waitFor(() => step.calls === 2, "the held signal's run to start");
        assert(await holderOf(repo, workflow, "PR-1") !== runId);
        step.finish();
        await settled(ctx);
      })
    );
  },
});

/** its run waits at each gate in turn, busy to the trigger key all the while */
async function busyWorkflow(
  repo: ServeRepo,
  gates: Record<string, StepTask>,
): Promise<Workflow> {
  const names = Object.keys(gates);
  const workflow = Workflow.create({
    name: `on-pr-${crypto.randomUUID().slice(0, 8)}`,
    autoResume: true,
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
      steps: names.map((name, i) =>
        Step.create({
          name,
          task: gates[name],
          dependsOn: i === 0 ? [] : [{
            step: names[i - 1],
            condition: TriggerCondition.succeeded(),
          }],
        })
      ),
    })],
  });
  await repo.repoContext.workflowRepo.save(workflow);
  return workflow;
}

const waitOn = (key: string) =>
  StepTask.waitForSignal(3600, WAIT_SCHEMA, key, undefined, "pr");

/** a run suspended at its first gate, with a second signal held for it */
async function suspendedWithHeldSignal(
  repo: ServeRepo,
  gates: Record<string, StepTask>,
) {
  const workflow = await busyWorkflow(repo, gates);
  const ctx = serveCtx(repo, [
    workflowGrant(["signal", "read", "run", "approve"], workflow.name),
    SERVICE_RUN,
  ]);
  const runId = (replyOf(
    await signalByKey(ctx, workflow.name, "PR-1", { title: "One" }),
  ).started as Record<string, unknown>).runId as string;
  await suspendedRun(repo, workflow, runId);
  await settled(ctx);
  const held = replyOf(
    await signalByKey(ctx, workflow.name, "PR-1", { title: "Two" }),
  );
  assertEquals((held.pending as Record<string, unknown>).heldForRun, true);
  assertEquals((await runsOf(repo, workflow)).length, 1);
  return { workflow, ctx, runId };
}

interface RunEnd {
  how: string;
  gate: StepTask;
  status: string;
  end(ctx: ConnectionContext, name: string, runId: string): Promise<Frame[]>;
}

const decide = (type: "workflow.approve" | "workflow.reject") =>
(
  ctx: ConnectionContext,
  name: string,
  runId: string,
) =>
  sendRequest(ctx, {
    type,
    id: `decide-${crypto.randomUUID()}`,
    payload: { workflowIdOrName: name, stepName: "gate", runId },
  });

const RUN_ENDS: RunEnd[] = [
  {
    how: "is resumed by a signal",
    gate: waitOn("reviewed"),
    status: "succeeded",
    end: (ctx, name) =>
      signalByKey(ctx, name, "PR-1", { verdict: "ok" }, { key: "reviewed" }),
  },
  {
    how: "is resumed by an approval",
    gate: StepTask.manualApproval("Go?"),
    status: "succeeded",
    end: decide("workflow.approve"),
  },
  {
    how: "is rejected while suspended",
    gate: StepTask.manualApproval("Go?"),
    status: "failed",
    end: decide("workflow.reject"),
  },
  {
    how: "is cancelled while suspended",
    gate: waitOn("reviewed"),
    status: "cancelled",
    end: (ctx, _name, runId) =>
      sendRequest(ctx, {
        type: "workflow.cancel",
        id: `cancel-${crypto.randomUUID()}`,
        payload: { runId },
      }),
  },
];

for (const { how, gate, status, end } of RUN_ENDS) {
  Deno.test({
    name:
      `serve signal trigger: a signal held for a run starts one run, with no sweep, once that run ${how}`,
    ...opts,
    fn: async () => {
      await withServeRepo(async (repo) => {
        const { workflow, ctx, runId } = await suspendedWithHeldSignal(repo, {
          gate,
        });
        const frames = await end(ctx, workflow.name, runId);
        assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
        let next: WorkflowRun | undefined;
        await waitFor(async () => {
          next = (await runsOf(repo, workflow)).find((run) =>
            run.id !== runId && run.status === "suspended"
          );
          return next !== undefined;
        }, "the held signal's run to start and reach its gate");
        await settled(ctx);
        assertEquals(next!.inputs, { pr: "PR-1", title: "Two" });
        assertEquals(next!.triggerSource, "signal");
        assertEquals(next!.initiatedBy, "user:caller");
        assertEquals(await holderOf(repo, workflow, "PR-1"), next!.id);
        const runs = await runsOf(repo, workflow);
        assertEquals(runs.length, 2);
        assertEquals(runs.find((run) => run.id === runId)?.status, status);
      });
    },
  });
}

Deno.test({
  name:
    "serve signal trigger: a resumed run that suspends again keeps its item and the signal held for it",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const { workflow, ctx, runId } = await suspendedWithHeldSignal(repo, {
        gate: waitOn("reviewed"),
        merge: waitOn("merged"),
      });
      replyOf(
        await signalByKey(ctx, workflow.name, "PR-1", { verdict: "ok" }, {
          key: "reviewed",
        }),
      );
      await waitFor(async () => {
        const [run] = await runsOf(repo, workflow);
        return run.status === "suspended" &&
          run.jobs[0].steps.some((step) =>
            step.stepName === "merge" && step.signalWait !== undefined
          );
      }, "the resumed run to suspend at its next gate");
      await settled(ctx);
      assertEquals((await runsOf(repo, workflow)).length, 1);
      assertEquals(await holderOf(repo, workflow, "PR-1"), runId);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a signal held for a run a stop cut off starts one run, with no sweep, once the next serve has continued that run to its end",
  ...opts,
  fn: async () => {
    await withServeRepo((repo) =>
      withSlowTriggeredWorkflow(repo, async (workflow, step) => {
        repo.repoContext.continuationClaims = claimsFor(
          new InMemoryContinuationClaimStore(),
          "serve-next",
        );
        const grants = [
          workflowGrant(["signal", "read", "run"], workflow.name),
          grant({ actions: ["run", "read", "write"] }),
          SERVICE_RUN,
        ];
        const first = serveCtx(repo, grants);
        const runId = (replyOf(
          await signalByKey(first, workflow.name, "PR-1", { title: "One" }, {
            awaitRuns: false,
          }),
        ).started as Record<string, unknown>).runId as string;
        await waitFor(() => step.calls === 1, "the run's step to start");
        await signalByKey(first, workflow.name, "PR-1", { title: "Two" }, {
          awaitRuns: false,
        });
        assertEquals(await stopServe(repo, first), [runId]);

        const next = serveCtx(repo, grants);
        step.finish();
        assertEquals(
          (await continueInterruptedRuns(next, "boot")).continued,
          [runId],
        );
        await waitFor(async () => {
          const runs = await runsOf(repo, workflow);
          return runs.length === 2 &&
            runs.every((run) => run.status === "succeeded");
        }, "the continued run, then the held signal's run, to succeed");
        await settled(next);
        assertEquals((await runsOf(repo, workflow)).length, 2);
      }, { guard: "${{ false }}" })
    );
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

const GONE = { instanceId: "gone-serve", pid: 1, host: "h" };
const ownerAlive = (owner: { instanceId: string }) =>
  Promise.resolve(owner.instanceId !== GONE.instanceId);

/** what a serve killed between claiming an item and recording its run leaves */
async function leftByGoneServe(
  repo: ServeRepo,
  workflow: Workflow,
  owner = GONE,
): Promise<string> {
  const claim = await claimSignalStart(waitStore(repo), {
    workflowId: workflow.id,
    workflowName: workflow.name,
    key: KEY,
    scope: "PR-7",
    runId: crypto.randomUUID(),
    receiptId: crypto.randomUUID(),
    receivedAt: new Date().toISOString(),
    submittedBy: "user:caller",
    idempotencyKey: "delivery-1",
    owner,
  }, new Date());
  assert(claim.kind === "acquired", claim.kind);
  await waitStore(repo).saveSignalStartPayload({
    start: claim.start,
    payload: { title: "Lost" },
  });
  return claim.start.runId;
}

function servingAs(
  repo: ServeRepo,
  workflow: Workflow,
  instanceId: string,
  audit?: AuditEvent[],
): ReturnType<typeof serveCtx> {
  return Object.assign(
    serveCtx(repo, [
      workflowGrant(["signal", "read"], workflow.name),
      SERVICE_RUN,
    ], audit),
    { signalStartOwner: { instanceId, pid: Deno.pid } },
  );
}

Deno.test({
  name:
    "serve signal trigger: two serves sweeping at once start a run a gone serve lost once, under its run id, with its inputs and sender",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const runId = await leftByGoneServe(repo, workflow);
      const serves = ["one", "two"].map((id) => servingAs(repo, workflow, id));
      await Promise.all(
        serves.map((ctx) => sweepSignalStarts(ctx, new Date(), { ownerAlive })),
      );

      const run = await suspendedRun(repo, workflow, runId);
      assertEquals(run.inputs, { pr: "PR-7", title: "Lost" });
      assertEquals(run.initiatedBy, "user:caller");
      for (const ctx of serves) await settled(ctx);
      assertEquals((await runsOf(repo, workflow)).length, 1);
      await waitFor(
        async () =>
          (await waitStore(repo).listSignalStartPayloads()).length === 0,
        "the payload is removed once the run is recorded",
      );

      const again = replyOf(
        await signalByKey(serves[0], workflow.name, "PR-7", { title: "Lost" }, {
          idempotencyKey: "delivery-1",
        }),
      );
      assertEquals(
        (again.started as Record<string, unknown>)?.runId,
        runId,
        JSON.stringify(again),
      );
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: an item a live serve claimed is still held, with no run record, for another serve's sweep",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      await leftByGoneServe(repo, workflow, {
        ...GONE,
        instanceId: "live-serve",
      });
      const ctx = servingAs(repo, workflow, "one");
      await sweepSignalStarts(ctx, new Date(), { ownerAlive });
      assertEquals((await runsOf(repo, workflow)).length, 0);
      const reply = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", {
          title: "Next",
          verdict: "ship",
        }),
      );
      assertEquals(
        (reply.pending as Record<string, unknown>)?.heldForRun,
        true,
        JSON.stringify(reply),
      );
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a launch a stop or a cancel aborts still records its run, so no later sweep starts it again",
  ...opts,
  fn: async () => {
    for (
      const reason of [
        new RunInterruption("server_shutdown"),
        new Error("cancelled by a user"),
      ]
    ) {
      await withServeRepo(async (repo) => {
        const workflow = await triggeredWorkflow(repo);
        const ctx = servingAs(repo, workflow, "one");
        const register = ctx.activeRunRegistry.register.bind(
          ctx.activeRunRegistry,
        );
        ctx.activeRunRegistry.register = (run) => {
          register(run);
          run.controller.abort(reason);
        };
        const started = replyOf(
          await signalByKey(ctx, workflow.name, "PR-7", { title: "Cut off" }),
        ).started as Record<string, unknown>;
        await settled(ctx);
        const recorded = async () =>
          (await runsOf(repo, workflow)).map((run) => run.id);
        assertEquals(await recorded(), [started.runId]);
        assertEquals(await waitStore(repo).listSignalStartPayloads(), []);

        const next = servingAs(repo, workflow, "two");
        await sweepSignalStarts(next, new Date(), { ownerAlive });
        assertEquals(next.activeRunRegistry.list().length, 0);
        assertEquals(await recorded(), [started.runId]);
      });
    }
  },
});

function failingSaves(
  repo: ServeRepo,
  failing: () => boolean = () => true,
): { broken: boolean; failed: number } {
  const runRepo = repo.repoContext.workflowRunRepo;
  const save = runRepo.save.bind(runRepo);
  const saves = { broken: true, failed: 0 };
  runRepo.save = (workflowId, run, options) => {
    if (!saves.broken || !failing()) return save(workflowId, run, options);
    saves.failed++;
    return Promise.reject(new Error("no space left on device"));
  };
  return saves;
}

async function released(
  repo: ServeRepo,
  workflow: Workflow,
  scope: string,
): Promise<void> {
  await waitFor(
    async () => await holderOf(repo, workflow, scope) === undefined,
    `the item of ${scope} is released`,
  );
}

function detailsOf(audit: AuditEvent[], action: string): string[] {
  return audit.filter((event) => event.action === action)
    .map((event) => event.detail ?? "");
}

Deno.test({
  name:
    "serve signal trigger: a launch that fails before its run is recorded is no start, so a retry under its key starts the one run",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = servingAs(repo, workflow, "one");
      const saves = failingSaves(repo);
      const send = async () =>
        replyOf(
          await signalByKey(ctx, workflow.name, "PR-7", { title: "Once" }, {
            idempotencyKey: "delivery-1",
          }),
        ).started as Record<string, unknown>;
      const lost = await send();
      await released(repo, workflow, "PR-7");
      assertEquals((await runsOf(repo, workflow)).length, 0);

      saves.broken = false;
      const again = await send();
      assertEquals(again.duplicate, undefined);
      assert(again.runId !== lost.runId);
      const run = await suspendedRun(repo, workflow, again.runId as string);
      assertEquals(run.inputs, { pr: "PR-7", title: "Once" });
      await settled(ctx);

      assertEquals(await waitStore(repo).listSignalStartPayloads(), []);
      await sweepSignalStarts(ctx, new Date(), { ownerAlive });
      await settled(ctx);
      assertEquals((await runsOf(repo, workflow)).length, 1);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a launch that fails before its run is recorded is started again by the sweep, under its run id",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const audit: AuditEvent[] = [];
      const ctx = servingAs(repo, workflow, "one", audit);
      const saves = failingSaves(repo);
      const started = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "Hidden" }),
      ).started as Record<string, unknown>;
      // the item is released before the release is audited
      let releases: string[] = [];
      await waitFor(() => {
        releases = detailsOf(audit, "workflow.signal.start_released");
        return releases.length > 0;
      }, "the release to be audited");
      assertStringIncludes(releases[0], "reason=launch_failed");

      saves.broken = false;
      await sweepSignalStarts(ctx, new Date(), { ownerAlive });
      const run = await suspendedRun(repo, workflow, started.runId as string);
      assertEquals(run.inputs, { pr: "PR-7", title: "Hidden" });
      assertEquals(run.initiatedBy, "user:caller");
      await settled(ctx);
      assertEquals(
        detailsOf(audit, "workflow.signal.start_restarted").length,
        1,
      );
      assertEquals(JSON.stringify(audit).includes("Hidden"), false);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a held signal whose run fails before it is recorded is started again by the sweep, once",
  ...opts,
  fn: async () => {
    await withServeRepo((repo) =>
      withSlowTriggeredWorkflow(repo, async (workflow, step) => {
        const ctx = servingAs(repo, workflow, "one");
        const first = replyOf(
          await signalByKey(ctx, workflow.name, "PR-1", { title: "One" }, {
            awaitRuns: false,
          }),
        ).started as Record<string, unknown>;
        await waitFor(() => step.calls === 1, "the run's step to start");
        await signalByKey(ctx, workflow.name, "PR-1", { title: "Two" }, {
          awaitRuns: false,
        });

        const runRepo = repo.repoContext.workflowRunRepo;
        const save = runRepo.save.bind(runRepo);
        let failed = 0;
        runRepo.save = (workflowId, run, options) => {
          if (run.id === first.runId) return save(workflowId, run, options);
          failed++;
          return Promise.reject(new Error("no space left on device"));
        };
        step.finish();
        await waitFor(() => failed > 0, "the held signal's run to fail");
        await settled(ctx);
        await released(repo, workflow, "PR-1");
        assertEquals((await runsOf(repo, workflow)).length, 1);

        runRepo.save = save;
        for (let sweeps = 0; sweeps < 2; sweeps++) {
          await sweepSignalStarts(ctx, new Date(), { ownerAlive });
          await settled(ctx);
        }
        const runs = await runsOf(repo, workflow);
        assertEquals(runs.map((run) => run.inputs?.title).sort(), [
          "One",
          "Two",
        ]);
      })
    );
  },
});

Deno.test({
  name:
    "serve signal trigger: a launch that keeps failing is given up on after its restarts, and the drop is audited once",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const audit: AuditEvent[] = [];
      const ctx = servingAs(repo, workflow, "one", audit);
      failingSaves(repo);
      await signalByKey(ctx, workflow.name, "PR-7", { title: "Never" });
      await released(repo, workflow, "PR-7");
      for (let sweeps = 0; sweeps < 6; sweeps++) {
        await sweepSignalStarts(ctx, new Date(), { ownerAlive });
        await settled(ctx);
        await released(repo, workflow, "PR-7");
      }
      assertEquals(
        detailsOf(audit, "workflow.signal.start_restarted").length,
        3,
      );
      const dropped = detailsOf(audit, "workflow.signal.start_dropped");
      assertEquals(dropped.length, 1);
      assertStringIncludes(dropped[0], "reason=restart_limit");
      assertEquals(await waitStore(repo).listSignalStartPayloads(), []);
      assertEquals((await runsOf(repo, workflow)).length, 0);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a run recorded as failed because only its first save failed is a start, and is not started again",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const ctx = servingAs(repo, workflow, "one");
      let first = true;
      failingSaves(repo, () => {
        const failing = first;
        first = false;
        return failing;
      });
      const started = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "x" }),
      ).started as Record<string, unknown>;
      await released(repo, workflow, "PR-7");
      await sweepSignalStarts(ctx, new Date(), { ownerAlive });
      await settled(ctx);
      assertEquals(
        (await runsOf(repo, workflow)).map((run) => [run.id, run.status]),
        [[started.runId, "failed"]],
      );
      assertEquals(await waitStore(repo).listSignalStartPayloads(), []);
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a failed launch whose item cannot be released either is released and started again by the next sweep",
  ...opts,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const workflow = await triggeredWorkflow(repo);
      const audit: AuditEvent[] = [];
      const ctx = servingAs(repo, workflow, "one", audit);
      const saves = failingSaves(repo);
      const store = waitStore(repo);
      const create = store.createSignalStartRecord.bind(store);
      let refused = 0;
      store.createSignalStartRecord = (record) => {
        if (record.kind === "start") return create(record);
        refused++;
        return Promise.reject(new Error("no space left on device"));
      };
      const started = replyOf(
        await signalByKey(ctx, workflow.name, "PR-7", { title: "x" }),
      ).started as Record<string, unknown>;
      await waitFor(() => refused === 1, "the release to fail");
      assertEquals(await holderOf(repo, workflow, "PR-7"), started.runId);

      saves.broken = false;
      store.createSignalStartRecord = create;
      await waitFor(async () => {
        await sweepSignalStarts(ctx, new Date(), { ownerAlive });
        return (await runsOf(repo, workflow)).length > 0;
      }, "a sweep to start the run again");
      await suspendedRun(repo, workflow, started.runId as string);
      await settled(ctx);
      const releases = detailsOf(audit, "workflow.signal.start_released");
      assertEquals(releases.length, 1);
      assertStringIncludes(releases[0], "reason=launch_failed");
    });
  },
});

Deno.test({
  name:
    "serve signal trigger: a run that was reported started and whose record is then missing is a start, and is not started again",
  ...opts,
  fn: async () => {
    await withServeRepo((repo) =>
      withSlowTriggeredWorkflow(repo, async (workflow, step) => {
        const audit: AuditEvent[] = [];
        const ctx = servingAs(repo, workflow, "one", audit);
        const send = async () =>
          replyOf(
            await signalByKey(ctx, workflow.name, "PR-1", { title: "x" }, {
              awaitRuns: false,
              idempotencyKey: "delivery-1",
            }),
          ).started as Record<string, unknown>;
        const { runId } = await send();
        await waitFor(() => step.calls === 1, "the run's step to start");
        const runRepo = repo.repoContext.workflowRunRepo;
        const findById = runRepo.findById.bind(runRepo);
        let missed = 0;
        runRepo.findById = (workflowId, id) => {
          if (id !== runId) return findById(workflowId, id);
          missed++;
          return Promise.resolve(null);
        };
        step.finish();
        await settled(ctx);
        await waitFor(() => missed > 0, "the launch to look for the record");
        await released(repo, workflow, "PR-1");
        await sweepSignalStarts(ctx, new Date(), { ownerAlive });

        assertEquals(detailsOf(audit, "workflow.signal.start_released"), []);
        const again = await send();
        assertEquals([again.runId, again.duplicate], [runId, true]);
        assertEquals(step.calls, 1);
      })
    );
  },
});
