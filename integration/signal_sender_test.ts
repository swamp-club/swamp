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
import { z } from "zod";
import "../src/domain/models/models.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../src/domain/models/lifecycle.ts";
import { readLifecycleRecordVersioned } from "../src/domain/models/lifecycle_store.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { LIFECYCLE_TRIGGER_PRINCIPAL } from "../src/domain/access/service_principal.ts";
import {
  TRIGGER_CHAIN_TAG,
  TRIGGER_DEPTH_TAG,
} from "../src/domain/models/lifecycle_trigger_firing.ts";
import type {
  SignalSendOutcome,
  SignalSendRequest,
} from "../src/domain/models/signal_sender.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../src/domain/workflows/workflow_id.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { WorkflowRunEvent } from "../src/libswamp/workflows/run.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import { executeWorkflowWithLocks } from "../src/serve/deps.ts";
import type {
  AccessCaller,
  ConnectionContext,
} from "../src/serve/handlers/shared.ts";
import type { MergedServeOptions } from "../src/serve/serve_config.ts";
import {
  deliverAnswerAndContinue,
  emitSignalResponseAudit,
} from "../src/serve/signal_delivery.ts";
import { createSignalSender } from "../src/serve/signal_sender.ts";
import { createServeCtx, grant } from "./serve_request_harness.ts";
import { initializeTestRepo } from "./test_helpers.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

const SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};
const CHAIN = { id: "upstream-behavior:v4", depth: 3 };
const PERSON: AccessCaller = {
  principal: { kind: "user", id: "alice" },
  collectives: [],
  groups: [],
  sourceIp: "203.0.113.7",
  agent: undefined,
};

function lifecycleModel(type: ModelType): ModelDefinition {
  const method = () => ({
    description: "m",
    arguments: z.object({}),
    execute: () => Promise.resolve({} as MethodResult),
  });
  return {
    type,
    version: "2026.12.17.1",
    methods: { activate: method(), deactivate: method() },
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["draft", "active"],
      transitions: {
        activate: { from: ["draft"], to: "active" },
        deactivate: { from: ["active"], to: "draft" },
      },
    }),
  } as ModelDefinition;
}

interface Repo {
  ctx: Opened;
  type: ModelType;
  definition: Definition;
}

async function withRepo(fn: (repo: Repo) => Promise<void>): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_signal_sender_" }),
  );
  const type = ModelType.create(
    `@test/signalled-${crypto.randomUUID().slice(0, 8)}`,
  );
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    modelRegistry.register(lifecycleModel(type));
    const definition = Definition.create({
      name: "signalled",
      globalArguments: {},
    });
    await ctx.repoContext.definitionRepo.save(type, definition);
    await fn({ ctx, type, definition });
  } finally {
    modelRegistry.invalidateType(type);
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

/** each key's wait is followed by the method the woken run then executes */
function signalledWorkflow(
  stages: { key: string; method: string }[],
  acceptEarly?: number,
  scope?: string,
): Workflow {
  const steps: Step[] = [];
  for (const { key, method } of stages) {
    const previous = steps.at(-1)?.name;
    steps.push(Step.create({
      name: `wait-${key}`,
      task: StepTask.waitForSignal(3600, SCHEMA, key, acceptEarly, scope),
      ...(previous
        ? {
          dependsOn: [{
            step: previous,
            condition: TriggerCondition.succeeded(),
          }],
        }
        : {}),
    }));
    steps.push(Step.create({
      name: `run-${method}`,
      task: StepTask.model("signalled", method),
      dependsOn: [{
        step: `wait-${key}`,
        condition: TriggerCondition.succeeded(),
      }],
    }));
  }
  return Workflow.create({
    name: `signalled-${crypto.randomUUID().slice(0, 8)}`,
    ...(scope !== undefined
      ? {
        inputs: { properties: { [scope]: { type: "string" } } },
        // serve's own default leaves a workflow with inputs suspended
        autoResume: true,
      }
      : {}),
    jobs: [Job.create({ name: "main", steps })],
  });
}

interface Serve {
  ctx: ConnectionContext;
  registry: ActiveRunRegistry;
  audit: AuditEvent[];
}

function serveOf(repo: Repo, grants: Grant[]): Serve {
  const registry = new ActiveRunRegistry();
  const audit: AuditEvent[] = [];
  const base = createServeCtx(
    {
      repoDir: repo.ctx.repoDir,
      repoContext: repo.ctx.repoContext,
      datastoreConfig: repo.ctx.datastoreConfig,
      datastoreResolver: repo.ctx
        .datastoreResolver as ConnectionContext["datastoreResolver"],
      modelType: repo.type,
    },
    grants,
    { activeRunRegistry: registry },
  );
  return {
    registry,
    audit,
    ctx: {
      ...base,
      // no sweep runs here, so a woken run moves on only if the send continues it
      serveOptions: { autoResume: true } as MergedServeOptions,
      auditEmitter: {
        emit: (event: AuditEvent) => audit.push(event),
      } as unknown as AuditEmitter,
      instanceId: "test-instance",
    } as ConnectionContext,
  };
}

const SIGNAL_GRANT = grant({
  subject: { kind: "service", name: LIFECYCLE_TRIGGER_PRINCIPAL.id },
  actions: ["signal"],
  resource: { kind: "workflow", pattern: "*" },
});
const PERSON_GRANT = grant({
  subject: { kind: "user", name: "alice" },
  actions: ["signal"],
  resource: { kind: "workflow", pattern: "*" },
});

async function startRun(
  repo: Repo,
  workflow: Workflow,
  startedBy: {
    initiatedBy: string;
    runtimeTags?: Record<string, string>;
    inputs?: Record<string, unknown>;
  } = { initiatedBy: "user:alice" },
): Promise<string> {
  await repo.ctx.repoContext.workflowRepo.save(workflow);
  let runId: string | undefined;
  await executeWorkflowWithLocks(
    repo.ctx.repoDir,
    repo.ctx.repoContext,
    repo.ctx.datastoreConfig,
    {
      workflowIdOrName: workflow.name,
      inputs: startedBy.inputs ?? {},
      initiatedBy: startedBy.initiatedBy,
      ...(startedBy.runtimeTags ? { runtimeTags: startedBy.runtimeTags } : {}),
    },
    new AbortController().signal,
    (event: WorkflowRunEvent) => {
      if (event.kind === "started") runId ??= event.runId;
    },
    repo.ctx.syncService,
    undefined,
    { syncGate: undefined, initiatedBy: startedBy.initiatedBy },
  );
  assert(runId, "the run started");
  return runId;
}

async function runStatus(
  repo: Repo,
  workflow: Workflow,
  runId: string,
): Promise<string | undefined> {
  const run = await repo.ctx.repoContext.workflowRunRepo.findById(
    createWorkflowId(workflow.id),
    createWorkflowRunId(runId),
  );
  return run?.status;
}

async function finished(
  repo: Repo,
  serve: Serve,
  workflow: Workflow,
  runId: string,
  status = "succeeded",
): Promise<void> {
  await waitFor(
    async () => await runStatus(repo, workflow, runId) === status,
    `run ${runId} ${status}`,
  );
  await serve.registry.get(runId)?.completion;
}

async function recordedChain(
  repo: Repo,
): Promise<{ id: string; depth: number } | undefined | "unread"> {
  const read = await readLifecycleRecordVersioned({
    repo: repo.ctx.repoContext.unifiedDataRepo,
    type: repo.type,
    modelId: repo.definition.id,
  });
  return read.kind === "read" ? read.value.chain : "unread";
}

function send(
  serve: Serve,
  workflow: Workflow,
  key: string,
  overrides: Partial<SignalSendRequest> = {},
): Promise<SignalSendOutcome> {
  return createSignalSender(serve.ctx).send({
    workflow: workflow.name,
    key,
    payload: { verdict: "ship" },
    idempotencyKey: `fire-${crypto.randomUUID().slice(0, 8)}`,
    sender: LIFECYCLE_TRIGGER_PRINCIPAL,
    chain: CHAIN,
    ...overrides,
  }, new AbortController().signal);
}

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  name:
    "signal sender: wakes a waiting run a person started, continues it without the sweep, and the transition it then records carries the chain",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      const runId = await startRun(repo, workflow);
      assertEquals(await runStatus(repo, workflow, runId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, workflow, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, workflow, runId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: without a signal grant the send is refused, nothing is delivered, and it is audited as a person's denied signal is",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      const runId = await startRun(repo, workflow);
      const serve = serveOf(repo, []);

      const outcome = await send(serve, workflow, "approved");
      assertEquals(outcome.outcome, "refused");
      assert(outcome.outcome === "refused" && outcome.code === "forbidden");
      assertStringIncludes(outcome.message, `workflow:${workflow.name}`);
      assertEquals(await runStatus(repo, workflow, runId), "suspended");
      const serviceAudit = serve.audit.splice(0);

      const requestId = crypto.randomUUID();
      let named = workflow.name;
      await deliverAnswerAndContinue(
        serve.ctx,
        PERSON,
        {
          requestId,
          workflow: workflow.name,
          key: "approved",
          payload: { verdict: "ship" },
          holdEarly: true,
          acceptsReceipt: true,
        },
        { principal: PERSON.principal },
        {
          onWorkflowResolved: (name) => {
            named = name;
          },
          answer: (result) =>
            emitSignalResponseAudit(
              serve.ctx,
              PERSON,
              requestId,
              named,
              result,
            ),
        },
      );
      const shape = (events: AuditEvent[]) =>
        events.map((e) => ({
          action: e.action,
          stage: e.stage,
          outcome: e.outcome,
          resourceName: e.resourceName,
          detail: e.detail,
        }));
      assert(serviceAudit.length > 0, "the denial is audited");
      assertEquals(
        serviceAudit.every((e) =>
          e.principalKind === "service" &&
          e.principalId === LIFECYCLE_TRIGGER_PRINCIPAL.id
        ),
        true,
      );
      assertEquals(shape(serviceAudit), shape(serve.audit));
    }),
});

Deno.test({
  name:
    "signal sender: a workflow that cannot be read is a failure to try again, not a missing grant, though no grant matched",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      const serve = serveOf(repo, []);
      const down = () => Promise.reject(new Error("store down"));
      const ctx = {
        ...serve.ctx,
        repoContext: {
          ...serve.ctx.repoContext,
          workflowRepo: new Proxy(serve.ctx.repoContext.workflowRepo, {
            get: () => down,
          }),
        },
      } as ConnectionContext;
      const outcome = await send({ ...serve, ctx }, workflow, "approved");
      assert(outcome.outcome === "refused");
      assertEquals(outcome.code, "failed");
    }),
});

Deno.test({
  name:
    "signal sender: a signal sent before the wait opens is held, and the run takes it at the wait in the same execution, chain and all",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow(
        [{ key: "approved", method: "activate" }],
        3600,
      );
      await repo.ctx.repoContext.workflowRepo.save(workflow);
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, workflow, "approved"), {
        outcome: "held",
      });

      const runId = await startRun(repo, workflow);
      assertEquals(await runStatus(repo, workflow, runId), "succeeded");
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: the same idempotency key twice answers duplicate, and the run sees one signal",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      const runId = await startRun(repo, workflow);
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      const idempotencyKey = "fire-once";
      assertEquals(
        await send(serve, workflow, "approved", { idempotencyKey }),
        {
          outcome: "accepted",
        },
      );
      assertEquals(
        await send(serve, workflow, "approved", { idempotencyKey }),
        {
          outcome: "duplicate",
        },
      );

      await finished(repo, serve, workflow, runId);
      const run = await repo.ctx.repoContext.workflowRunRepo.findById(
        createWorkflowId(workflow.id),
        createWorkflowRunId(runId),
      );
      const step = run!.getJob("main")!.getStep("wait-approved")!;
      assertEquals(step.status, "succeeded");
      assertEquals(step.signalWait?.receipt?.idempotencyKey, idempotencyKey);
      const output = step.output as { signal: { id: string } };
      assertEquals(output.signal.id, step.signalWait?.receipt?.id);
    }),
});

Deno.test({
  name:
    "signal sender: a person's later signal clears the chain, so the step after it records none",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow([
        { key: "approved", method: "activate" },
        { key: "reverted", method: "deactivate" },
      ]);
      const runId = await startRun(repo, workflow);
      const serve = serveOf(repo, [SIGNAL_GRANT, PERSON_GRANT]);

      assertEquals(await send(serve, workflow, "approved"), {
        outcome: "accepted",
      });
      await waitFor(
        async () =>
          await runStatus(repo, workflow, runId) === "suspended" &&
          await recordedChain(repo) !== "unread",
        "the run waits again after its first method",
      );
      await serve.registry.get(runId)?.completion;
      assertEquals(await recordedChain(repo), CHAIN);

      const requestId = crypto.randomUUID();
      const result = await deliverAnswerAndContinue(
        serve.ctx,
        PERSON,
        {
          requestId,
          workflow: workflow.name,
          key: "reverted",
          payload: { verdict: "ship" },
        },
        { principal: PERSON.principal },
        {
          answer: (each) =>
            emitSignalResponseAudit(
              serve.ctx,
              PERSON,
              requestId,
              workflow.name,
              each,
            ),
        },
      );
      assertEquals(result.status, "delivered");

      await finished(repo, serve, workflow, runId);
      assertEquals(await recordedChain(repo), undefined);
    }),
});

function parentOf(childName: string, before?: string): Workflow {
  const steps: Step[] = [];
  if (before) {
    steps.push(Step.create({
      name: `wait-${before}`,
      task: StepTask.waitForSignal(3600, SCHEMA, before),
    }));
  }
  steps.push(Step.create({
    name: "call-child",
    task: StepTask.workflow(childName),
    ...(before
      ? {
        dependsOn: [{
          step: `wait-${before}`,
          condition: TriggerCondition.succeeded(),
        }],
      }
      : {}),
  }));
  return Workflow.create({
    name: `parent-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [Job.create({ name: "main", steps })],
  });
}

Deno.test({
  name:
    "signal sender: a lifecycle signal that wakes a nested child lets the parent move on when the child finishes, as a person's signal does",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentOf(child.name);
      const parentRunId = await startRun(repo, parent);
      assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: a nested workflow a woken run then calls carries the chain, so its transition continues it",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = Workflow.create({
        name: `child-${crypto.randomUUID().slice(0, 8)}`,
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "run-activate",
            task: StepTask.model("signalled", "activate"),
          })],
        })],
      });
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentOf(child.name, "approved");
      const parentRunId = await startRun(repo, parent);
      assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, parent, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: a nested workflow in a run the trigger service started carries the run's chain from its tags",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = Workflow.create({
        name: `child-${crypto.randomUUID().slice(0, 8)}`,
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "run-activate",
            task: StepTask.model("signalled", "activate"),
          })],
        })],
      });
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentOf(child.name);
      const runId = await startRun(repo, parent, {
        initiatedBy: "service:lifecycle-trigger",
        runtimeTags: {
          [TRIGGER_CHAIN_TAG]: CHAIN.id,
          [TRIGGER_DEPTH_TAG]: String(CHAIN.depth),
        },
      });
      assertEquals(await runStatus(repo, parent, runId), "succeeded");
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

function waitingChild(
  steps: { method?: string; acceptEarly?: number } = {},
): Workflow {
  return Workflow.create({
    name: `child-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "wait-approved",
          task: StepTask.waitForSignal(
            3600,
            SCHEMA,
            "approved",
            steps.acceptEarly,
          ),
        }),
        ...(steps.method
          ? [Step.create({
            name: `run-${steps.method}`,
            task: StepTask.model("signalled", steps.method),
            dependsOn: [{
              step: "wait-approved",
              condition: TriggerCondition.succeeded(),
            }],
          })]
          : []),
      ],
    })],
  });
}

/** any stage but "child" and "activate" is a wait on that key */
function parentInOrder(
  childName: string,
  stages: string[],
  allowFailure = false,
): Workflow {
  const steps: Step[] = [];
  for (const stage of stages) {
    const previous = steps.at(-1)?.name;
    const after = previous
      ? {
        dependsOn: [{
          step: previous,
          condition: previous === "call-child" && allowFailure
            ? TriggerCondition.completed()
            : TriggerCondition.succeeded(),
        }],
      }
      : {};
    if (stage === "child") {
      steps.push(Step.create({
        name: "call-child",
        task: StepTask.workflow(childName),
        allowFailure,
        ...after,
      }));
    } else if (stage === "activate") {
      steps.push(Step.create({
        name: "run-activate",
        task: StepTask.model("signalled", "activate"),
        ...after,
      }));
    } else {
      steps.push(Step.create({
        name: `wait-${stage}`,
        task: StepTask.waitForSignal(3600, SCHEMA, stage),
        ...after,
      }));
    }
  }
  return Workflow.create({
    name: `parent-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [Job.create({ name: "main", steps })],
  });
}

async function personSends(
  serve: Serve,
  workflow: Workflow,
  key: string,
): Promise<string> {
  const requestId = crypto.randomUUID();
  const result = await deliverAnswerAndContinue(
    serve.ctx,
    PERSON,
    { requestId, workflow: workflow.name, key, payload: { verdict: "ship" } },
    { principal: PERSON.principal },
    {
      answer: (each) =>
        emitSignalResponseAudit(
          serve.ctx,
          PERSON,
          requestId,
          workflow.name,
          each,
        ),
    },
  );
  return result.status;
}

const TRIGGER_STARTED = {
  initiatedBy: "service:lifecycle-trigger",
  runtimeTags: {
    [TRIGGER_CHAIN_TAG]: CHAIN.id,
    [TRIGGER_DEPTH_TAG]: String(CHAIN.depth),
  },
};

Deno.test({
  name:
    "signal sender: the parent's steps after a nested child a lifecycle signal woke carry its chain once the parent resumes",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = waitingChild();
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["child", "activate"]);
      const parentRunId = await startRun(repo, parent);
      assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: the parent's steps after a nested child that took a held lifecycle signal without suspending carry its chain",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = waitingChild({ acceptEarly: 600 });
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["child", "activate"]);
      const serve = serveOf(repo, [SIGNAL_GRANT]);
      assertEquals(await send(serve, child, "approved"), { outcome: "held" });

      const parentRunId = await startRun(repo, parent);
      assertEquals(await runStatus(repo, parent, parentRunId), "succeeded");
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: a person's signal a nested child takes clears the chain of a parent the trigger service started",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = waitingChild({ acceptEarly: 600 });
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["child", "activate"]);
      const serve = serveOf(repo, [SIGNAL_GRANT, PERSON_GRANT]);
      assertEquals(await personSends(serve, child, "approved"), "accepted");

      const parentRunId = await startRun(repo, parent, TRIGGER_STARTED);
      assertEquals(await runStatus(repo, parent, parentRunId), "succeeded");
      assertEquals(await recordedChain(repo), undefined);
    }),
});

Deno.test({
  name:
    "signal sender: a woken child that then fails still passes its chain to a parent that allows the failure",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      // deactivate from draft is refused, so the child fails after its wake
      const child = waitingChild({ method: "deactivate" });
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["child", "activate"], true);
      const parentRunId = await startRun(repo, parent);
      assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: a person's signal the parent takes after its child's lifecycle wake clears the chain",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = waitingChild();
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["child", "own", "activate"]);
      const parentRunId = await startRun(repo, parent);
      const serve = serveOf(repo, [SIGNAL_GRANT, PERSON_GRANT]);

      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });
      await waitFor(
        async () =>
          (await repo.ctx.repoContext.workflowRunRepo.findById(
            createWorkflowId(parent.id),
            createWorkflowRunId(parentRunId),
          ))?.getJob("main")?.getStep("wait-own")?.isSignalWait === true,
        "the parent waits on its own signal",
      );
      await serve.registry.get(parentRunId)?.completion;

      assertEquals(await personSends(serve, parent, "own"), "delivered");
      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), undefined);
    }),
});

Deno.test({
  name:
    "signal sender: a lifecycle wake of the child after a person's signal to the parent carries the child's chain",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = waitingChild();
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentInOrder(child.name, ["own", "child", "activate"]);
      const parentRunId = await startRun(repo, parent);
      const serve = serveOf(repo, [SIGNAL_GRANT, PERSON_GRANT]);

      assertEquals(await personSends(serve, parent, "own"), "delivered");
      await waitFor(
        async () =>
          (await repo.ctx.repoContext.workflowRunRepo.findById(
            createWorkflowId(parent.id),
            createWorkflowRunId(parentRunId),
          ))?.getJob("main")?.getStep("call-child")?.isNestedWait === true,
        "the parent waits on its child",
      );
      await serve.registry.get(parentRunId)?.completion;

      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });
      await finished(repo, serve, parent, parentRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

Deno.test({
  name:
    "signal sender: a lifecycle signal that wakes a grandchild carries its chain to the top parent's later steps",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const grandchild = waitingChild();
      await repo.ctx.repoContext.workflowRepo.save(grandchild);
      const middle = parentOf(grandchild.name);
      await repo.ctx.repoContext.workflowRepo.save(middle);
      const top = parentInOrder(middle.name, ["child", "activate"]);
      const topRunId = await startRun(repo, top);
      assertEquals(await runStatus(repo, top, topRunId), "suspended");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      assertEquals(await send(serve, grandchild, "approved"), {
        outcome: "accepted",
      });

      await finished(repo, serve, top, topRunId);
      assertEquals(await recordedChain(repo), CHAIN);
    }),
});

function parentWaitingOnChildAndSignal(childName: string): Workflow {
  return Workflow.create({
    name: `parent-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "call-child",
          task: StepTask.workflow(childName),
        }),
        Step.create({
          name: "wait-own",
          task: StepTask.waitForSignal(3600, SCHEMA, "own"),
        }),
      ],
    })],
  });
}

for (const childFirst of [true, false]) {
  Deno.test({
    name: childFirst
      ? "signal sender: a parent whose nested run finished first is continued by the signal for its own wait"
      : "signal sender: a parent signalled first is continued when its nested run then finishes",
    ...opts,
    fn: () =>
      withRepo(async (repo) => {
        const child = signalledWorkflow([{
          key: "approved",
          method: "activate",
        }]);
        await repo.ctx.repoContext.workflowRepo.save(child);
        const parent = parentWaitingOnChildAndSignal(child.name);
        const parentRunId = await startRun(repo, parent);
        assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
        const childRun = await repo.ctx.repoContext.workflowRunRepo
          .findLatestByWorkflowId(createWorkflowId(child.id));
        assert(childRun, "the child started");
        const serve = serveOf(repo, [SIGNAL_GRANT]);

        if (childFirst) {
          assertEquals(await send(serve, child, "approved"), {
            outcome: "accepted",
          });
          await finished(repo, serve, child, childRun.id);
          assertEquals(
            await runStatus(repo, parent, parentRunId),
            "suspended",
          );
          assertEquals(await send(serve, parent, "own"), {
            outcome: "accepted",
          });
        } else {
          assertEquals(await send(serve, parent, "own"), {
            outcome: "accepted",
          });
          assertEquals(
            await runStatus(repo, parent, parentRunId),
            "suspended",
          );
          assertEquals(await send(serve, child, "approved"), {
            outcome: "accepted",
          });
        }

        await finished(repo, serve, parent, parentRunId);
        assert(
          serve.audit.some((event) =>
            event.action === "workflow.auto_resume" &&
            (event.detail ?? "").includes(`run=${parentRunId}`)
          ),
          "the parent's continuation is audited",
        );
      }),
  });
}

Deno.test({
  name:
    "signal sender: a parent whose finished nested run has no record here stays suspended, and serve audits why",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const child = signalledWorkflow([{
        key: "approved",
        method: "activate",
      }]);
      await repo.ctx.repoContext.workflowRepo.save(child);
      const parent = parentWaitingOnChildAndSignal(child.name);
      const parentRunId = await startRun(repo, parent);
      const runRepo = repo.ctx.repoContext.workflowRunRepo;
      const childRun = await runRepo.findLatestByWorkflowId(
        createWorkflowId(child.id),
      );
      assert(childRun, "the child started");
      const serve = serveOf(repo, [SIGNAL_GRANT]);
      assertEquals(await send(serve, child, "approved"), {
        outcome: "accepted",
      });
      await finished(repo, serve, child, childRun.id);

      const record = runRepo.getPath(
        createWorkflowId(child.id),
        createWorkflowRunId(childRun.id),
      );
      await Deno.rename(record, `${record}.aside`);
      assertEquals(await send(serve, parent, "own"), {
        outcome: "accepted",
      });

      await waitFor(
        () =>
          serve.audit.some((event) =>
            event.action === "workflow.auto_resume_skipped" &&
            (event.detail ?? "").includes(`run=${parentRunId}`) &&
            (event.detail ?? "").includes("reason=nested_run_unread")
          ),
        "the parent's skip is audited",
      );
      assertEquals(await runStatus(repo, parent, parentRunId), "suspended");
    }),
});

Deno.test({
  name:
    "signal sender: a scoped signal wakes the run waiting for that value and no other, and a declaration it does not fit refuses it",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = signalledWorkflow(
        [{ key: "approved", method: "activate" }],
        undefined,
        "change",
      );
      const start = (change: string) =>
        startRun(repo, workflow, {
          initiatedBy: "user:alice",
          inputs: { change },
        });
      const one = await start("CHG-1");
      const two = await start("CHG-2");
      const serve = serveOf(repo, [SIGNAL_GRANT]);

      const unscoped = await send(serve, workflow, "approved");
      assertEquals(unscoped.outcome, "refused");
      assertEquals(
        await send(serve, workflow, "approved", { scope: "CHG-2" }),
        { outcome: "accepted" },
      );
      await finished(repo, serve, workflow, two);
      assertEquals(await runStatus(repo, workflow, one), "suspended");
    }),
});

Deno.test({
  name:
    "signal sender: a started run is told apart as only launched until it is recorded",
  ...opts,
  fn: () =>
    withRepo(async (repo) => {
      const workflow = Workflow.create({
        name: `triggered-${crypto.randomUUID().slice(0, 8)}`,
        autoResume: false,
        trigger: { signal: { key: "opened" } },
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "wait",
            task: StepTask.waitForSignal(3600, SCHEMA, "approved"),
          })],
        })],
      });
      const { workflowRepo, workflowRunRepo } = repo.ctx.repoContext;
      await workflowRepo.save(workflow);
      const serve = serveOf(repo, [SIGNAL_GRANT]);
      const save = workflowRunRepo.save.bind(workflowRunRepo);
      const gate = Promise.withResolvers<void>();
      workflowRunRepo.save = async (workflowId, run, options) => {
        await gate.promise;
        return await save(workflowId, run, options);
      };
      const again = { idempotencyKey: "event-1" };
      assertEquals(await send(serve, workflow, "opened", again), {
        outcome: "started",
        recorded: false,
      });
      assertEquals(await send(serve, workflow, "opened", again), {
        outcome: "duplicate",
        recorded: false,
      });

      gate.resolve();
      await waitFor(
        () => serve.registry.list().length === 0,
        "the run suspends at its wait",
      );
      assertEquals(await send(serve, workflow, "opened", again), {
        outcome: "duplicate",
        recorded: true,
      });
    }),
});
