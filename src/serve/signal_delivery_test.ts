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
import fc from "fast-check";
import {
  auditTakenSignals,
  continueAfterSignal,
  deliverAnswerAndContinue,
  deliverSignalForCaller,
  SIGNAL_UPGRADE_REQUIRED_MESSAGE,
  SIGNAL_WAIT_NOT_FOUND_MESSAGE,
  type SignalDeliveryResult,
} from "./signal_delivery.ts";
import type { AccessCaller, ConnectionContext } from "./handlers/shared.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { type ActiveRun, ActiveRunRegistry } from "./active_run_registry.ts";
import { continueSettledRun } from "./resume_launcher.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";
import type { MergedServeOptions } from "./serve_config.ts";
import type { Grant } from "../domain/models/access/grant_model.ts";
import { type Action, ActionSchema } from "../domain/access/action.ts";
import { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../domain/access/policy_snapshot.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { SignalWait } from "../domain/workflows/signal_wait.ts";
import {
  encodeWaitRecord,
  registrationOf,
} from "../domain/workflows/signal_wait_records.ts";
import {
  acceptedOutcomeFor,
  InMemorySignalWaitStore,
} from "../domain/workflows/signal_wait_store_test_helpers.ts";
import { claimWaitKey } from "../domain/workflows/wait_key_claim.ts";
import {
  earlyWaitRef,
  takePendingSignal,
} from "../domain/workflows/pending_signal.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";

const SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};

const UNKNOWN_WAIT = "00000000-0000-4000-8000-000000000000";
const CALLER_ID = "caller";

function waitingWorkflow(name: string, id?: string): Workflow {
  return Workflow.create({
    ...(id ? { id } : {}),
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, SCHEMA),
          }),
        ],
      }),
    ],
  });
}

interface Fixture {
  workflow: Workflow;
  run: WorkflowRun;
  waitId: string;
  waits: InMemorySignalWaitStore;
  runs: Map<string, WorkflowRun>;
  workflows: Map<string, Workflow>;
  ctxWith(grants: Grant[]): ConnectionContext;
}

async function fixture(name = "release"): Promise<Fixture> {
  const workflow = waitingWorkflow(name);
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("review")!;
  step.start();
  const wait = SignalWait.open(SCHEMA, 3600, new Date());
  step.waitForSignal(wait);
  run.suspend();

  const waits = new InMemorySignalWaitStore();
  await waits.register(
    registrationOf(
      {
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        runId: run.id,
        jobName: "main",
        stepName: "review",
      },
      wait,
      new Date(),
    ),
  );
  const runs = new Map([[run.id as string, run]]);
  const workflows = new Map([[workflow.name, workflow]]);
  const repoContext = {
    workflowRunRepo: {
      // Runs are stored per workflow, as in the real repository: a run is
      // found only under the workflow it belongs to.
      findById: (workflowId: string, runId: string) => {
        const found = runs.get(runId);
        return Promise.resolve(
          found && found.workflowId === workflowId ? found : null,
        );
      },
      findGlobalByStatus: () => {
        throw new Error("serve must not scan run records for a signal");
      },
      findAllGlobal: () => {
        throw new Error("serve must not scan run records for a signal");
      },
    },
    workflowRepo: {
      findByName: (n: string) => Promise.resolve(workflows.get(n) ?? null),
      findAll: () => Promise.resolve([...workflows.values()]),
      findById: (id: string) =>
        Promise.resolve(
          [...workflows.values()].find((w) => w.id === id) ?? null,
        ),
    },
    signalWaits: { supported: true, store: waits },
  };
  return {
    workflow,
    run,
    waitId: wait.id,
    waits,
    runs,
    workflows,
    ctxWith: (grants) =>
      ({
        authConfig: { mode: "token" },
        policySnapshotLoader: {
          decisionService: new GrantBasedAccessDecisionService(
            new PolicySnapshot(grants, []),
          ),
        },
        repoContext,
      }) as unknown as ConnectionContext,
  };
}

function grantOf(
  actions: Action[],
  pattern = "*",
  effect: Grant["effect"] = "allow",
): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: CALLER_ID },
    effect,
    actions,
    resource: { kind: "workflow", pattern },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

const CALLER: AccessCaller = {
  principal: { kind: "user", id: CALLER_ID },
  collectives: [],
  groups: [],
  sourceIp: "203.0.113.7",
  agent: undefined,
};

function deliver(
  ctx: ConnectionContext,
  waitId: string,
  payload: unknown = { verdict: "ship" },
): Promise<SignalDeliveryResult> {
  return deliverSignalForCaller(ctx, CALLER, {
    requestId: "req-1",
    waitId,
    payload,
  });
}

/** the answer names the address the caller sent, whatever kept it from a wait */
function notFound(address: string): SignalDeliveryResult {
  return {
    status: "not_found",
    message: `${SIGNAL_WAIT_NOT_FOUND_MESSAGE}: ${address}`,
  };
}

function notFoundByKey(workflow: string, key: string): SignalDeliveryResult {
  return notFound(`key "${key}" of workflow "${workflow}"`);
}

Deno.test("deliverSignalForCaller: delivers and records the principal as the sender", async () => {
  const f = await fixture();
  const result = await deliver(f.ctxWith([grantOf(["signal"])]), f.waitId);

  assert(result.status === "delivered");
  assertEquals(result.data.signal.submittedBy, "user:caller");
  assertEquals(result.data.workflowName, undefined);
  const outcome = await f.waits.findOutcome(f.waitId);
  assert(outcome.kind === "found" && outcome.record.kind === "accepted");
  assertEquals(outcome.record.payload, { verdict: "ship" });
});

Deno.test("deliverSignalForCaller: a wait ID in another spelling is authorized and delivered by its normalized form, and refusals name it as typed (swamp-club#4338)", async () => {
  const f = await fixture();
  const typed = `  ${f.waitId.toUpperCase()} `;
  const ctx = f.ctxWith([grantOf(["signal", "read"])]);
  const result = await deliver(ctx, typed);
  assertEquals(result.status, "delivered");
  const outcome = await f.waits.findOutcome(f.waitId);
  assert(outcome.kind === "found" && outcome.record.waitId === f.waitId);

  const again = await deliver(ctx, typed);
  assert(again.status === "already_settled", again.status);
  assertStringIncludes(again.message, `Wait ${typed} is already settled`);
  assertEquals(
    await deliver(f.ctxWith([grantOf(["read"])]), typed),
    notFound(typed),
  );
});

Deno.test("deliverSignalForCaller: a payload refused for a reader names the wait as typed; a caller who may only signal is not told more (swamp-club#4338)", async () => {
  const f = await fixture();
  const typed = f.waitId.toUpperCase();
  const reader = await deliver(
    f.ctxWith([grantOf(["signal", "read"])]),
    typed,
    { verdict: 7 },
  );
  assert(reader.status === "invalid_payload", reader.status);
  assertStringIncludes(
    reader.message,
    `Payload refused for wait ${typed}; the wait stays open:`,
  );
  const signaller = await deliver(
    f.ctxWith([grantOf(["signal"])]),
    typed,
    { verdict: 7 },
  );
  assert(signaller.status === "invalid_payload", signaller.status);
  assertStringIncludes(
    signaller.message,
    "Payload refused; the wait stays open:",
  );
});

Deno.test("deliverSignalForCaller: a wait ID in another spelling reaches the same wait", async () => {
  const f = await fixture();
  const result = await deliver(
    f.ctxWith([grantOf(["signal"])]),
    `  ${f.waitId.toUpperCase()} `,
  );
  assertEquals(result.status, "delivered");
});

Deno.test("deliverSignalForCaller: text that is not a wait ID is not found and reads nothing", async () => {
  const f = await fixture();
  for (const waitId of ["", "review", "../../waits/x", `${f.waitId}/..`]) {
    assertEquals(
      await deliver(f.ctxWith([grantOf(["signal"])]), waitId),
      notFound(waitId),
    );
  }
});

Deno.test("deliverSignalForCaller: a refused caller stores nothing", async () => {
  const f = await fixture();
  assertEquals(
    await deliver(f.ctxWith([grantOf(["read"])]), f.waitId),
    notFound(f.waitId),
  );
  assertEquals((await f.waits.findOutcome(f.waitId)).kind, "absent");
});

Deno.test("deliverSignalForCaller: a registration whose workflow name was changed is refused", async () => {
  const f = await fixture("restricted");
  const allowed = waitingWorkflow("open");
  f.workflows.set(allowed.name, allowed);
  // Someone with write access to the store renames the wait's workflow to
  // one the caller may signal. The run, found under the unchanged workflow
  // ID, still records the name it belongs to.
  const stored = await f.waits.findRegistration(f.waitId);
  assert(stored.kind === "found");
  f.waits.registrations.set(
    f.waitId,
    encodeWaitRecord({ ...stored.record, workflowName: allowed.name }),
  );
  const ctx = f.ctxWith([grantOf(["signal", "read"], "open")]);

  assertEquals(await deliver(ctx, f.waitId), notFound(f.waitId));
  assertEquals((await f.waits.findOutcome(f.waitId)).kind, "absent");
});

Deno.test("deliverSignalForCaller: a registration whose workflow ID was changed is not detected", async () => {
  const f = await fixture("restricted");
  const allowed = waitingWorkflow("open");
  f.workflows.set(allowed.name, allowed);
  // pins the limit of the check above: with the ID changed too, the run is not
  // found, so the caller is authorized against the workflow the registration
  // names; whoever can rewrite it could write the outcome directly anyway
  const stored = await f.waits.findRegistration(f.waitId);
  assert(stored.kind === "found");
  f.waits.registrations.set(
    f.waitId,
    encodeWaitRecord({
      ...stored.record,
      workflowId: allowed.id,
      workflowName: allowed.name,
    }),
  );
  const ctx = f.ctxWith([grantOf(["signal", "read"], "open")]);

  const result = await deliver(ctx, f.waitId);

  assert(result.status === "delivered", JSON.stringify(result));
  assertEquals(result.data.workflowName, "open");
  assertEquals(result.data.runRecordAvailable, false);
});

Deno.test("deliverSignalForCaller: without the run record a signal is still delivered, and says so to a reader", async () => {
  const f = await fixture();
  f.runs.clear();

  const result = await deliver(
    f.ctxWith([grantOf(["signal", "read"])]),
    f.waitId,
  );

  assert(result.status === "delivered");
  assertEquals(result.data.runRecordAvailable, false);
  assertEquals(result.data.awaitingResume, false);
});

Deno.test("deliverSignalForCaller: a wait with only its outcome left is authorized by workflow id", async () => {
  const f = await fixture();
  assertEquals(
    (await deliver(f.ctxWith([grantOf(["signal"])]), f.waitId)).status,
    "delivered",
  );
  await f.waits.removeRegistration(f.waitId);
  f.runs.clear();

  assertEquals(
    await deliver(f.ctxWith([grantOf(["read"])]), f.waitId),
    notFound(f.waitId),
  );
  const blind = await deliver(f.ctxWith([grantOf(["signal"])]), f.waitId);
  assertEquals(blind, {
    status: "already_settled",
    message: "The wait is already settled.",
  });
  const seen = await deliver(
    f.ctxWith([grantOf(["signal", "read"])]),
    f.waitId,
  );
  assert(seen.status === "already_settled" && seen.receipt !== undefined);

  f.workflows.clear();
  assertEquals(
    await deliver(f.ctxWith([grantOf(["signal", "read"])]), f.waitId),
    notFound(f.waitId),
  );
});

Deno.test("deliverSignalForCaller: a renamed workflow's settled wait stays closed to a caller denied the recorded name, after its registration is removed", async () => {
  const f = await fixture("restricted");
  assertEquals(
    (await deliver(f.ctxWith([grantOf(["signal"])]), f.waitId)).status,
    "delivered",
  );
  f.workflows.clear();
  f.workflows.set("open", waitingWorkflow("open", f.workflow.id));
  const denied = f.ctxWith([
    grantOf(["signal", "read"], "open"),
    grantOf(["signal", "read"], "restricted", "deny"),
  ]);
  const both = f.ctxWith([grantOf(["signal", "read"])]);

  assertEquals(await deliver(denied, f.waitId), notFound(f.waitId));

  await f.waits.removeRegistration(f.waitId);

  assertEquals(await deliver(denied, f.waitId), notFound(f.waitId));
  const seen = await deliver(both, f.waitId);
  assert(seen.status === "already_settled" && seen.receipt !== undefined);
});

Deno.test("deliverSignalForCaller: a wait this host cannot place is not found, without scanning runs", async () => {
  const f = await fixture();
  await f.waits.removeRegistration(f.waitId);
  assertEquals(
    await deliver(f.ctxWith([grantOf(["signal", "read"])]), f.waitId),
    notFound(f.waitId),
  );
});

Deno.test("deliverSignalForCaller: an unsupported datastore is said in general terms", async () => {
  const f = await fixture();
  const ctx = f.ctxWith([grantOf(["signal", "read"])]);
  (ctx.repoContext as { signalWaits: unknown }).signalWaits = {
    supported: false,
    reason: "the bucket at s3://internal-name has no control plane",
  };
  const result = await deliver(ctx, f.waitId);
  assertEquals(result.status, "unsupported");
  assert(result.status === "unsupported");
  assertEquals(result.message.includes("internal-name"), false);
});

const ACTIONS: readonly Action[] = ActionSchema.options;

const arbGrant: fc.Arbitrary<Grant> = fc.record({
  actions: fc.subarray([...ACTIONS], { minLength: 1 }),
  pattern: fc.constantFrom("*", "release", "rel*", "@other/*"),
  effect: fc.constantFrom("allow" as const, "deny" as const),
}).map(({ actions, pattern, effect }) => grantOf(actions, pattern, effect));

const arbPayload = fc.oneof(
  fc.constant({ verdict: "ship" }),
  fc.constant({ verdict: "nonsense" }),
  fc.constant(null),
  fc.jsonValue(),
);

Deno.test("deliverSignalForCaller: a caller who may not signal the workflow gets the answer of an unknown wait, whatever they send", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbGrant, { maxLength: 6 }),
      arbPayload,
      async (grants, payload) => {
        const f = await fixture();
        const ctx = f.ctxWith(grants);
        const service = ctx.policySnapshotLoader!.decisionService;
        const principal = {
          principal: { kind: "user" as const, id: CALLER_ID },
          collectives: [],
          groups: [],
          client: undefined,
          delegation: undefined,
          agent: undefined,
        };
        const resource = {
          kind: "workflow" as const,
          name: f.workflow.name,
          fields: { name: f.workflow.name, tags: {} },
        };
        const decision = service.decide(principal, "signal", resource);
        const admin = service.decide(principal, "admin", {
          kind: "access",
          name: "*",
          fields: {},
        });
        const maySignal = decision
          ? decision.effect === "allow"
          : admin?.effect === "allow";

        const real = await deliver(ctx, f.waitId, payload);
        const unknown = await deliver(ctx, UNKNOWN_WAIT, payload);

        if (!maySignal) {
          assertEquals(real, notFound(f.waitId));
          assertEquals(unknown, notFound(UNKNOWN_WAIT));
          assertEquals((await f.waits.findOutcome(f.waitId)).kind, "absent");
        } else {
          assert(real.status !== "not_found", JSON.stringify(real));
        }
      },
    ),
    { numRuns: 60 },
  );
});

const SUBJECT = { principal: { kind: "user" as const, id: CALLER_ID } };

function launching(
  ctx: ConnectionContext,
): { ctx: ConnectionContext; registry: ActiveRunRegistry } {
  const registry = new ActiveRunRegistry();
  return {
    registry,
    ctx: {
      ...ctx,
      repoDir: "/nonexistent-swamp-repo",
      activeRunRegistry: registry,
      serveOptions: { autoResume: true } as MergedServeOptions,
    } as ConnectionContext,
  };
}

Deno.test("deliverSignalForCaller: names the run for the server, whatever the caller may read", async () => {
  const f = await fixture();
  const result = await deliver(f.ctxWith([grantOf(["signal"])]), f.waitId);

  assert(result.status === "delivered");
  assertEquals(result.data.runId, undefined);
  assertEquals(result.run, {
    workflowId: f.workflow.id,
    runId: f.run.id,
    recordAvailable: true,
  });
});

Deno.test("continueAfterSignal: launches the run once its last wait is settled, charged to the signaller", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const result = await deliver(ctx, f.waitId);

  await continueAfterSignal(ctx, result, SUBJECT);

  const active = registry.get(f.run.id);
  assertEquals(active?.principalId, "user:caller");
  await active?.completion;
});

Deno.test("continueAfterSignal: does nothing for a signal that was not delivered", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([]));
  const result = await deliver(ctx, f.waitId);
  assertEquals(result, notFound(f.waitId));

  await continueAfterSignal(ctx, result, SUBJECT);
  assertEquals(registry.get(f.run.id), undefined);
});

Deno.test("continueAfterSignal: fetches a run record this instance does not have, and never one it has", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const hydrated: string[] = [];
  const repoContext = ctx.repoContext as unknown as {
    hydrateFile: (
      path: string,
      options?: { signal?: AbortSignal },
    ) => Promise<boolean>;
    workflowRunRepo: { getPath: (w: string, r: string) => string };
  };
  repoContext.workflowRunRepo.getPath = (workflowId, runId) =>
    `${workflowId}/${runId}`;
  repoContext.hydrateFile = (path, options) => {
    // Made under the sync gate, so the download is always bounded.
    assert(options?.signal instanceof AbortSignal);
    hydrated.push(path);
    f.runs.set(f.run.id, f.run);
    return Promise.resolve(true);
  };

  const other = await fixture("other");
  f.runs.set(other.run.id, other.run);
  f.workflows.set(other.workflow.name, other.workflow);
  await f.waits.register(
    (await other.waits.listRegistrations())[0],
  );
  await continueAfterSignal(ctx, await deliver(ctx, other.waitId), SUBJECT);
  assertEquals(hydrated, []);
  await registry.get(other.run.id)?.completion;

  f.runs.delete(f.run.id);
  const result = await deliver(ctx, f.waitId);
  assert(result.status === "delivered");
  assertEquals(result.run.recordAvailable, false);
  await continueAfterSignal(ctx, result, SUBJECT);
  assertEquals(hydrated, [`${f.workflow.id}/${f.run.id}`]);
  const active = registry.get(f.run.id);
  assert(active !== undefined);
  await active.completion;
});

async function nestedFixture(): Promise<{
  f: Fixture;
  parentRun: WorkflowRun;
  childRun: WorkflowRun;
  waitId: string;
  hydrated: string[];
}> {
  const f = await fixture();
  const child = Workflow.create({
    name: "child",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "work",
        task: StepTask.modelMethod("model", "method"),
      })],
    })],
  });
  const parent = Workflow.create({
    name: "parent",
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({ name: "call-child", task: StepTask.workflow("child") }),
        Step.create({
          name: "review",
          task: StepTask.waitForSignal(3600, SCHEMA),
        }),
      ],
    })],
  });
  const parentRun = WorkflowRun.create(parent);
  parentRun.start();
  const job = parentRun.getJob("main")!;
  job.start();
  const childRun = WorkflowRun.create(child);
  childRun.recordParentRun({
    workflowId: parent.id,
    workflowName: parent.name,
    runId: parentRun.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: [parent.name],
  });
  childRun.start();
  const work = childRun.getJob("main")!.getStep("work")!;
  work.start();
  work.succeed();
  childRun.getJob("main")!.succeed();
  childRun.complete();
  const callChild = job.getStep("call-child")!;
  callChild.start();
  callChild.waitForNestedRun({
    workflowId: child.id,
    workflowName: child.name,
    runId: childRun.id,
  });
  const review = job.getStep("review")!;
  review.start();
  const wait = SignalWait.open(SCHEMA, 3600, new Date());
  review.waitForSignal(wait);
  parentRun.suspend();
  await f.waits.register(
    registrationOf(
      {
        workflowId: parentRun.workflowId,
        workflowName: parentRun.workflowName,
        runId: parentRun.id,
        jobName: "main",
        stepName: "review",
      },
      wait,
      new Date(),
    ),
  );
  f.runs.set(parentRun.id, parentRun);
  f.workflows.set(parent.name, parent);
  f.workflows.set(child.name, child);

  const hydrated: string[] = [];
  const repoContext = f.ctxWith([]).repoContext as unknown as {
    hydrateFile: (path: string) => Promise<boolean>;
    workflowRunRepo: { getPath: (w: string, r: string) => string };
  };
  repoContext.workflowRunRepo.getPath = (workflowId, runId) =>
    `${workflowId}/${runId}`;
  repoContext.hydrateFile = (path) => {
    hydrated.push(path);
    if (path === `${child.id}/${childRun.id}`) {
      f.runs.set(childRun.id, childRun);
    }
    return Promise.resolve(true);
  };
  return { f, parentRun, childRun, waitId: wait.id, hydrated };
}

Deno.test("continueAfterSignal: a parent whose nested run finished first is reported as awaiting resume and launched, and a child it has is never fetched", async () => {
  const { f, parentRun, childRun, waitId, hydrated } = await nestedFixture();
  f.runs.set(childRun.id, childRun);
  const { ctx, registry } = launching(
    f.ctxWith([grantOf(["signal", "read"])]),
  );

  const result = await deliver(ctx, waitId);
  assert(result.status === "delivered");
  assertEquals(result.data.awaitingResume, true);
  assertEquals(result.data.nestedRuns, "finished");

  await continueAfterSignal(ctx, result, SUBJECT);
  assertEquals(hydrated, []);
  const active = registry.get(parentRun.id);
  assert(active !== undefined);
  await active.completion;
});

Deno.test("continueAfterSignal: fetches a finished nested run this instance does not have, and launches its parent; the reply says that record was not here", async () => {
  const { f, parentRun, childRun, waitId, hydrated } = await nestedFixture();
  const { ctx, registry } = launching(
    f.ctxWith([grantOf(["signal", "read"])]),
  );

  const result = await deliver(ctx, waitId);
  assert(result.status === "delivered");
  assertEquals(result.data.awaitingResume, false);
  assertEquals(result.data.nestedRuns, "unread");

  await continueAfterSignal(ctx, result, SUBJECT);
  assertEquals(hydrated, [`${childRun.workflowId}/${childRun.id}`]);
  const active = registry.get(parentRun.id);
  assert(active !== undefined);
  await active.completion;
});

Deno.test("continueAfterSignal: a download that is aborted leaves the run for the sweep", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const repoContext = ctx.repoContext as unknown as {
    hydrateFile: (
      path: string,
      options?: { signal?: AbortSignal },
    ) => Promise<boolean>;
    workflowRunRepo: { getPath: (w: string, r: string) => string };
  };
  repoContext.workflowRunRepo.getPath = (workflowId, runId) =>
    `${workflowId}/${runId}`;
  let downloads = 0;
  repoContext.hydrateFile = () => {
    downloads++;
    return Promise.reject(new DOMException("timed out", "TimeoutError"));
  };
  f.runs.delete(f.run.id);
  const result = await deliver(ctx, f.waitId);
  assert(result.status === "delivered");

  await continueAfterSignal(ctx, result, SUBJECT);
  assertEquals(downloads, 1);
  assertEquals(registry.get(f.run.id), undefined);
});

Deno.test("continueAfterSignal: a failure to continue never reaches the caller", async () => {
  const f = await fixture();
  const { ctx } = launching(f.ctxWith([grantOf(["signal"])]));
  const result = await deliver(ctx, f.waitId);
  (ctx.repoContext as unknown as { workflowRunRepo: { findById: unknown } })
    .workflowRunRepo.findById = () => Promise.reject(new Error("disk gone"));

  await continueAfterSignal(ctx, result, SUBJECT);
});

function withUnreadableWaits(
  f: Fixture,
  grants: Grant[],
): ConnectionContext {
  const ctx = f.ctxWith(grants);
  const untouchable = new Proxy({}, {
    get: (_target, property) => {
      throw new Error(
        `wait store read (${String(property)}) before authorization`,
      );
    },
  });
  return {
    ...ctx,
    repoContext: {
      ...ctx.repoContext,
      signalWaits: { supported: true, store: untouchable },
    },
  } as unknown as ConnectionContext;
}

function deliverByKey(
  ctx: ConnectionContext,
  workflow: string,
  key: string,
): Promise<SignalDeliveryResult> {
  return deliverSignalForCaller(ctx, CALLER, {
    requestId: "req-1",
    workflow,
    key,
    payload: { verdict: "ship" },
  });
}

Deno.test("deliverSignalForCaller: by key, a caller who may not signal the workflow is answered before any wait record is read", async () => {
  const f = await fixture();
  for (
    const grants of [
      [grantOf(["read"])],
      [grantOf(["signal"], "other")],
      [grantOf(["signal"]), grantOf(["signal"], f.workflow.name, "deny")],
    ]
  ) {
    const ctx = withUnreadableWaits(f, grants);
    for (const workflow of [f.workflow.name, f.workflow.id]) {
      assertEquals(
        await deliverByKey(ctx, workflow, "verdict"),
        notFoundByKey(workflow, "verdict"),
      );
    }
  }
});

Deno.test("deliverSignalForCaller: by key, an unknown workflow, an undeclared key and text that is no key are not found, and no wait record is read", async () => {
  const f = await fixture();
  const ctx = withUnreadableWaits(f, [grantOf(["signal"])]);
  for (
    const [workflow, key] of [
      ["no-such-workflow", "verdict"],
      ["", "verdict"],
      ["w".repeat(257), "verdict"],
      [f.workflow.name, "undeclared"],
      [f.workflow.name, "Not A Key"],
      [f.workflow.name, "../waits"],
      [f.workflow.name, ""],
    ]
  ) {
    assertEquals(
      await deliverByKey(ctx, workflow, key),
      notFoundByKey(workflow, key),
    );
  }
});

Deno.test("deliverSignalForCaller: by key, a payload over the limit is refused before the workflow is looked up", async () => {
  const f = await fixture();
  f.workflows.clear();
  const result = await deliverSignalForCaller(
    withUnreadableWaits(f, []),
    CALLER,
    {
      requestId: "req-1",
      workflow: f.workflow.name,
      key: "verdict",
      payload: { note: "x".repeat(20_000) },
    },
  );
  assertEquals(result.status, "invalid_payload");
});

const EARLY_KEY = "kitchen-verdict";

function withEarlyWorkflow(f: Fixture): Workflow {
  const workflow = Workflow.create({
    name: "kitchen",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "identify",
            task: StepTask.waitForSignal(3600, SCHEMA, EARLY_KEY, 600),
          }),
        ],
      }),
    ],
  });
  f.workflows.set(workflow.name, workflow);
  return workflow;
}

Deno.test("deliverSignalForCaller: by key, a signal before the wait opens is held, and a reader is told for which key and workflow", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const result = await deliverByKey(
    f.ctxWith([grantOf(["signal", "read"])]),
    workflow.name,
    EARLY_KEY,
  );
  assert(result.status === "pending", `got ${result.status}`);
  assertEquals(result.workflow, { id: workflow.id, name: workflow.name });
  assertEquals(result.data.key, EARLY_KEY);
  assertEquals(result.data.workflowId, workflow.id);
  assertEquals(result.data.workflowName, workflow.name);
  assertEquals(result.data.signal.submittedBy, `user:${CALLER_ID}`);
  assertEquals(
    new Date(result.data.heldUntil).getTime() -
      new Date(result.data.signal.receivedAt).getTime(),
    600_000,
  );
  assertEquals(f.waits.pendingRecords.size, 1);
  assertEquals(f.waits.outcomes.size, 0);
});

Deno.test("deliverSignalForCaller: by key, nothing is held for a request that cannot read a pending answer", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const result = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal", "read"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "ship" },
      holdEarly: false,
    },
  );
  assertEquals(result.status, "no_open_wait");
  assertEquals(f.waits.pendingRecords.size, 0);
});

Deno.test("deliverSignalForCaller: by key, a retry under the idempotency key of the held signal is answered with it, to a caller with signal alone too", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const ctx = f.ctxWith([grantOf(["signal"])]);
  const send = (idempotencyKey: string) =>
    deliverSignalForCaller(ctx, CALLER, {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "ship" },
      idempotencyKey,
    });
  const first = await send("order-1");
  assert(first.status === "accepted", `got ${first.status}`);
  assertEquals(first.data.signal.idempotencyKey, "order-1");
  assertEquals("duplicate" in first.data, false);

  const retry = await send("order-1");
  assert(retry.status === "accepted", `got ${retry.status}`);
  assertEquals(retry.data.duplicate, true);
  assertEquals(retry.data.signal, first.data.signal);
  assertEquals(Object.keys(retry.data).sort(), ["duplicate", "signal"]);
  assertEquals(f.waits.pendingRecords.size, 1);

  assertEquals((await send("order-2")).status, "already_pending");
});

async function openEarlyWait(
  f: Fixture,
  workflow: Workflow,
): Promise<{ waitId: string; runId: string }> {
  const at = new Date();
  const wait = SignalWait.open(SCHEMA, 3600, at, undefined, EARLY_KEY);
  const runId = crypto.randomUUID();
  const claimed = await claimWaitKey(f.waits, {
    workflowId: workflow.id,
    key: EARLY_KEY,
    waitId: wait.id,
    runId,
    jobName: "main",
    stepName: "identify",
    deadline: wait.deadline.toISOString(),
    acceptEarly: 600,
  }, at);
  assert(claimed.kind === "acquired", `got ${claimed.kind}`);
  await f.waits.register(
    registrationOf(
      {
        workflowId: workflow.id,
        workflowName: workflow.name,
        runId,
        jobName: "main",
        stepName: "identify",
      },
      wait,
      at,
    ),
  );
  return { waitId: wait.id, runId };
}

Deno.test("deliverSignalForCaller: by key, a caller with signal alone gets the receipt alone, the same whether a wait took the signal or it is held (swamp-club#3213)", async () => {
  const shape = (result: SignalDeliveryResult) => {
    assert(result.status === "accepted", `got ${result.status}`);
    assertEquals(Object.keys(result.data), ["signal"]);
    assertEquals(
      Object.keys(result.data.signal).sort(),
      ["id", "receivedAt", "submittedBy"],
    );
    return result;
  };

  const held = await fixture();
  const heldWorkflow = withEarlyWorkflow(held);
  const pending = shape(
    await deliverByKey(
      held.ctxWith([grantOf(["signal"])]),
      heldWorkflow.name,
      EARLY_KEY,
    ),
  );
  assertEquals(pending.run, undefined);
  assertEquals(held.waits.pendingRecords.size, 1);

  const open = await fixture();
  const openWorkflow = withEarlyWorkflow(open);
  const { waitId, runId } = await openEarlyWait(open, openWorkflow);
  const delivered = shape(
    await deliverByKey(
      open.ctxWith([grantOf(["signal"])]),
      openWorkflow.name,
      EARLY_KEY,
    ),
  );
  assertEquals(delivered.run?.runId, runId);
  assertEquals(open.waits.outcomes.has(waitId), true);
  assertEquals(JSON.stringify(delivered.data).includes(waitId), false);
});

Deno.test("deliverSignalForCaller: by key, a reader is still told whether a wait took the signal (swamp-club#3213)", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const { waitId } = await openEarlyWait(f, workflow);
  const result = await deliverByKey(
    f.ctxWith([grantOf(["signal", "read"])]),
    workflow.name,
    EARLY_KEY,
  );
  assert(result.status === "delivered", `got ${result.status}`);
  assertEquals(result.data.waitId, waitId);
  assertEquals(result.data.key, EARLY_KEY);
});

Deno.test("deliverSignalForCaller: by key, a caller with signal alone is held to the receipt even when the request cannot read a pending answer (swamp-club#3213)", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const result = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "ship" },
      holdEarly: false,
    },
  );
  assertEquals(result.status, "accepted");
  assertEquals(f.waits.pendingRecords.size, 1);
});

Deno.test("deliverSignalForCaller: by key, a client that cannot read the receipt is refused the same way with and without an open wait, and no wait record is read (swamp-club#3213)", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const send = (
    ctx: ConnectionContext,
    key = EARLY_KEY,
    name = workflow.name,
  ) =>
    deliverSignalForCaller(ctx, CALLER, {
      requestId: "req-1",
      workflow: name,
      key,
      payload: { verdict: "ship" },
      acceptsReceipt: false,
    });
  const refused: SignalDeliveryResult = {
    status: "upgrade_required",
    message: SIGNAL_UPGRADE_REQUIRED_MESSAGE,
  };
  assertEquals(
    await send(withUnreadableWaits(f, [grantOf(["signal"])])),
    refused,
  );
  await openEarlyWait(f, workflow);
  assertEquals(
    await send(withUnreadableWaits(f, [grantOf(["signal"])])),
    refused,
  );
  assertEquals(f.waits.pendingRecords.size, 0);
  assertEquals(f.waits.outcomes.size, 0);

  assertEquals(
    (await send(f.ctxWith([grantOf(["signal", "read"])]))).status,
    "delivered",
  );
});

Deno.test("deliverSignalForCaller: by key, a key whose step sets no acceptEarly answers a caller with signal alone as before (swamp-club#3213)", async () => {
  const f = await fixture();
  const workflow = Workflow.create({
    name: "keyed",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "identify",
            task: StepTask.waitForSignal(3600, SCHEMA, EARLY_KEY),
          }),
        ],
      }),
    ],
  });
  f.workflows.set(workflow.name, workflow);
  const result = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "ship" },
      acceptsReceipt: false,
    },
  );
  assertEquals(result.status, "no_open_wait");
  assertEquals(f.waits.pendingRecords.size, 0);
});

Deno.test("deliverSignalForCaller: by key, a retry held after the key's last wait was signalled names that wait to a reader only", async () => {
  for (const actions of [["signal", "read"], ["signal"]] as Action[][]) {
    const f = await fixture();
    const workflow = withEarlyWorkflow(f);
    const at = new Date(Date.now() - 1000);
    const wait = SignalWait.open(SCHEMA, 3600, at, undefined, EARLY_KEY);
    const runId = crypto.randomUUID();
    const claimed = await claimWaitKey(f.waits, {
      workflowId: workflow.id,
      key: EARLY_KEY,
      waitId: wait.id,
      runId,
      jobName: "main",
      stepName: "identify",
      deadline: wait.deadline.toISOString(),
      acceptEarly: 600,
    }, at);
    assert(claimed.kind === "acquired", `got ${claimed.kind}`);
    const settled = {
      ...acceptedOutcomeFor(wait, { verdict: "ship" }, { at, runId }),
      workflowId: workflow.id,
    };
    await f.waits.settle(settled);

    const result = await deliverByKey(
      f.ctxWith([grantOf(actions)]),
      workflow.name,
      EARLY_KEY,
    );
    if (!actions.includes("read")) {
      assert(result.status === "accepted", `got ${result.status}`);
      assertEquals(Object.keys(result.data), ["signal"]);
      continue;
    }
    assert(result.status === "pending", `got ${result.status}`);
    assertEquals(result.data.lastWait, {
      waitId: wait.id,
      settledAs: "accepted",
      settledAt: settled.settledAt,
      receipt: settled.receipt,
    });
  }
});

Deno.test("deliverSignalForCaller: by key, a caller who may not signal the workflow has no early signal stored", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  for (
    const grants of [
      [grantOf(["read"])],
      [grantOf(["signal"], "release")],
      [grantOf(["signal"]), grantOf(["signal"], workflow.name, "deny")],
    ]
  ) {
    assertEquals(
      await deliverByKey(
        withUnreadableWaits(f, grants),
        workflow.name,
        EARLY_KEY,
      ),
      notFoundByKey(workflow.name, EARLY_KEY),
    );
  }
  assertEquals(f.waits.pendingRecords.size, 0);
});

Deno.test("deliverSignalForCaller: by key, a second early signal is refused, and only a reader is shown the earlier receipt and until when it is held", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const reader = f.ctxWith([grantOf(["signal", "read"])]);
  const first = await deliverByKey(reader, workflow.name, EARLY_KEY);
  assert(first.status === "pending");

  const again = await deliverByKey(reader, workflow.name, EARLY_KEY);
  assert(again.status === "already_pending", `got ${again.status}`);
  assertEquals(again.pending, {
    heldUntil: first.data.heldUntil,
    receipt: first.data.signal,
  });

  const signalOnly = await deliverByKey(
    f.ctxWith([grantOf(["signal"])]),
    workflow.name,
    EARLY_KEY,
  );
  assert(signalOnly.status === "already_pending");
  assertEquals(signalOnly.pending, undefined);
  assertEquals(signalOnly.message.includes(first.data.heldUntil), false);
  assertEquals(signalOnly.message.includes(first.data.signal.id), false);
  assertEquals(signalOnly.message.includes(CALLER_ID), false);
  assertEquals(f.waits.pendingRecords.size, 1);
});

Deno.test("deliverSignalForCaller: by key, an early payload the schema refuses is refused and nothing is stored", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const result = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "maybe" },
    },
  );
  assert(result.status === "invalid_payload", `got ${result.status}`);
  assertEquals(result.message.startsWith("Payload refused:\n"), true);
  assertEquals(f.waits.pendingRecords.size, 0);

  const reader = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal", "read"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "maybe" },
    },
  );
  assert(reader.status === "invalid_payload", `got ${reader.status}`);
  assertEquals(
    reader.message.startsWith(
      `Payload refused for key "${EARLY_KEY}" of workflow "${workflow.name}"; nothing was stored`,
    ),
    true,
  );

  await openEarlyWait(f, workflow);
  const open = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal"])]),
    CALLER,
    {
      requestId: "req-1",
      workflow: workflow.name,
      key: EARLY_KEY,
      payload: { verdict: "maybe" },
    },
  );
  assert(open.status === "invalid_payload", `got ${open.status}`);
  assertEquals(open.message, result.message);
});

Deno.test("continueAfterSignal: does nothing for a signal that is only held", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const ctx = f.ctxWith([grantOf(["signal"])]);
  const result = await deliverByKey(ctx, workflow.name, EARLY_KEY);
  assertEquals(result.status, "accepted");
  // No run took the signal, so there is nothing to launch; a launcher that
  // was asked would throw on this context, which has none.
  await continueAfterSignal(ctx, result, SUBJECT);
});

Deno.test("auditTakenSignals: a wait that takes a pending signal is audited by receipt and key, without the payload (swamp-club#3213)", async () => {
  const f = await fixture();
  const workflow = withEarlyWorkflow(f);
  const events: AuditEvent[] = [];
  const ctx = {
    ...f.ctxWith([grantOf(["signal"])]),
    instanceId: "instance-a",
    auditEmitter: { emit: (event: AuditEvent) => events.push(event) },
  } as unknown as ConnectionContext;
  auditTakenSignals(ctx);

  const held = await deliverSignalForCaller(ctx, CALLER, {
    requestId: "req-1",
    workflow: workflow.name,
    key: EARLY_KEY,
    payload: { verdict: "ship" },
  });
  assert(held.status === "accepted", `got ${held.status}`);
  const actions = () => events.map((event) => event.action);
  assertEquals(actions().includes("workflow.signal.pending"), true);
  assertEquals(actions().includes("workflow.signal.taken"), false);

  const at = new Date();
  const wait = SignalWait.open(SCHEMA, 3600, at, undefined, EARLY_KEY);
  const runId = crypto.randomUUID();
  const claimed = await claimWaitKey(f.waits, {
    workflowId: workflow.id,
    key: EARLY_KEY,
    waitId: wait.id,
    runId,
    jobName: "main",
    stepName: "identify",
    deadline: wait.deadline.toISOString(),
    acceptEarly: 600,
  }, at);
  assert(claimed.kind === "acquired", `got ${claimed.kind}`);
  const early = earlyWaitRef({
    waitId: wait.id,
    workflowId: workflow.id,
    workflowName: workflow.name,
    runId,
    deadline: wait.deadline.toISOString(),
    schema: SCHEMA,
    key: EARLY_KEY,
    early: claimed.claim.early,
  });
  assert(early !== undefined);
  const taken = await takePendingSignal(f.waits, early);
  assertEquals(taken.kind === "found" && taken.record.kind, "accepted");

  const audited = events.filter((event) =>
    event.action === "workflow.signal.taken"
  );
  assertEquals(audited.length, 1);
  assertEquals(audited[0].principalId, "system");
  assertEquals(
    audited[0].detail,
    `receipt=${held.data.signal.id} key=${EARLY_KEY} wait=${wait.id} run=${runId} workflow=${workflow.id}`,
  );
  for (const event of events) {
    assertEquals(JSON.stringify(event).includes("ship"), false);
  }
});

/** registers the run as one still winding down, until `leave` is called */
function holdRegistered(registry: ActiveRunRegistry, runId: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let waiters = 0;
  const controller = new AbortController();
  const completion = {
    then: (...args: Parameters<Promise<void>["then"]>) => {
      waiters++;
      return promise.then(...args);
    },
  } as Promise<void>;
  registry.register({
    runId,
    kind: "workflow-run",
    resourceName: "held",
    buffer: new RunEventBuffer(10),
    controller,
    startedAt: new Date(),
    completion,
    principalId: null,
  });
  return {
    waiters: () => waiters,
    cancel: () => controller.abort(),
    leave: () => {
      registry.deregister(runId);
      resolve();
    },
  };
}

function countLaunches(registry: ActiveRunRegistry) {
  const launched: ActiveRun[] = [];
  const register = registry.register.bind(registry);
  registry.register = (run) => {
    if (run.kind === "workflow-resume") launched.push(run);
    register(run);
  };
  return launched;
}

async function drainTasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

Deno.test("continueAfterSignal: a run still registered is continued once it leaves, charged to the signaller, without holding the reply (swamp-club#5230)", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const held = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);

  await continueAfterSignal(ctx, await deliver(ctx, f.waitId), SUBJECT);
  assertEquals(launched.length, 0);

  held.leave();
  await waitFor(() => launched.length === 1, "the deferred launch");
  assertEquals(launched[0].principalId, "user:caller");
  await launched[0].completion;
});

Deno.test("continueAfterSignal: repeated signals for a registered run share one wait, charged to the latest signaller", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const held = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);

  const result = await deliver(ctx, f.waitId);
  for (const id of ["first", "second", "last"]) {
    await continueAfterSignal(ctx, result, {
      principal: { kind: "user", id },
    });
  }
  assertEquals(held.waiters(), 1);

  held.leave();
  await waitFor(() => launched.length === 1, "the deferred launch");
  assertEquals(launched[0].principalId, "user:last");
  await launched[0].completion;
  await drainTasks();
  assertEquals(launched.length, 1);
});

Deno.test("continueAfterSignal: a run registered again when it leaves is waited for again", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const first = holdRegistered(registry, f.run.id);
  await continueAfterSignal(ctx, await deliver(ctx, f.waitId), SUBJECT);

  first.leave();
  const second = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);
  await waitFor(() => second.waiters() === 1, "the second wait");
  assertEquals(launched.length, 0);

  second.leave();
  await waitFor(() => launched.length === 1, "the deferred launch");
  await launched[0].completion;
});

Deno.test("continueAfterSignal: a run that leaves while serve drains is not launched", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const held = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);
  await continueAfterSignal(ctx, await deliver(ctx, f.waitId), SUBJECT);

  registry.beginDraining();
  held.leave();
  await drainTasks();
  assertEquals(launched.length, 0);
});

Deno.test("continueAfterSignal: a run that does not read suspended when it leaves is not launched", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const held = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);
  await continueAfterSignal(ctx, await deliver(ctx, f.waitId), SUBJECT);

  const repo = ctx.repoContext.workflowRunRepo;
  const findById = repo.findById.bind(repo);
  let reads = 0;
  repo.findById = async (...args) => {
    const run = await findById(...args);
    reads++;
    return run;
  };
  f.run.complete();
  f.runs.set(f.run.id, f.run);
  held.leave();
  await waitFor(() => reads === 1, "the run is read once it leaves");
  await drainTasks();
  assertEquals(launched.length, 0);
});

Deno.test("continueAfterSignal: a failed read after the run leaves is contained, and a later signal still continues it", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const launched = countLaunches(registry);
  const repo = ctx.repoContext.workflowRunRepo;
  const findById = repo.findById;
  const result = await deliver(ctx, f.waitId);
  const held = holdRegistered(registry, f.run.id);
  await continueAfterSignal(ctx, result, SUBJECT);

  let reads = 0;
  repo.findById = () => {
    reads++;
    return Promise.reject(new Error("disk gone"));
  };
  held.leave();
  await waitFor(() => reads === 1, "the failed read");
  await drainTasks();
  assertEquals(launched.length, 0);

  repo.findById = findById;
  const again = holdRegistered(registry, f.run.id);
  await continueAfterSignal(ctx, result, SUBJECT);
  again.leave();
  await waitFor(() => launched.length === 1, "the deferred launch");
  await launched[0].completion;
});

Deno.test("continueSettledRun: the sweep passes a registered run over and waits for nothing", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  await deliver(ctx, f.waitId);
  const held = holdRegistered(registry, f.run.id);
  const started = await continueSettledRun(
    ctx,
    { workflowId: f.workflow.id, runId: f.run.id },
    { kind: "sweep", principalId: null, takeover: false },
  );
  assertEquals(started, false);
  assertEquals(held.waiters(), 0);
  held.leave();
});

Deno.test("continueAfterSignal: a run cancelled before it leaves is not launched", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const held = holdRegistered(registry, f.run.id);
  const launched = countLaunches(registry);
  await continueAfterSignal(ctx, await deliver(ctx, f.waitId), SUBJECT);

  held.cancel();
  held.leave();
  await drainTasks();
  assertEquals(launched.length, 0);
});

Deno.test("deliverAnswerAndContinue: answers before the woken run is continued", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([grantOf(["signal"])]));
  const seen: { status: string; launched: boolean }[] = [];

  const result = await deliverAnswerAndContinue(
    ctx,
    CALLER,
    { requestId: "req-1", waitId: f.waitId, payload: { verdict: "ship" } },
    SUBJECT,
    {
      answer: (answered) => {
        seen.push({
          status: answered.status,
          launched: registry.get(f.run.id) !== undefined,
        });
      },
    },
  );

  assertEquals(seen, [{ status: "delivered", launched: false }]);
  assertEquals(result.status, "delivered");
  const active = registry.get(f.run.id);
  assertEquals(active?.principalId, "user:caller");
  await active?.completion;
});

Deno.test("deliverAnswerAndContinue: a refusal is answered and continues nothing", async () => {
  const f = await fixture();
  const { ctx, registry } = launching(f.ctxWith([]));
  const answered: SignalDeliveryResult[] = [];

  const result = await deliverAnswerAndContinue(
    ctx,
    CALLER,
    { requestId: "req-1", waitId: f.waitId, payload: { verdict: "ship" } },
    SUBJECT,
    { answer: (each) => void answered.push(each) },
  );

  assertEquals(result, notFound(f.waitId));
  assertEquals(answered, [notFound(f.waitId)]);
  assertEquals(registry.get(f.run.id), undefined);
});

Deno.test("deliverSignalForCaller: a chain on the request is stored on the receipt and kept from the caller", async () => {
  const f = await fixture();
  const result = await deliverSignalForCaller(
    f.ctxWith([grantOf(["signal"])]),
    CALLER,
    {
      requestId: "req-1",
      waitId: f.waitId,
      payload: { verdict: "ship" },
      chain: { id: "behavior-1:v3", depth: 2 },
    },
  );

  assert(result.status === "delivered");
  assertEquals("chain" in result.data.signal, false);
  const outcome = await f.waits.findOutcome(f.waitId);
  assert(outcome.kind === "found" && outcome.record.kind === "accepted");
  assertEquals(outcome.record.receipt.chain, { id: "behavior-1:v3", depth: 2 });
});
