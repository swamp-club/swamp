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

import { runAsLocalCaller } from "../src/cli/local_caller_access.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { runCallerAccess } from "../src/serve/agent/caller_access.ts";
import {
  createRunVaultScope,
  resumeRunVaultScope,
  type RunPrincipalInputs,
  type RunVaultScopeContext,
  runVaultScopeContext,
  type ServeRunVaultScope,
} from "../src/serve/run_vault_access_policy.ts";
import {
  runGeneratorWithVaultAccess,
  runWithVaultAccess,
} from "../src/domain/vaults/run_vault_access.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import type { CeilingEntry } from "../src/domain/access/ceiling.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { RunningAgents } from "../src/domain/agents/running_agents.ts";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import { CATALOG_TOOLS } from "../src/serve/agent/request_catalog.ts";
import { toolArguments } from "../src/serve/agent/tool_schema.ts";
import type { AsCaller } from "../src/domain/models/caller_access.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runOutsideAmbientContext } from "../src/infrastructure/runtime/ambient_context.ts";
import "../src/domain/models/models.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { ServerToken } from "../src/domain/models/access/server_token_model.ts";
import { createVault, vaultRef } from "./serve_run_vault_scope_harness.ts";
import {
  createServeCtx,
  type Frame,
  grant,
  saveData,
  saveModel,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const EVERYTHING: CeilingEntry[] = [
  { actions: ["read", "run"], resource: "model:*" },
  { actions: ["read"], resource: "data:*" },
];

const may = (
  action: "read" | "run" | "admin",
  kind: "data" | "model" | "access",
  pattern: string,
) => grant({ actions: [action], resource: { kind, pattern } });

/** the same for the person who resumes a run that `caller` started */
const mayOther = (...[action, kind, pattern]: Parameters<typeof may>) =>
  grant({
    subject: { kind: "user", name: "other" },
    actions: [action],
    resource: { kind, pattern },
  });

const ADMIN = may("admin", "access", "*");
const ASK = may("run", "model", "asker");

type Act = (asCaller: AsCaller, context: MethodContext) => Promise<unknown>;
type Tool = (context: MethodContext) => Promise<unknown>;

interface Setup {
  readonly act: Act;
  readonly ceiling?: CeilingEntry[];
  readonly signal?: AbortSignal;
  readonly tool?: Tool;
}

interface Fixture {
  readonly repo: ServeRepo;
  readonly audit: AuditEvent[];
  readonly running: RunningAgents;
  ask(grants: Grant[] | undefined): Promise<Frame[]>;
  askLocally(): Promise<void>;
  /** as a schedule, a webhook or a resume does: a run held to a scope */
  askWithin(
    grants: Grant[],
    scopeOf: (ctx: RunVaultScopeContext) => ServeRunVaultScope | undefined,
  ): Promise<void>;
  /** as a step of a workflow that the caller runs */
  askInWorkflow(grants: Grant[]): Promise<Frame[]>;
}

async function withAskerIn(
  { act, ceiling = EVERYTHING, signal, tool = () => Promise.resolve() }: Setup,
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const asker = ModelType.create(`test/asker-${suffix}`);
  const helper = ModelType.create(`test/helper-${suffix}`);
  modelRegistry.register({
    type: asker,
    version: "2026.01.01.1",
    methods: {
      ask: {
        description: "acts as its caller",
        kind: "read",
        arguments: z.object({}),
        execute: async (_args: unknown, context: MethodContext) => {
          await act(await context.asCaller!({ ceiling, signal }), context);
          return {};
        },
      },
    },
  });
  modelRegistry.register({
    type: helper,
    version: "2026.01.01.1",
    globalArguments: z.object({ address: z.string().default("theirs") }),
    methods: {
      look: {
        description: "a tool",
        kind: "read",
        arguments: z.object({}),
        execute: async (_args: unknown, context: MethodContext) => {
          await tool(context);
          return {};
        },
      },
    },
  });
  try {
    await withServeRepo(async (repo) => {
      const { definitionRepo } = repo.repoContext;
      await definitionRepo.save(asker, Definition.create({ name: "asker" }));
      await definitionRepo.save(helper, Definition.create({ name: "tool" }));
      const running = new RunningAgents();
      const audit: AuditEvent[] = [];
      const serve = (grants: Grant[] | undefined) => {
        const ctx = createServeCtx(repo, grants, { agents: running });
        ctx.runningAgents = running;
        ctx.auditEmitter = {
          emit: (event: AuditEvent) => audit.push(event),
        } as unknown as AuditEmitter;
        ctx.runCallerAccess = runCallerAccess(ctx);
        return ctx;
      };
      const send = (
        grants: Grant[] | undefined,
        type: string,
        payload: Record<string, unknown>,
      ) =>
        sendRequest(
          serve(grants),
          { type, id: crypto.randomUUID(), payload } as Parameters<
            typeof sendRequest
          >[1],
          undefined,
          { timeoutMs: 60_000 },
        );
      const direct = async () => {
        const deps = await createModelMethodRunDeps(
          repo.repoDir,
          repo.repoContext,
        );
        return () =>
          modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: "asker",
            methodName: "ask",
            inputs: {},
            lastEvaluated: false,
          });
      };
      const finish = async (events: ReturnType<typeof modelMethodRun>) => {
        for await (const event of events) {
          if (event.kind === "error") throw new Error(event.error.message);
        }
      };
      await fn({
        repo,
        audit,
        running,
        askLocally: async () => {
          const run = await direct();
          await runAsLocalCaller(repo, () => finish(run()));
        },
        askWithin: async (grants, scopeOf) => {
          const scope = scopeOf(runVaultScopeContext(serve(grants)));
          const run = await direct();
          await finish(runGeneratorWithVaultAccess(scope?.access, run));
        },
        askInWorkflow: async (grants) => {
          await repo.repoContext.workflowRepo.save(Workflow.create({
            name: "nightly",
            jobs: [
              Job.create({
                name: "main",
                steps: [
                  Step.create({
                    name: "ask",
                    task: StepTask.modelMethod("asker", "ask"),
                  }),
                ],
              }),
            ],
          }));
          return await send(grants, "workflow.run", {
            workflowIdOrName: "nightly",
          });
        },
        ask: (grants) =>
          send(grants, "model.method.run", {
            modelIdOrName: "asker",
            methodName: "ask",
          }),
      });
    });
  } finally {
    modelRegistry.invalidateType(asker);
    modelRegistry.invalidateType(helper);
  }
}

/** from a clean context, as serve starts a request: an import can leave one behind */
function withAsker(...args: Parameters<typeof withAskerIn>): Promise<void> {
  return runOutsideAmbientContext(() => withAskerIn(...args));
}

const INHERITED = ["constructor", "__proto__", "toString", "hasOwnProperty"];

const RUN_TOOL = { definition: "tool", method: "look" };
const DEFINITION_AND_TYPE = {
  ...RUN_TOOL,
  modelType: "command/shell",
  name: "new",
  method: "execute",
  arguments: { run: "true" },
};
const ALL = 'name != ""';
const text = (value: unknown) => JSON.stringify(value) ?? "";

async function saveTwo(repo: ServeRepo): Promise<void> {
  await saveData(repo, await saveModel(repo, "open-one"), "open-item");
  await saveData(repo, await saveModel(repo, "closed-one"), "closed-item");
}

Deno.test("asCaller: a request and a tool's reads show what the caller may read, and no more", async () => {
  const seen: Record<string, string> = {};
  const messages: string[] = [];
  await withAsker({
    act: async (asCaller) => {
      seen.request = text(
        await asCaller.request("data.query", { predicate: ALL }),
      );
      const ran = await asCaller.runModel(RUN_TOOL);
      assert(ran.ok, text(ran));
    },
    tool: async (context) => {
      seen.query = text(await context.queryData!(ALL));
      seen.projected = text(await context.queryData!(ALL, "name"));
      seen.named = text(await context.readModelData!("open-one"));
      await context.readModelData!("closed-one").catch((error: Error) =>
        messages.push(error.message)
      );
    },
  }, async ({ repo, ask }) => {
    await saveTwo(repo);
    await ask([
      ASK,
      may("run", "model", "tool"),
      may("read", "data", "open-*"),
    ]);
    for (const [how, found] of Object.entries(seen)) {
      assertStringIncludes(found, "open-item", how);
      assert(!found.includes("closed-item"), `${how}: ${found}`);
    }
    assertEquals(Object.keys(seen).length, 4);
    assertStringIncludes(messages.join(), "closed-one is not allowed");
  });
});

Deno.test("asCaller: an admin's reads stop at the ceiling", async () => {
  let found = "";
  await withAsker({
    ceiling: [{ actions: ["read"], resource: "data:open-*" }],
    act: async (asCaller) => {
      found = text(await asCaller.request("data.query", { predicate: ALL }));
    },
  }, async ({ repo, ask }) => {
    await saveTwo(repo);
    await ask([ADMIN]);
    assertStringIncludes(found, "open-item");
    assert(!found.includes("closed-item"), found);
  });
});

Deno.test("asCaller: a tool runs only where the caller may run it and the ceiling names it", async () => {
  const cases: [string, Grant[], CeilingEntry[], boolean][] = [
    ["granted", [ASK, may("run", "model", "tool")], EVERYTHING, true],
    ["an admin", [ADMIN], EVERYTHING, true],
    ["not granted", [ASK], EVERYTHING, false],
    ["above the ceiling", [ADMIN], [
      { actions: ["read"], resource: "model:*" },
    ], false],
  ];
  for (const [name, grants, ceiling, runs] of cases) {
    let toolRan = false;
    let ok: boolean | undefined;
    let reason = "";
    await withAsker({
      ceiling,
      act: async (asCaller) => {
        const ran = await asCaller.runModel(RUN_TOOL);
        ok = ran.ok;
        reason = ran.ok ? "" : ran.error.message;
      },
      tool: () => Promise.resolve(void (toolRan = true)),
    }, async ({ ask }) => {
      await ask(grants);
      assertEquals([ok, toolRan], [runs, runs], `${name}: ${reason}`);
    });
  }
});

Deno.test("asCaller: a tool gets no repository, vault or gate, and can't act for the caller itself", async () => {
  const outcomes: Record<string, string> = {};
  await withAsker({
    act: async (asCaller) => void await asCaller.runModel(RUN_TOOL),
    tool: async (context) => {
      const tries: Record<string, () => unknown> = {
        dataRepository: () => context.dataRepository.findAllGlobal(),
        definitionRepository: () =>
          context.definitionRepository.findAllGlobal(),
        vaultService: () => context.vaultService!.get("erp", "key"),
        dataQueryService: () => context.dataQueryService!.query(ALL),
        findResource: () =>
          context.findResource!(
            {} as Parameters<NonNullable<MethodContext["findResource"]>>[0],
          ),
      };
      for (const [name, attempt] of Object.entries(tries)) {
        try {
          await attempt();
          outcomes[name] = "allowed";
        } catch (error) {
          outcomes[name] = (error as { code?: string }).code ?? String(error);
        }
      }
      outcomes.asCaller = typeof context.asCaller;
      outcomes.namespace = typeof context.dataRepository.namespace;
    },
  }, async ({ repo, ask }) => {
    await createVault(repo.repoDir, "erp", "s3cret");
    await ask([ADMIN]);
    assertEquals(outcomes, {
      dataRepository: "not_allowed_as_caller",
      definitionRepository: "not_allowed_as_caller",
      vaultService: "not_allowed_as_caller",
      dataQueryService: "not_allowed_as_caller",
      findResource: "not_allowed_as_caller",
      asCaller: "undefined",
      namespace: "string",
    });
  });
});

Deno.test("asCaller: secrets, writes and unknown requests are not offered, whoever asks", async () => {
  const codes: string[] = [];
  await withAsker({
    act: async (asCaller) => {
      for (
        const type of [
          "vault.get",
          "access.token.list",
          "model.delete",
          "no.such.request",
          ...INHERITED,
        ]
      ) {
        const reply = await asCaller.request(type);
        codes.push(reply.ok ? `${type} answered` : reply.code);
      }
    },
  }, async ({ ask }) => {
    await ask([ADMIN]);
    assertEquals(codes, Array(4 + INHERITED.length).fill("not_offered"));
  });
});

/** as a method that watches its signal does: it ends when it is stopped */
const untilStopped = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });

Deno.test("asCaller: its signal stops a running tool and what the tool started, and not the method", async () => {
  const stop = new AbortController();
  const stopped: string[] = [];
  let depth = 0;
  let after: unknown;
  let methodStopped: boolean | undefined;
  await withAsker({
    signal: stop.signal,
    act: async (asCaller, context) => {
      const ran = await asCaller.runModel(RUN_TOOL);
      assertEquals(ran.ok, false);
      after = await asCaller.runModel(RUN_TOOL);
      methodStopped = context.signal.aborted;
    },
    tool: async (context) => {
      const name = ["tool", "nested"][depth++];
      const nested = name === "tool"
        ? context.runModel!(RUN_TOOL)
        : Promise.resolve(stop.abort(new Error("out of time")));
      await untilStopped(context.signal).catch(() => stopped.push(name));
      await nested;
      context.signal.throwIfAborted();
    },
  }, async ({ ask }) => {
    const frames = await ask([ADMIN]);
    assert(frames.every((frame) => frame.type !== "error"), text(frames));
    assertEquals(stopped.toSorted(), ["nested", "tool"]);
    assertEquals(depth, 2, "a tool started after the stop");
    assertEquals(after, {
      ok: false,
      error: { message: "This run was stopped" },
    });
    assertEquals(methodStopped, false);
  });
});

Deno.test("asCaller: closing it stops a tool that is still running", async () => {
  let toolStopped = false;
  const started = Promise.withResolvers<void>();
  await withAsker({
    act: async (asCaller) => {
      const running = asCaller.runModel(RUN_TOOL);
      await started.promise;
      asCaller.close();
      assertEquals((await running).ok, false);
      assertEquals((await asCaller.runModel(RUN_TOOL)).ok, false);
    },
    tool: async (context) => {
      started.resolve();
      await untilStopped(context.signal).catch(() => toolStopped = true);
      context.signal.throwIfAborted();
    },
  }, async ({ ask, audit }) => {
    await ask([ADMIN]);
    assert(toolStopped);
    const runs = audit.filter((event) => event.agent !== undefined);
    assert(
      runs.some((event) =>
        event.action === "model.method.run" && event.outcome === "failure"
      ),
      text(runs),
    );
  });
});

Deno.test("asCaller: its ready-made tools show what the caller may read, under serve and locally", async () => {
  let names: string[] = [];
  const replies: string[] = [];
  await withAsker({
    act: async (asCaller) => {
      names = asCaller.tools().map((tool) => tool.name);
      const read = async (name: string, args: unknown) => {
        const reply = await asCaller.callTool(name, args);
        replies.push(`${reply.ok} ${reply.text}`);
      };
      await read("data_query", { predicate: ALL, select: "name" });
      await read("vault_get", { name: "erp" });
      asCaller.close();
      await read("data_query", { predicate: ALL });
    },
  }, async ({ repo, ask, askLocally }) => {
    await saveTwo(repo);
    await ask([ASK, may("read", "data", "open-*")]);
    assert(names.includes("repo_search") && names.includes("data_query"));
    assertEquals(names.filter((name) => /vault|token|delete/.test(name)), []);
    const [query, vault, late] = replies.splice(0);
    assertStringIncludes(query, "open-item");
    assert(!query.includes("closed-item"), query);
    assertStringIncludes(vault, "false There is no tool");
    assert(late.startsWith("false "), late);
    await askLocally();
    assertStringIncludes(replies[0], "closed-item");
  });
});

Deno.test("asCaller: a behavior's last run, made inside another run, is found by behavior_run_search and not run_search", async () => {
  const found = new Map<string, { id: string; triggeredBy?: string }[]>();
  let earlier = "";
  await withAsker({
    act: async (asCaller) => {
      assert((await asCaller.runModel(RUN_TOOL)).ok);
      for (
        const [name, args] of [
          ["run_search", { query: "tool" }],
          ["behavior_run_search", { model: "tool" }],
        ] as const
      ) {
        const reply = await asCaller.callTool(name, args);
        assert(reply.ok, reply.text);
        found.set(
          name,
          JSON.parse(reply.text).data.results.map((
            run: { id?: string; runId?: string; triggeredBy?: string },
          ) => ({ id: run.id ?? run.runId, triggeredBy: run.triggeredBy })),
        );
      }
    },
  }, async ({ repo, ask }) => {
    const { definitionRepo, outputRepo } = repo.repoContext;
    const tool = (await definitionRepo.findByNameGlobal("tool"))!;
    const run = ModelOutput.create({
      definitionId: tool.definition.id,
      methodName: "look",
      status: "succeeded",
      startedAt: new Date(Date.UTC(2026, 0, 1)),
      provenance: {
        definitionHash: "hash",
        modelVersion: "2026.01.01.1",
        triggeredBy: "manual",
      },
    });
    earlier = run.id;
    await outputRepo.save(tool.type, "look", run);
    await outputRepo.directRuns.refresh();
    await ask([ADMIN]);
  });
  assertEquals(found.get("run_search")?.map((run) => run.id), [earlier]);
  const runs = found.get("behavior_run_search") ?? [];
  assertEquals(runs.map((run) => run.triggeredBy), ["model", "manual"]);
  assertEquals(runs[1].id, earlier);
});

Deno.test("asCaller: every tool that offers a query applies it", async () => {
  const counts: [string, number, number][] = [];
  await withAsker({
    ceiling: [...EVERYTHING, { actions: ["read"], resource: "workflow:*" }],
    act: async (asCaller) => {
      assert((await asCaller.runModel(RUN_TOOL)).ok);
      const count = async (name: string, args: unknown) => {
        const reply = await asCaller.callTool(name, args);
        assert(reply.ok, `${name}: ${reply.text}`);
        const { data } = JSON.parse(reply.text);
        return (data.results ?? data.reports).length;
      };
      for (const entry of CATALOG_TOOLS) {
        if (!("query" in toolArguments(entry).shape)) continue;
        const { tool } = entry;
        counts.push([
          tool,
          await count(tool, {}),
          await count(tool, { query: "matches-nothing" }),
        ]);
      }
    },
  }, async ({ repo, ask }) => {
    await saveTwo(repo);
    const model = await saveModel(repo, "dev-db");
    const workflow = await saveWorkflow(repo, "nightly", model);
    const run = WorkflowRun.create(workflow);
    run.start();
    await repo.repoContext.workflowRunRepo.save(workflow.id, run);
    await repo.repoContext.unifiedDataRepo.save(
      repo.modelType,
      model.id,
      Data.create({
        name: "report-summary",
        contentType: "text/markdown",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "report", reportName: "summary", reportScope: "method" },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: `${repo.modelType.normalized}:${model.id}`,
        },
      }),
      new TextEncoder().encode("# Summary"),
    );
    await ask([ADMIN]);
  });
  assert(counts.length > 0);
  for (const [tool, all, none] of counts) {
    assert(all > 0, `${tool} found nothing to filter`);
    assertEquals(none, 0, `${tool} ignores its query. Leave it out`);
  }
});

Deno.test("asCaller: a behavior, method or argument named as an object's own parts is unknown", async () => {
  const outcomes: [string, string][] = [];
  let toolRan = false;
  await withAsker({
    act: async (asCaller) => {
      const said = async (
        expected: string,
        options: Parameters<AsCaller["runModel"]>[0],
      ) => {
        const ran = await asCaller.runModel(options);
        outcomes.push([expected, ran.ok ? "ran" : ran.error.message]);
      };
      for (const name of INHERITED) {
        await said("not found", { ...RUN_TOOL, definition: name });
        await said("not found on", { ...RUN_TOOL, method: name });
        // as a model sends it: JSON makes __proto__ a key of its own
        const args = JSON.parse(`{"${name}": {"address": "mine"}}`);
        await said("Unknown argument", { ...RUN_TOOL, arguments: args });
      }
    },
    tool: () => Promise.resolve(void (toolRan = true)),
  }, async ({ ask }) => {
    await ask([ADMIN]);
    assertEquals(outcomes.length, 3 * INHERITED.length);
    for (const [expected, message] of outcomes) {
      assertStringIncludes(message, expected);
    }
    assertEquals(toolRan, false);
  });
});

Deno.test("asCaller: a tool's settings can't be changed, nor a new behavior made", async () => {
  const messages: string[] = [];
  await withAsker({
    act: async (asCaller) => {
      for (
        const options of [
          { ...RUN_TOOL, arguments: { address: "mine" } },
          { modelType: "command/shell", name: "new", method: "execute" },
          DEFINITION_AND_TYPE,
        ]
      ) {
        const ran = await asCaller.runModel(options as typeof RUN_TOOL);
        messages.push(ran.ok ? "ran" : ran.error.message);
      }
    },
  }, async ({ repo, ask }) => {
    await ask([ADMIN]);
    assertStringIncludes(messages[0], "cannot change the settings of 'tool'");
    assertStringIncludes(messages[1], "needs an existing behavior");
    assertStringIncludes(messages[2], "needs an existing behavior");
    assertEquals(
      await repo.repoContext.definitionRepo.findByNameGlobal("new"),
      null,
    );
  });
});

Deno.test("asCaller: its rights end with the method, even one that kept hold of it", async () => {
  let kept: AsCaller | undefined;
  await withAsker({
    act: (asCaller) => Promise.resolve(void (kept = asCaller)),
  }, async ({ repo, ask }) => {
    await saveTwo(repo);
    await ask([ADMIN]);
    const reply = await kept!.request("data.query", { predicate: ALL });
    assert(!text(reply).includes("open-item"), text(reply));
    assertEquals((await kept!.runModel(RUN_TOOL)).ok, false);
  });
});

Deno.test("asCaller: a serve with no authentication refuses it", async () => {
  let acted = false;
  await withAsker({
    act: () => Promise.resolve(void (acted = true)),
  }, async ({ ask }) => {
    const frames = await ask(undefined);
    assertStringIncludes(
      text(frames),
      "asCaller is not available in this run",
    );
    assertEquals(acted, false);
  });
});

Deno.test("asCaller: a local run answers each request as serve answers an admin", async () => {
  const requests: [string, Record<string, unknown>][] = [
    // each run leaves a report, so these name the test's own records
    ["data.query", { predicate: 'name.endsWith("-item")' }],
    ["data.get", { modelIdOrName: "open-one", dataName: "open-item" }],
    ["data.list", { modelIdOrName: "open-one" }],
    ["data.search", { query: "-item" }],
    ["data.versions", { modelIdOrName: "open-one", dataName: "open-item" }],
    ["model.search", {}],
    ["model.get", { modelIdOrName: "open-one" }],
    ["model.output.search", {}],
    ["model.type.search", {}],
    ["workflow.search", {}],
    ["workflow.run.search", {}],
    ["vault.get", { vaultName: "erp" }],
    ["access.token.list", {}],
    ["model.delete", { modelIdOrName: "open-one" }],
  ];
  const answers: Map<string, { ok: boolean; reply: string }>[] = [];
  await withAsker({
    ceiling: [...EVERYTHING, { actions: ["read"], resource: "workflow:*" }],
    act: async (asCaller) => {
      const found = new Map<string, { ok: boolean; reply: string }>();
      for (const [type, payload] of requests) {
        const reply = await asCaller.request(type, payload);
        found.set(type, { ok: reply.ok, reply: text(reply) });
      }
      answers.push(found);
    },
  }, async ({ repo, ask, askLocally }) => {
    await saveTwo(repo);
    await askLocally();
    await ask([ADMIN]);
    assertEquals(answers.length, 2);
    const [local, served] = answers;
    for (const [type] of requests) {
      const withheld = /^(vault\.|access\.token|model\.delete)/.test(type);
      assertEquals(local.get(type)?.ok, !withheld, local.get(type)?.reply);
      // each run leaves an output record, so only this one differs
      if (type === "model.output.search") continue;
      assertEquals(local.get(type), served.get(type), type);
    }
  });
});

Deno.test("asCaller: a local run is held to its ceiling and nothing else", async () => {
  let found = "";
  const ran: boolean[] = [];
  await withAsker({
    ceiling: [{ actions: ["read"], resource: "data:open-*" }],
    act: async (asCaller) => {
      found = text(await asCaller.request("data.query", { predicate: ALL }));
      ran.push((await asCaller.runModel(RUN_TOOL)).ok);
    },
  }, async ({ repo, askLocally }) => {
    await saveTwo(repo);
    await askLocally();
    assertStringIncludes(found, "open-item");
    assert(!found.includes("closed-item"), found);
    assertEquals(ran, [false]);
  });
});

Deno.test("asCaller: a local run's tool works within the ceiling", async () => {
  let seen = "";
  await withAsker({
    act: async (asCaller) => {
      const ran = await asCaller.runModel(RUN_TOOL);
      assert(ran.ok, text(ran));
    },
    tool: async (context) => {
      seen = text(await context.queryData!(ALL));
    },
  }, async ({ repo, askLocally }) => {
    await saveTwo(repo);
    await askLocally();
    assertStringIncludes(seen, "closed-item");
  });
});

Deno.test("asCaller: a local run can't make a new behavior either", async () => {
  let message = "";
  await withAsker({
    act: async (asCaller) => {
      const ran = await asCaller.runModel(DEFINITION_AND_TYPE);
      message = ran.ok ? "ran" : ran.error.message;
    },
  }, async ({ repo, askLocally }) => {
    await askLocally();
    assertStringIncludes(message, "needs an existing behavior");
    assertEquals(
      await repo.repoContext.definitionRepo.findByNameGlobal("new"),
      null,
    );
  });
});

const READS_OPEN = [ASK, may("read", "data", "open-*")];

const startedBy = (
  id: string,
  client?: string,
): RunPrincipalInputs => ({
  source: "session",
  principal: { kind: "user", id },
  idpGroups: [],
  collectives: [],
  ...(client === undefined ? {} : { client }),
});

const recordedRun = (idpGroups: string[] = []) => ({
  id: "run-1",
  triggeringPrincipal: {
    kind: "user" as const,
    id: "caller",
    membership: { localGroups: [], idpGroups, collectives: [] },
  },
});

async function seenWithin(
  grants: Grant[],
  scopeOf: (ctx: RunVaultScopeContext) => ServeRunVaultScope | undefined,
): Promise<string> {
  let seen = "";
  await withAsker({
    act: async (asCaller) => {
      seen = text(await asCaller.request("data.query", { predicate: ALL }));
    },
  }, async ({ repo, askWithin }) => {
    await saveTwo(repo);
    try {
      await askWithin(grants, scopeOf);
    } catch (error) {
      seen = `refused: ${error instanceof Error ? error.message : error}`;
    }
  });
  return seen;
}

function assertSeesOnlyOpen(seen: string): void {
  assertStringIncludes(seen, "open-item");
  assert(!seen.includes("closed-item"), seen);
}

Deno.test("asCaller: a workflow's step acts as whoever started the workflow", async () => {
  let seen = "";
  await withAsker({
    act: async (asCaller) => {
      seen = text(await asCaller.request("data.query", { predicate: ALL }));
    },
  }, async ({ repo, askInWorkflow }) => {
    await saveTwo(repo);
    const frames = await askInWorkflow([
      ...READS_OPEN,
      grant({
        actions: ["run"],
        resource: { kind: "workflow", pattern: "nightly" },
      }),
    ]);
    assert(seen !== "", text(frames));
    assertSeesOnlyOpen(seen);
  });
});

Deno.test("asCaller: a scheduled run acts as the scheduler, by its own grants", async () => {
  const scheduler = { kind: "service" as const, id: "scheduler" };
  const scope = (ctx: RunVaultScopeContext) =>
    createRunVaultScope(ctx, {
      source: "service",
      principal: scheduler,
      idpGroups: [],
      collectives: [],
    });
  const seen = await seenWithin([
    grant({
      subject: { kind: "service", name: scheduler.id },
      actions: ["read"],
      resource: { kind: "data", pattern: "open-*" },
    }),
  ], scope);
  assertSeesOnlyOpen(seen);
  // a grant to a person is none to the scheduler
  const none = await seenWithin(READS_OPEN, scope);
  assert(!none.includes("-item"), none);
});

Deno.test("asCaller: a resumed run acts for its starter, and never lends their rights to someone else", async () => {
  const resumedBy = (resumer?: RunPrincipalInputs) =>
    seenWithin(
      READS_OPEN,
      (ctx) => resumeRunVaultScope(ctx, recordedRun(), resumer),
    );
  assertSeesOnlyOpen(await resumedBy());
  assertSeesOnlyOpen(await resumedBy(startedBy("caller")));
  // someone else who may read neither
  assert(!(await resumedBy(startedBy("someone-else"))).includes("-item"));
});

/** `caller` started it and may read a and b; `other` resumed it and may read b and c */
const HELD_TO_BOTH = [
  ASK,
  ...["a-*", "b-*"].map((pattern) => may("read", "data", pattern)),
  ...["b-*", "c-*"].map((pattern) => mayOther("read", "data", pattern)),
];

Deno.test("asCaller: a run someone else resumed reaches only what both people may read", async () => {
  const seen: Record<string, string> = {};
  await withAsker({
    act: async (asCaller) => {
      seen.request = text(
        await asCaller.request("data.query", { predicate: ALL }),
      );
      seen.tool = text(
        await asCaller.callTool("data_query", { predicate: ALL }),
      );
      seen.ran = text(await asCaller.runModel(RUN_TOOL));
    },
    tool: async (context) => {
      seen.within = text(await context.queryData!(ALL));
    },
  }, async ({ repo, askWithin }) => {
    for (const name of ["a", "b", "c"]) {
      await saveData(
        repo,
        await saveModel(repo, `${name}-one`),
        `${name}-item`,
      );
    }
    await askWithin(
      [
        ...HELD_TO_BOTH,
        may("run", "model", "tool"),
        mayOther("run", "model", "tool"),
      ],
      (ctx) => resumeRunVaultScope(ctx, recordedRun(), startedBy("other")),
    );
  });
  assertStringIncludes(seen.ran, '"ok":true');
  for (const how of ["request", "tool", "within"]) {
    assertStringIncludes(seen[how], "b-item", how);
    assert(!/[ac]-item/.test(seen[how]), `${how}: ${seen[how]}`);
  }
});

Deno.test("asCaller: a run with no recorded starter is refused", async () => {
  assertStringIncludes(
    await seenWithin(
      READS_OPEN,
      (ctx) => resumeRunVaultScope(ctx, { id: "run-1" }),
    ),
    "is not available",
  );
});

Deno.test("asCaller: a deny on a group recorded with the run still holds, with no token", async () => {
  const seen = await seenWithin(
    [
      may("read", "data", "*"),
      grant({
        subject: { kind: "idp-group", name: "contractors" },
        effect: "deny",
        actions: ["read"],
        resource: { kind: "data", pattern: "closed-*" },
      }),
    ],
    (ctx) => resumeRunVaultScope(ctx, recordedRun(["contractors"])),
  );
  assertSeesOnlyOpen(seen);
});

Deno.test("asCaller: a run an app started without a recorded delegation reads nothing", async () => {
  const seen = await seenWithin(
    READS_OPEN,
    (ctx) =>
      createRunVaultScope(
        ctx,
        startedBy("caller", "integration:dashboard"),
      ),
  );
  assert(!seen.includes("-item"), seen);
});

Deno.test("asCaller: a run started inside another's scope acts for its own starter", async () => {
  let seen = "";
  await withAsker({
    act: async (asCaller) => {
      seen = text(await asCaller.request("data.query", { predicate: ALL }));
    },
  }, async ({ repo, askWithin }) => {
    await saveTwo(repo);
    const run = (ctx: RunVaultScopeContext, id: string) =>
      createRunVaultScope(ctx, startedBy(id))!;
    const everything = grant({
      subject: { kind: "user", name: "other" },
      actions: ["read"],
      resource: { kind: "data", pattern: "*" },
    });
    let outer: ServeRunVaultScope | undefined;
    await askWithin([...READS_OPEN, everything], (ctx) => {
      outer = run(ctx, "other");
      return outer;
    });
    assertStringIncludes(seen, "closed-item");
    await runWithVaultAccess(
      outer!.access,
      () => askWithin([...READS_OPEN, everything], (ctx) => run(ctx, "caller")),
    );
    assertSeesOnlyOpen(seen);
  });
});

/** what a run that `caller` started and `other` resumed says of a request and a tool */
async function resumedByOther(
  grants: Grant[],
  scope: (ctx: RunVaultScopeContext) => RunVaultScopeContext = (ctx) => ctx,
  { run = recordedRun(), resumer = startedBy("other"), between = () => {} }: {
    run?: Parameters<typeof resumeRunVaultScope>[1];
    resumer?: RunPrincipalInputs;
    between?: () => void;
  } = {},
): Promise<{ said: string[]; toolRan: number }> {
  const said: string[] = [];
  let toolRan = 0;
  await withAsker({
    act: async (asCaller) => {
      for (const next of [between, () => {}]) {
        said.push(
          text(await asCaller.request("data.query", { predicate: ALL })),
          text(await asCaller.runModel(RUN_TOOL)),
        );
        next();
      }
    },
    tool: () => Promise.resolve(void toolRan++),
  }, async ({ repo, askWithin }) => {
    await saveTwo(repo);
    try {
      await askWithin(
        grants,
        (ctx) => resumeRunVaultScope(scope(ctx), run, resumer),
      );
    } catch (error) {
      said.push(error instanceof Error ? error.message : String(error));
    }
  });
  return { said, toolRan };
}

const TOOL = ["run", "model", "tool"] as const;

Deno.test("asCaller: a tool runs in a run someone else resumed only if both people may run it", async () => {
  const run = async (...grants: Grant[]) =>
    (await resumedByOther(grants)).toolRan > 0;
  assert(await run(may(...TOOL), mayOther(...TOOL)));
  assert(!(await run(may(...TOOL))));
  assert(!(await run(mayOther(...TOOL))));
  // an admin holds no grant to run it, and may
  assert(await run(ADMIN, mayOther(...TOOL)));
  assert(await run(may(...TOOL), mayOther("admin", "access", "*")));
  assert(!(await run(ADMIN)));
});

Deno.test("asCaller: an admin who resumes a run adds no limit, and one who started it is held to who resumed it", async () => {
  const byAdmin = await resumedByOther([
    ...READS_OPEN,
    mayOther("admin", "access", "*"),
  ]);
  assertSeesOnlyOpen(byAdmin.said[0]);
  const ofAdmin = await resumedByOther([
    ADMIN,
    mayOther("read", "data", "open-*"),
  ]);
  assertSeesOnlyOpen(ofAdmin.said[0]);
});

Deno.test("asCaller: a deny on whoever resumed the run holds", async () => {
  const { said } = await resumedByOther([
    may("read", "data", "*"),
    mayOther("read", "data", "*"),
    grant({
      subject: { kind: "user", name: "other" },
      effect: "deny",
      actions: ["read"],
      resource: { kind: "data", pattern: "closed-*" },
    }),
  ]);
  assertSeesOnlyOpen(said[0]);
});

Deno.test("asCaller: a run with no recorded starter is refused whoever resumes it", async () => {
  const { said } = await resumedByOther(
    [mayOther("admin", "access", "*")],
    undefined,
    { run: { id: "run-1" } },
  );
  assertStringIncludes(said.join(), "who started this run");
});

Deno.test("asCaller: a run resumed by someone who cannot be identified is refused, and says so", async () => {
  const { said, toolRan } = await resumedByOther(
    [may("read", "data", "*"), may(...TOOL)],
    undefined,
    { resumer: { source: "missing", label: "the agent helper" } },
  );
  assertEquals([said.length, toolRan], [1, 0]);
  assertStringIncludes(
    said[0],
    "whoever resumed this run cannot be identified",
  );
});

Deno.test("asCaller: in a run someone else resumed, access.can-i answers for both people", async () => {
  const ceiling: CeilingEntry[] = [
    { actions: ["run"], resource: "model:*" },
    { actions: ["approve"], resource: "workflow:*" },
  ];
  const verdicts = async (
    grants: Grant[],
    [action, resource]: [string, string],
    resumer?: RunPrincipalInputs,
  ) => {
    let answer: unknown;
    await withAsker({
      ceiling,
      act: async (asCaller) => {
        answer = await asCaller.request("access.can-i", { action, resource });
      },
    }, async ({ repo, askWithin }) => {
      await saveModel(repo, "tool");
      await askWithin(
        grants,
        (ctx) => resumeRunVaultScope(ctx, recordedRun(), resumer),
      );
    });
    const { payload } = answer as {
      payload: { callerMay: string; agentMay: string };
    };
    return [payload.callerMay, payload.agentMay];
  };
  const run: [string, string] = ["run", "model:tool"];
  const other = startedBy("other");
  const mayBoth = [may(...TOOL), mayOther(...TOOL)];
  assertEquals(await verdicts([may(...TOOL)], run), ["yes", "yes"]);
  assertEquals(await verdicts([may(...TOOL)], run, other), ["no", "no"]);
  assertEquals(await verdicts([mayOther(...TOOL)], run, other), ["no", "no"]);
  assertEquals(await verdicts(mayBoth, run, other), ["yes", "yes"]);
  assertEquals(
    await verdicts(
      [may(...TOOL), mayOther("admin", "access", "*")],
      run,
      other,
    ),
    ["yes", "yes"],
  );
  const approve = (name: string, condition?: string) =>
    grant({
      subject: { kind: "user", name },
      actions: ["approve"],
      resource: { kind: "workflow", pattern: "*" },
      ...(condition === undefined ? {} : { condition }),
    });
  const onRun = "principal.sub != run.initiator.sub";
  for (
    const grants of [
      [approve("caller"), approve("other", onRun)],
      [approve("caller", onRun), approve("other")],
    ]
  ) {
    assertEquals(
      await verdicts(grants, ["approve", "workflow:deploy"], other),
      ["depends", "depends"],
    );
  }
});

for (const whose of ["caller", "other"]) {
  for (const when of ["before", "while"]) {
    Deno.test(`asCaller: ${whose}'s token revoked ${when} a run that other resumed does its work ends its rights`, async () => {
      const token = (who: string) => ({
        name: `ci-${who}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        principalId: `user:${who}`,
      });
      let revoked = when === "before" ? `ci-${whose}` : "";
      const recorded = recordedRun();
      const { said, toolRan } = await resumedByOther(
        ["caller", "other"].flatMap((name) => {
          const subject = { kind: "user" as const, name };
          return [
            grant({
              subject,
              actions: ["read"],
              resource: { kind: "data", pattern: "*" },
            }),
            grant({
              subject,
              actions: ["run"],
              resource: { kind: "model", pattern: "tool" },
            }),
          ];
        }),
        (ctx) => ({
          ...ctx,
          tokenTtlMs: 0,
          readTokenRecord: (name) =>
            Promise.resolve({
              ...token(name.slice("ci-".length)),
              state: name === revoked ? "revoked" : "active",
              collectives: [],
              groups: [],
              // expiry alone ends nothing
              expiresAt: "2026-01-02T00:00:00.000Z",
              vaultName: "_token-secrets",
              secretKey: "server-token",
            } as unknown as ServerToken),
        }),
        {
          run: {
            ...recorded,
            triggeringPrincipal: {
              ...recorded.triggeringPrincipal,
              tokenBinding: token("caller"),
            },
          },
          resumer: {
            source: "token",
            principal: { kind: "user", id: "other" },
            tokenBinding: token("other"),
            idpGroups: [],
            collectives: [],
          },
          between: () => void (revoked = `ci-${whose}`),
        },
      );
      const reason = `was ${
        whose === "caller" ? "started" : "resumed"
      } with is no longer valid`;
      if (when === "before") {
        assertEquals([said.length, toolRan], [1, 0]);
        assertStringIncludes(said[0], reason);
        return;
      }
      assertStringIncludes(said[0], "closed-item");
      assertStringIncludes(said[1], '"ok":true');
      assertStringIncludes(said[2], reason);
      assertStringIncludes(said[3], '"ok":false');
      assertEquals(toolRan, 1);
    });
  }
}

Deno.test("asCaller: a token revoked while the method runs ends its rights", async () => {
  let state: ServerToken["state"] = "active";
  const said: string[] = [];
  let toolRan = 0;
  await withAsker({
    act: async (asCaller) => {
      const both = async () => {
        said.push(
          text(await asCaller.request("data.query", { predicate: ALL })),
          text(await asCaller.runModel(RUN_TOOL)),
        );
      };
      await both();
      state = "revoked";
      await both();
    },
    tool: () => Promise.resolve(void toolRan++),
  }, async ({ repo, askWithin }) => {
    await saveTwo(repo);
    const binding = {
      name: "ci",
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:caller",
    };
    await askWithin(
      [may("read", "data", "*"), may("run", "model", "tool")],
      (ctx) =>
        createRunVaultScope({
          ...ctx,
          tokenTtlMs: 0,
          readTokenRecord: () =>
            Promise.resolve({
              ...binding,
              state,
              collectives: [],
              groups: [],
              expiresAt: "2099-01-01T00:00:00.000Z",
              vaultName: "_token-secrets",
              secretKey: "server-token-ci",
            } as unknown as ServerToken),
        }, {
          source: "token",
          principal: { kind: "user", id: "caller" },
          tokenBinding: binding,
          idpGroups: [],
          collectives: [],
        }),
    );
    assertStringIncludes(said[0], "open-item");
    assertStringIncludes(said[1], '"ok":true');
    assert(!said[2].includes("-item"), said[2]);
    assertStringIncludes(said[2], "no longer valid");
    assertStringIncludes(said[3], '"ok":false');
    assertEquals(toolRan, 1);
  });
});

Deno.test("asCaller: the audit log names the behavior that acted, and its run, for all it did", async () => {
  await withAsker({
    act: async (asCaller) => {
      await asCaller.request("data.query", { predicate: ALL });
      await asCaller.request("model.get", { modelIdOrName: "closed-one" });
      await asCaller.runModel(RUN_TOOL);
      await asCaller.runModel({ definition: "closed-one", method: "noop" });
      await asCaller.runModel({ definition: "keyed", method: "look" });
    },
  }, async ({ repo, audit, ask }) => {
    await saveTwo(repo);
    await createVault(repo.repoDir, "erp", "made-up");
    const { definitionRepo } = repo.repoContext;
    const tool = (await definitionRepo.findByNameGlobal("tool"))!;
    await definitionRepo.save(
      tool.type,
      Definition.create({
        name: "keyed",
        globalArguments: { address: vaultRef("erp") },
      }),
    );
    const frames = await ask([
      ASK,
      may("run", "model", "tool"),
      may("run", "model", "keyed"),
      may("read", "data", "open-*"),
      grant({
        actions: ["read"],
        resource: { kind: "vault", pattern: "theirs" },
      }),
    ]);
    const told = audit.map((event) =>
      `${event.action} ${event.resourceName} ${event.outcome} ${
        event.agent ?? "-"
      }`
    );
    for (
      const line of [
        "model.method.run asker success -",
        "model.method.run tool success asker",
        "model.method.run closed-one denied asker",
        "model.method.run closed-one failure asker",
        "model.method.run keyed failure asker",
        "vault.read erp denied asker",
        "read closed-one denied asker",
      ]
    ) assert(told.includes(line), `${line}\n${told.join("\n")}`);
    assert(
      told.some((line) => /^data\.query .* success asker$/.test(line)),
      told.join("\n"),
    );
    const acted = audit.filter((event) => event.agent !== undefined);
    assertEquals(new Set(acted.map((event) => event.agentRunId)).size, 1);
    assertEquals(new Set(audit.map((event) => event.principalId)).size, 1);
    // the id whoever started the run was given for it
    assertStringIncludes(text(frames), acted[0].agentRunId!);
  });
});
