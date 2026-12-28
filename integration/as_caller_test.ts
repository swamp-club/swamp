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
import { createLibSwampContext, modelMethodRun } from "../src/libswamp/mod.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import type { CeilingEntry } from "../src/domain/access/ceiling.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { RunningAgents } from "../src/domain/agents/running_agents.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { AsCaller } from "../src/domain/models/caller_access.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { createVault } from "./serve_run_vault_scope_harness.ts";
import {
  createServeCtx,
  type Frame,
  grant,
  saveData,
  saveModel,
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

const ADMIN = may("admin", "access", "*");
const ASK = may("run", "model", "asker");

type Act = (asCaller: AsCaller, context: MethodContext) => Promise<unknown>;
type Tool = (context: MethodContext) => Promise<unknown>;

interface Setup {
  readonly act: Act;
  readonly ceiling?: CeilingEntry[];
  readonly tool?: Tool;
}

interface Fixture {
  readonly repo: ServeRepo;
  readonly running: RunningAgents;
  ask(grants: Grant[] | undefined): Promise<Frame[]>;
  /** as swamp model method run does, with no serve */
  askLocally(): Promise<void>;
}

/** a behavior named asker that acts as its caller, and one named tool to run */
async function withAsker(
  { act, ceiling = EVERYTHING, tool = () => Promise.resolve() }: Setup,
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
          await act(await context.asCaller!({ ceiling }), context);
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
      await fn({
        repo,
        running,
        askLocally: async () => {
          const deps = await createModelMethodRunDeps(
            repo.repoDir,
            repo.repoContext,
          );
          await runAsLocalCaller(repo, async () => {
            for await (
              const event of modelMethodRun(createLibSwampContext(), deps, {
                modelIdOrName: "asker",
                methodName: "ask",
                inputs: {},
                lastEvaluated: false,
              })
            ) {
              if (event.kind === "error") throw new Error(event.error.message);
            }
          });
        },
        ask: (grants) => {
          const ctx = createServeCtx(repo, grants, { agents: running });
          ctx.runningAgents = running;
          return sendRequest(
            ctx,
            {
              type: "model.method.run",
              id: crypto.randomUUID(),
              payload: { modelIdOrName: "asker", methodName: "ask" },
            },
            undefined,
            { timeoutMs: 60_000 },
          );
        },
      });
    });
  } finally {
    modelRegistry.invalidateType(asker);
    modelRegistry.invalidateType(helper);
  }
}

/** names every plain object answers to */
const INHERITED = ["constructor", "__proto__", "toString", "hasOwnProperty"];

const RUN_TOOL = { definition: "tool", method: "look" };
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
        ]
      ) {
        const ran = await asCaller.runModel(options as typeof RUN_TOOL);
        messages.push(ran.ok ? "ran" : ran.error.message);
      }
    },
  }, async ({ repo, ask }) => {
    await ask([ADMIN]);
    assertStringIncludes(messages[0], "cannot change the settings of 'tool'");
    assertStringIncludes(messages[1], "runs an existing behavior");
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
      "asCaller needs a serve with authentication",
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
