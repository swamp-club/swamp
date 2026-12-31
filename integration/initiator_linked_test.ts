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

import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { IntegrationDirectory } from "../src/domain/access/integration_directory.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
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
import { authenticateDelegatedToken } from "../src/serve/delegated_token_auth.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { handleHttpActionRequest } from "../src/serve/http_action_route.ts";
import { SERVE_ACTION_PATH } from "../src/serve/protocol.ts";
import {
  dispatchServeRequest,
  type ServerRequestType,
} from "../src/serve/request_dispatch.ts";
import {
  type Rig,
  startAndConsent,
  withRig,
} from "./delegation_link_harness.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  sendRequest,
} from "./serve_request_harness.ts";

await initializeLogging({});

const FORGED = { app: "forged", link: "forged", consentedAt: "forged" };
/** the app may run the workflow, and one method on its own */
const CEILING = Ceiling.parse({
  version: 1,
  ceiling: [
    { actions: ["read", "run"], resource: "workflow:deploy" },
    { actions: ["read", "run"], resource: "model:seer" },
  ],
});
const PERSON = { kind: "user", id: "person-1" } as const;

interface Seen {
  readonly by: string | undefined;
  readonly checked: unknown;
  readonly linked: unknown;
}

interface Fixture {
  readonly rig: Rig;
  readonly seen: Seen[];
  readonly ctx: ConnectionContext;
  readonly access: string;
  /** what a run that the app started must see */
  readonly linked: Seen;
  save(name: string, steps: Step[]): Promise<void>;
  /** sends one action as the app does, with the person's delegated token */
  act(
    type: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  start(inputs?: Record<string, unknown>): Promise<string>;
}

const look = (name: string, methodName = "look") =>
  Step.create({ name, task: StepTask.modelMethod("seer", methodName) });

function linkedTest(name: string, fn: (it: Fixture) => Promise<void>): void {
  Deno.test({
    name: `initiatorLinked: ${name}`,
    // a detached run's registry entry outlives the request that started it
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () => runOutsideAmbientContext(() => withLinkedApp(fn)),
  });
}

async function withLinkedApp(
  fn: (it: Fixture) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `test/seer-${crypto.randomUUID().slice(0, 8)}`,
  );
  const seen: Seen[] = [];
  const see = (context: MethodContext) =>
    seen.push({
      by: context.initiatedBy,
      checked: context.initiatorChecked,
      linked: context.initiatorLinked,
    });
  const none = z.object({});
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}).loose(),
    methods: {
      look: {
        description: "keeps what serve said of who started it",
        kind: "read",
        arguments: none,
        execute: (_args: unknown, context: MethodContext) => {
          see(context);
          return Promise.resolve({});
        },
      },
      nest: {
        description: "runs look on another one",
        kind: "read",
        arguments: none,
        execute: async (_args: unknown, context: MethodContext) => {
          see(context);
          const result = await context.runModel!(
            {
              definition: "seer-two",
              method: "look",
              initiatorLinked: FORGED,
            } as Parameters<NonNullable<MethodContext["runModel"]>>[0],
          );
          assert(result.ok, JSON.stringify(result));
          return {};
        },
      },
    },
  });
  try {
    await withRig(async (rig) => {
      const { repoContext } = rig.repo;
      for (const name of ["seer", "seer-two"]) {
        await repoContext.definitionRepo.save(
          type,
          Definition.create({ name }),
        );
      }
      const { pendingId, redeemSecret } = await startAndConsent(rig, CEILING);
      const redeemed = await rig.post("redeem", { pendingId, redeemSecret });
      assertEquals(redeemed.status, 200, JSON.stringify(redeemed.body));
      const access = redeemed.body.accessToken as string;
      const ctx = createServeCtx(
        rig.repo,
        (["workflow", "model"] as const).map((kind) =>
          grant({
            subject: { kind: "user", name: PERSON.id },
            actions: ["read", "run", "approve"],
            resource: { kind, pattern: "*" },
          })
        ),
        {
          integrations: rig.integrations,
          delegations: rig.directory,
          authMode: "oauth",
          detached: true,
        },
      );
      ctx.delegationDirectory = rig.directory;
      ctx.integrationDirectory = rig.integrations as IntegrationDirectory;
      const act: Fixture["act"] = async (type, payload) => {
        const response = await handleHttpActionRequest(
          new Request(`http://127.0.0.1${SERVE_ACTION_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${access}`,
            },
            body: JSON.stringify({ type, payload }),
          }),
          "127.0.0.1",
          {
            ctx,
            authenticate: (token) =>
              authenticateDelegatedToken(token, rig.directory),
          },
        );
        const body = await response.json();
        // the run goes on after the reply
        await waitFor(() => ctx.activeRunRegistry!.size === 0, "the run ended");
        return { status: response.status, body };
      };
      const record = rig.directory.recordOf(pendingId);
      await fn({
        rig,
        seen,
        ctx,
        access,
        linked: {
          by: "user:person-1",
          checked: undefined,
          linked: {
            app: "slack-bot",
            link: pendingId,
            consentedAt: record!.consentedAt,
          },
        },
        save: async (name, steps) => {
          const { workflowRepo } = repoContext;
          const existing = await workflowRepo.findByName(name);
          await workflowRepo.save(Workflow.create({
            ...(existing ? { id: existing.id } : {}),
            name,
            jobs: steps.map((step, index) =>
              Job.create({
                name: `job-${index}`,
                steps: [step],
                ...(index > 0 && {
                  dependsOn: [{
                    job: `job-${index - 1}`,
                    condition: TriggerCondition.succeeded(),
                  }],
                }),
              })
            ),
          }));
        },
        act,
        start: async (inputs) => {
          const { status, body } = await act("workflow.run", {
            workflowIdOrName: "deploy",
            idempotencyKey: crypto.randomUUID(),
            ...(inputs ? { inputs } : {}),
          });
          assertEquals(status, 202, JSON.stringify(body));
          return (body.data as { runId: string }).runId;
        },
      });
    }, { ceiling: CEILING });
  } finally {
    modelRegistry.invalidateType(type);
  }
}

const unlinked = (by = "user:person-1"): Seen => ({
  by,
  checked: undefined,
  linked: undefined,
});

linkedTest(
  "a run that an app starts for a person says which app and link, and is not checked",
  async ({ save, start, seen, linked }) => {
    await save("deploy", [look("first"), look("again")]);
    await start();
    assertEquals(seen, [linked, linked]);
  },
);

for (const detached of [true, false]) {
  linkedTest(
    `a method that an app runs on its own has it, ${
      detached ? "with" : "without"
    } a registry of runs`,
    async ({ ctx, seen, linked }) => {
      const frames = await sendRequest(
        detached ? ctx : { ...ctx, activeRunRegistry: undefined },
        {
          type: "model.method.run",
          id: "direct",
          payload: { modelIdOrName: "seer", methodName: "look", inputs: {} },
        },
        PERSON,
        {
          client: "integration:slack-bot",
          delegation: (linked.linked as { link: string }).link,
          timeoutMs: 60_000,
        },
      );
      assertEquals(errorFrame(frames), undefined);
      assertEquals(seen, [linked]);
    },
  );
}

linkedTest(
  "nobody can send it",
  async ({ save, act, start, seen, linked }) => {
    await save("deploy", [look("first")]);
    await start({ initiatorLinked: FORGED });
    assertEquals(seen.splice(0), [linked]);
    const refused = await act("workflow.run", {
      workflowIdOrName: "deploy",
      idempotencyKey: crypto.randomUUID(),
      initiatorLinked: FORGED,
    });
    assertEquals(refused.status, 400, JSON.stringify(refused.body));
    assertEquals(seen, []);
  },
);

linkedTest(
  "a person's own run beside the link is checked and not linked",
  async ({ save, ctx, seen }) => {
    await save("deploy", [look("first")]);
    await sendRequest(
      ctx,
      {
        type: "workflow.run",
        id: "own",
        payload: { workflowIdOrName: "deploy" },
      },
      PERSON,
      { client: "direct:cli", timeoutMs: 60_000 },
    );
    assertEquals(seen, [{ ...unlinked(), checked: { client: "direct:cli" } }]);
  },
);

linkedTest(
  "what such a run starts goes without it",
  async ({ save, start, seen, linked }) => {
    await save("child", [look("inner")]);
    await save("deploy", [
      Step.create({ name: "child", task: StepTask.workflow("child") }),
      look("nest", "nest"),
    ]);
    await start();
    assertEquals(seen.map((one) => one.linked), [
      undefined,
      linked.linked,
      undefined,
    ]);
    assert(seen.every((one) => one.checked === undefined));
  },
);

linkedTest(
  "a resumed run goes without it, also when the same app resumes it",
  async ({ save, start, act, ctx, seen, linked }) => {
    await save("deploy", [
      look("first"),
      Step.create({ name: "gate", task: StepTask.manualApproval("Go on?") }),
      look("after"),
    ]);
    const runId = await start();
    assertEquals(seen.splice(0), [linked]);
    await sendRequest(
      ctx,
      {
        type: "workflow.approve",
        id: "approve",
        payload: { workflowIdOrName: "deploy", stepName: "gate" },
      },
      PERSON,
      { client: "direct:cli", timeoutMs: 60_000 },
    );
    const resumed = await act("workflow.resume", {
      workflowIdOrName: "deploy",
      runId,
    });
    assertEquals(resumed.status, 202, JSON.stringify(resumed.body));
    assertEquals(seen, [unlinked()]);
  },
);

linkedTest(
  "a request that serve sends for the person goes without it",
  async ({ save, rig, ctx, access, seen }) => {
    await save("deploy", [look("first")]);
    const auth = await authenticateDelegatedToken(access, rig.directory);
    assert(auth.ok);
    const reply = await dispatchServeRequest(
      { ctx },
      {
        sourceIp: "127.0.0.1",
        signal: new AbortController().signal,
        writes: true,
      },
      {
        principal: auth.principalId,
        access: {
          principal: PERSON,
          collectives: [],
          groups: [],
          sourceIp: "127.0.0.1",
          client: auth.client,
          delegation: auth.delegation,
          agent: undefined,
        },
      },
      "workflow.run" as ServerRequestType,
      { workflowIdOrName: "deploy", idempotencyKey: "sent-by-serve" },
    );
    assert(reply.ok, JSON.stringify(reply));
    await waitFor(() => ctx.activeRunRegistry!.size === 0, "the run ended");
    assertEquals(seen, [unlinked()]);
  },
);

linkedTest(
  "an ended link or a revoked app starts nothing",
  async ({ save, act, rig, access, seen }) => {
    await save("deploy", [look("first")]);
    const run = () =>
      act("workflow.run", {
        workflowIdOrName: "deploy",
        idempotencyKey: crypto.randomUUID(),
      });
    rig.integrationState.revoked = true;
    assertEquals((await run()).status, 403);
    rig.integrationState.revoked = false;
    assertEquals((await rig.post("end", { token: access })).status, 200);
    assertEquals((await run()).status, 401);
    assertEquals(seen, []);
  },
);
