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
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import { integrationClient } from "../src/domain/access/client.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import { RunningAgents } from "../src/domain/agents/running_agents.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { AsCaller } from "../src/domain/models/caller_access.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runOutsideAmbientContext } from "../src/infrastructure/runtime/ambient_context.ts";
import { runAsLocalCaller } from "../src/cli/local_caller_access.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import "../src/domain/models/models.ts";
import { runCallerAccess } from "../src/serve/agent/caller_access.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { handleHttpActionRequest } from "../src/serve/http_action_route.ts";
import type { HttpCaller } from "../src/serve/http_caller_auth.ts";
import { SERVE_ACTION_PATH } from "../src/serve/protocol.ts";
import {
  dispatchServeRequest,
  type ServerRequestType,
} from "../src/serve/request_dispatch.ts";
import type { ServerTokenAuthResult } from "../src/serve/token_auth.ts";
import {
  CALLER,
  createServeCtx,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const FORGED = { client: "direct:cli" };
const GRANTS = (["workflow", "model", "data"] as const).flatMap((kind) =>
  ([["user", "caller"], ["service", "nightly"]] as const).map((
    [subject, name],
  ) =>
    grant({
      subject: { kind: subject, name },
      actions: ["read", "write", "run", "approve", "signal"],
      resource: { kind, pattern: "*" },
    })
  )
);
const WIDE = Ceiling.parse({
  version: 1,
  ceiling: ["workflow:*", "model:*"].map((resource) => ({
    actions: ["read", "run"],
    resource,
  })),
});
/** so that an integration's run starts, and is not merely refused */
const ACTING = {
  integrations: { standingOf: () => ({ kind: "active", ceiling: WIDE }) },
  delegations: {
    standingOf: () => ({ kind: "standing", ceiling: WIDE }),
    recordOf: (id: string) => ({ integrationId: id }),
  },
} as unknown as Parameters<typeof createServeCtx>[2];
const LOOK = { modelIdOrName: "seer", methodName: "look" };

type Sent = Parameters<typeof sendRequest>[3] & { principal?: Principal };

interface Fixture {
  readonly repo: ServeRepo;
  /** what each run of `look` saw, in order, as JSON; null is absent */
  readonly seen: unknown[];
  readonly ctx: (
    options?: Parameters<typeof createServeCtx>[2],
  ) => ConnectionContext;
  send(
    ctx: ConnectionContext,
    type: string,
    payload: Record<string, unknown>,
    options?: Sent,
  ): Promise<Frame[]>;
  save(name: string, steps: Step[], autoResume?: boolean): Promise<Workflow>;
}

const look = (name = "look", inputs?: Record<string, unknown>) =>
  Step.create({ name, task: StepTask.modelMethod("seer", "look", inputs) });
const gate = () =>
  Step.create({ name: "gate", task: StepTask.manualApproval("Go on?") });

function inSequence(steps: Step[]): Job[] {
  return steps.map((step, index) =>
    Job.create({
      name: `job-${index}`,
      steps: [step],
      ...(index > 0
        ? {
          dependsOn: [{
            job: `job-${index - 1}`,
            condition: TriggerCondition.succeeded(),
          }],
        }
        : {}),
    })
  );
}

async function withSeerIn(
  fn: (fixture: Fixture) => Promise<void>,
  act: (asCaller: AsCaller) => Promise<unknown> = () => Promise.resolve(),
): Promise<void> {
  const type = ModelType.create(
    `test/seer-${crypto.randomUUID().slice(0, 8)}`,
  );
  const seen: unknown[] = [];
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}).loose(),
    methods: {
      look: {
        description: "keeps what serve said of who started it",
        kind: "read",
        arguments: z.object({
          initiatorChecked: z.unknown().optional(),
          say: z.string().optional(),
        }),
        execute: (_args: unknown, context: MethodContext) => {
          seen.push(context.initiatorChecked ?? null);
          return Promise.resolve({});
        },
      },
      nest: {
        description: "runs look on itself",
        kind: "read",
        arguments: z.object({}),
        execute: async (_args: unknown, context: MethodContext) => {
          seen.push(context.initiatorChecked ?? null);
          const result = await context.runModel!(
            {
              definition: "seer-two",
              method: "look",
              arguments: { initiatorChecked: FORGED },
              initiatorChecked: FORGED,
            } as Parameters<NonNullable<MethodContext["runModel"]>>[0],
          );
          assert(result.ok, JSON.stringify(result));
          return {};
        },
      },
      act: {
        description: "acts as its caller",
        kind: "read",
        arguments: z.object({}),
        execute: async (_args: unknown, context: MethodContext) => {
          await act(
            await context.asCaller!({
              ceiling: [{ actions: ["read", "run"], resource: "model:*" }],
            }),
          );
          return {};
        },
      },
    },
  });
  try {
    await withServeRepo(async (repo) => {
      for (const name of ["seer", "seer-two"]) {
        await repo.repoContext.definitionRepo.save(
          type,
          Definition.create({ name }),
        );
      }
      await fn({
        repo,
        seen,
        ctx: (options) => {
          const agents = new RunningAgents();
          const ctx = createServeCtx(repo, GRANTS, {
            agents,
            ...ACTING,
            ...options,
          });
          ctx.runningAgents = agents;
          ctx.runCallerAccess = runCallerAccess(ctx);
          return ctx;
        },
        send: (ctx, type, payload, { principal = CALLER, ...options } = {}) =>
          sendRequest(
            ctx,
            { type, id: crypto.randomUUID(), payload } as Parameters<
              typeof sendRequest
            >[1],
            principal,
            { timeoutMs: 60_000, ...options },
          ),
        save: async (name, steps, autoResume) => {
          const existing = await repo.repoContext.workflowRepo.findByName(name);
          const workflow = Workflow.create({
            ...(existing ? { id: existing.id } : {}),
            name,
            autoResume,
            jobs: inSequence(steps),
          });
          await repo.repoContext.workflowRepo.save(workflow);
          return workflow;
        },
      });
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
}

function seerTest(
  name: string,
  fn: (fixture: Fixture) => Promise<void>,
  act?: (asCaller: AsCaller) => Promise<unknown>,
): void {
  Deno.test({
    name: `initiatorChecked: ${name}`,
    // a detached run's registry entry outlives the request that started it
    sanitizeOps: false,
    sanitizeResources: false,
    // from a clean context, as serve starts a request
    fn: () => runOutsideAmbientContext(() => withSeerIn(fn, act)),
  });
}

/** a detached run still writes to its repository after its reply */
const ended = (ctx: ConnectionContext) =>
  waitFor(() => ctx.activeRunRegistry!.size === 0, "the detached run ended");

/** a failed method or step ends its request as done, and only its event tells */
const noError = (frames: Frame[]) =>
  assertEquals(
    /"kind":"(error|step_failed)"|"type":"error"/.test(JSON.stringify(frames)),
    false,
    JSON.stringify(frames),
  );

for (const detached of [false, true]) {
  const how = detached ? "detached" : "attached";

  seerTest(
    `${how} runs a person starts have it, with the token's client`,
    async ({ ctx, send, save, seen }) => {
      await save("plain", [look(), look("again")]);
      const serve = ctx({ detached });
      for (const client of ["direct:cli", "direct:dashboard", undefined]) {
        noError(await send(serve, "model.method.run", LOOK, { client }));
        noError(
          await send(serve, "workflow.run", { workflowIdOrName: "plain" }, {
            client,
          }),
        );
        const expected = { client: client ?? "direct:" };
        assertEquals(seen.splice(0), [expected, expected, expected]);
      }
      noError(
        await send(serve, "model.method.run", {
          ...LOOK,
          lastEvaluated: false,
        }),
      );
      assertEquals(seen.splice(0), [{ client: "direct:" }]);
    },
  );

  seerTest(
    `${how} runs that somebody else started or prepared go without it`,
    async ({ ctx, send, save, seen }) => {
      await save("plain", [look()]);
      const serve = ctx({ detached });
      const start = async (extra: Record<string, unknown>, options?: Sent) => {
        noError(
          await send(serve, "model.method.run", { ...LOOK, ...extra }, options),
        );
        noError(
          await send(serve, "workflow.run", {
            workflowIdOrName: "plain",
            ...extra,
          }, options),
        );
        return seen.splice(0);
      };
      const absent = [null, null];
      // evaluated first, so that there is something cached to run
      assertEquals((await start({})).length, 2);
      assertEquals(await start({ lastEvaluated: true }), absent);
      assertEquals(
        await start({ runtimeTags: { "swamp.app": "@acme/app" } }),
        absent,
      );
      assertEquals(await start({ lockHolderTokens: "t1" }), absent);
      assertEquals(await start({}, { client: "integration:ops" }), absent);
      const principal: Principal = { kind: "service", id: "nightly" };
      assertEquals(await start({}, { principal }), absent);
    },
  );
}

seerTest(
  "a serve without sign-in never sets it",
  async ({ repo, send, seen }) => {
    const serve = createServeCtx(repo);
    noError(await send(serve, "model.method.run", LOOK));
    assertEquals(seen, [null]);
  },
);

seerTest("a client cannot send it", async ({ repo, ctx, send, save, seen }) => {
  await save("plain", [look("look", { initiatorChecked: FORGED })]);
  const payload = {
    initiatorChecked: FORGED,
    inputs: { initiatorChecked: FORGED },
  };
  const tags = { initiatorChecked: "direct:cli" };
  // an app's tag keeps the true value out, so only a forged one could show
  const app = { "swamp.app": "@acme/app" };
  const serve = ctx();
  noError(
    await send(serve, "model.method.run", {
      ...LOOK,
      ...payload,
      runtimeTags: { ...tags, ...app },
    }),
  );
  await send(serve, "workflow.run", {
    workflowIdOrName: "plain",
    ...payload,
    runtimeTags: { ...tags, ...app },
  });
  const open = createServeCtx(repo);
  await send(open, "model.method.run", { ...LOOK, ...payload });
  assertEquals(seen, [null, null, null]);
});

seerTest(
  "what a run starts goes without it",
  async ({ ctx, send, save, seen }) => {
    await save("child", [look()]);
    await save("parent", [
      look("first"),
      Step.create({ name: "child", task: StepTask.workflow("child") }),
      look("last"),
    ]);
    const serve = ctx();
    const checked = { client: "direct:" };
    noError(
      await send(serve, "workflow.run", { workflowIdOrName: "parent" }),
    );
    assertEquals(seen.splice(0), [checked, null, checked]);
    noError(
      await send(serve, "model.method.run", {
        modelIdOrName: "seer",
        methodName: "nest",
      }),
    );
    assertEquals(seen.splice(0), [checked, null]);
  },
);

seerTest(
  "a resumed run goes without it, also when its starter resumes it",
  async ({ ctx, send, save, seen }) => {
    await save("gated", [look("first"), gate(), look("after")]);
    for (const detached of [false, true]) {
      const serve = ctx({ detached });
      noError(await send(serve, "workflow.run", { workflowIdOrName: "gated" }));
      assertEquals(seen.splice(0), [{ client: "direct:" }]);
      noError(
        await send(serve, "workflow.approve", {
          workflowIdOrName: "gated",
          stepName: "gate",
        }),
      );
      noError(
        await send(serve, "workflow.resume", { workflowIdOrName: "gated" }),
      );
      assertEquals(seen.splice(0), [null]);
    }
  },
);

seerTest(
  "a run that serve resumes after an approval goes without it",
  async ({ ctx, send, save, seen }) => {
    await save("auto", [look("first"), gate(), look("after")], true);
    const serve = ctx({ detached: true });
    noError(await send(serve, "workflow.run", { workflowIdOrName: "auto" }));
    noError(
      await send(serve, "workflow.approve", {
        workflowIdOrName: "auto",
        stepName: "gate",
      }),
    );
    await waitFor(() => seen.length === 2, "the resumed step ran");
    await ended(serve);
    assertEquals(seen, [{ client: "direct:" }, null]);
  },
);

seerTest(
  "a step edited while the run waits does not run as checked",
  async ({ ctx, send, save, seen }) => {
    await save("edited", [look("first"), gate(), look("after", { say: "no" })]);
    const serve = ctx();
    noError(await send(serve, "workflow.run", { workflowIdOrName: "edited" }));
    await save("edited", [
      look("first"),
      gate(),
      look("after", { say: "yes" }),
    ]);
    noError(
      await send(serve, "workflow.approve", {
        workflowIdOrName: "edited",
        stepName: "gate",
      }),
    );
    noError(
      await send(serve, "workflow.resume", { workflowIdOrName: "edited" }),
    );
    assertEquals(seen, [{ client: "direct:" }, null]);
  },
);

function httpCaller(agent?: string): HttpCaller {
  return {
    principal: "user:caller",
    access: {
      principal: CALLER,
      collectives: [],
      groups: [],
      sourceIp: "127.0.0.1",
      client: "direct:cli",
      agent,
    },
  };
}

seerTest(
  "a request serve sends for a person, as /mcp does, goes without it on that person's own token",
  async ({ ctx, seen }) => {
    const serve = ctx({ detached: true });
    const reply = await dispatchServeRequest(
      { ctx: serve },
      {
        sourceIp: "127.0.0.1",
        signal: new AbortController().signal,
        writes: true,
      },
      httpCaller(),
      "model.method.run" as ServerRequestType,
      LOOK,
    );
    assert(reply.ok, JSON.stringify(reply));
    await ended(serve);
    assertEquals(seen, [null]);
  },
);

seerTest(
  "the HTTP action route sets it for a person and not for what acts for one",
  async ({ ctx, save, seen }) => {
    await save("plain", [look()]);
    const serve = ctx({ detached: true });
    const tokens: Record<
      string,
      Partial<Extract<ServerTokenAuthResult, { ok: true }>>
    > = {
      own: { client: "direct:token" },
      integration: { client: integrationClient("ops") },
      delegated: { client: integrationClient("ops"), delegation: "ops" },
      delegation: { client: "direct:cli", delegation: "ops" },
      malformed: { client: "direct:unheard-of" },
    };
    for (const name of Object.keys(tokens)) {
      const response = await handleHttpActionRequest(
        new Request(`http://127.0.0.1${SERVE_ACTION_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${name}`,
          },
          body: JSON.stringify({
            type: "workflow.run",
            payload: {
              workflowIdOrName: "plain",
              idempotencyKey: crypto.randomUUID(),
              inputs: { initiatorChecked: FORGED },
              runtimeTags: { initiatorChecked: "direct:cli" },
            },
          }),
        }),
        "127.0.0.1",
        {
          ctx: serve,
          authenticate: (token) =>
            Promise.resolve({
              ok: true,
              principalId: "user:caller",
              collectives: [],
              groups: [],
              tokenName: token,
              tokenCreatedAt: "2026-11-01T00:00:00.000Z",
              ...tokens[token],
            } as ServerTokenAuthResult),
        },
      );
      const body = await response.text();
      // a client and delegation that do not belong together start nothing at all
      if (["integration", "delegation", "malformed"].includes(name)) {
        assertEquals(response.status, 403, `${name}: ${body}`);
        continue;
      }
      assert(response.ok, `${name}: ${body}`);
      await ended(serve);
      assertEquals(
        seen.splice(0),
        [name === "own" ? { client: "direct:token" } : null],
        name,
      );
    }
  },
);

const actAsCaller = async (asCaller: AsCaller) => {
  const ran = await asCaller.runModel({ definition: "seer", method: "look" });
  assert(ran.ok, JSON.stringify(ran));
  // no agent may ask for a run; if that changes, this must be looked at again
  const refused = await asCaller.request("model.method.run", LOOK);
  assert(
    !refused.ok && refused.code === "not_offered",
    JSON.stringify(refused),
  );
};

seerTest(
  "a method that acts as its caller starts runs without it",
  async ({ ctx, send, seen }) => {
    noError(
      await send(ctx(), "model.method.run", {
        modelIdOrName: "seer",
        methodName: "act",
      }),
    );
    assertEquals(seen, [null]);
  },
  actAsCaller,
);

seerTest(
  "a local run never has it, nor what it starts as its caller",
  async ({ repo, seen }) => {
    const deps = await createModelMethodRunDeps(repo.repoDir, repo.repoContext);
    for (const methodName of ["look", "act"]) {
      await runAsLocalCaller(repo, async () => {
        for await (
          const event of modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: "seer",
            methodName,
            inputs: {},
            lastEvaluated: false,
            initiatedBy: "user:caller",
          })
        ) {
          if (event.kind === "error") throw new Error(event.error.message);
        }
      });
    }
    assert(seen.length >= 2);
    for (const value of seen) assertEquals(value, null);
  },
  actAsCaller,
);
