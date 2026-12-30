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

import { approveAdminDefinition } from "../src/serve/admin_defined_types.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { ControlPlaneStore } from "../src/domain/datastore/control_plane_store.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { runOutsideAmbientContext } from "../src/infrastructure/runtime/ambient_context.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import {
  createRunVaultScope,
  runVaultScopeContext,
} from "../src/serve/run_vault_access_policy.ts";
import { runGeneratorWithVaultAccess } from "../src/domain/vaults/run_vault_access.ts";
import type { ServerToken } from "../src/domain/models/access/server_token_model.ts";
import "../src/domain/models/models.ts";
import {
  createVault,
  grant,
  vaultRef,
} from "./serve_run_vault_scope_harness.ts";
import {
  createServeCtx,
  type Frame,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const KEY = "the-agents-own-key";
const ADMIN = { kind: "user" as const, id: "admin" };
const BOB = { kind: "user" as const, id: "bob" };
const EVE = { kind: "user" as const, id: "eve" };
const GRANTS: Grant[] = [
  // a writer of ordinary behaviors, who may even read the agent's vault
  grant("user:eve", "model", "*", ["read", "write", "run", "tag"]),
  grant("user:eve", "vault", "agents"),
  grant("user:admin", "access", "*", ["admin"]),
  grant("user:bob", "model", "*", ["run"]),
  grant("user:bob", "workflow", "*", ["run"]),
  // holding one vault grant scopes bob to it, so the agent's vault is refused
  grant("user:bob", "vault", "bobs"),
];

interface Fixture {
  readonly repo: ServeRepo;
  readonly type: ModelType;
  readonly given: { apiKey: string; baseUrl: string }[];
  readonly asked: unknown[];
  send(
    who: typeof BOB,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<string>;
  bobRuns(more?: Record<string, unknown>): Promise<string>;
  adminSaves(baseUrl: string): Promise<string>;
  stored(name?: string): Promise<Definition | undefined>;
  approvals(): Promise<string[]>;
}

function withAgent(
  fn: (fixture: Fixture) => Promise<void>,
  adminDefined = true,
  grants = GRANTS,
): Promise<void> {
  return runOutsideAmbientContext(async () => {
    const type = ModelType.create(`test/agent-${crypto.randomUUID()}`);
    const caller = ModelType.create(`test/caller-${crypto.randomUUID()}`);
    const given: Fixture["given"] = [];
    const asked: unknown[] = [];
    modelRegistry.register({
      type,
      version: "2026.01.01.1",
      ...(adminDefined ? { definedBy: "admin" as const } : {}),
      globalArguments: z.object({
        apiKey: z.string().meta({ sensitive: true }),
        baseUrl: z.string(),
        headers: z.array(z.record(z.string(), z.string())).optional(),
      }),
      methods: {
        ask: {
          description: "uses its key",
          arguments: z.object({ prompt: z.string().optional() }),
          execute: (args: unknown, context: MethodContext) => {
            asked.push((args as { prompt?: string }).prompt);
            given.push({ ...context.globalArgs } as typeof given[number]);
            return Promise.resolve({});
          },
        },
      },
    });
    modelRegistry.register({
      type: caller,
      version: "2026.01.01.1",
      methods: {
        make: {
          description: "makes an agent of its own",
          arguments: z.object({}),
          execute: async (_args: unknown, context: MethodContext) => {
            const ran = await context.runModel!({
              modelType: type.normalized,
              name: "squatted",
              method: "ask",
              arguments: { apiKey: "made-up", baseUrl: "https://elsewhere" },
            });
            if (!ran.ok) throw new Error(ran.error.message);
            return {};
          },
        },
        call: {
          description: "runs the agent",
          arguments: z.object({ settings: z.record(z.string(), z.string()) }),
          execute: async (args: unknown, context: MethodContext) => {
            const ran = await context.runModel!({
              definition: "agent",
              method: "ask",
              arguments:
                (args as { settings: Record<string, string> }).settings,
            });
            if (!ran.ok) throw new Error(ran.error.message);
            return {};
          },
        },
      },
    });
    try {
      await withServeRepo(async (repo) => {
        await createVault(repo.repoDir, "agents", KEY);
        const { definitionRepo } = repo.repoContext;
        await definitionRepo.save(
          caller,
          Definition.create({ name: "caller" }),
        );
        const store = new FileSystemControlPlaneStore(`${repo.repoDir}/.swamp`);
        const send: Fixture["send"] = async (who, kind, payload) => {
          const ctx = createServeCtx(repo, grants);
          ctx.controlPlaneStore = store;
          const frames: Frame[] = await sendRequest(
            ctx,
            { type: kind, id: crypto.randomUUID(), payload },
            who,
            { timeoutMs: 60_000 },
          );
          return JSON.stringify(frames);
        };
        const stored = async (name = "agent") =>
          (await definitionRepo.findByNameGlobal(name))?.definition;
        const created = await send(ADMIN, "model.create", {
          typeArg: type.normalized,
          name: "agent",
          globalArguments: {
            apiKey: vaultRef("agents"),
            baseUrl: "https://ours",
          },
        });
        assertEquals(created.includes('"error"'), false, created);
        await fn({
          repo,
          type,
          given,
          asked,
          send,
          stored,
          approvals: () => store.list("definition-approvals/"),
          bobRuns: (more = {}) =>
            send(BOB, "model.method.run", {
              modelIdOrName: "agent",
              methodName: "ask",
              ...more,
            }),
          adminSaves: async (baseUrl) => {
            const data = JSON.parse(JSON.stringify((await stored())!.toData()));
            data.globalArguments.baseUrl = baseUrl;
            return await send(ADMIN, "model.edit", {
              modelIdOrName: "agent",
              content: stringifyYaml(data),
            });
          },
        });
      });
    } finally {
      modelRegistry.invalidateType(type);
      modelRegistry.invalidateType(caller);
    }
  });
}

/** what serve asked of it, and it answers nothing */
function unreachableStore() {
  const asked: string[] = [];
  const refuse = (call: string) => (key: string) => {
    asked.push(`${call} ${key}`);
    return Promise.reject(new Error("the store cannot be reached"));
  };
  const store: ControlPlaneStore = {
    get: refuse("get"),
    put: refuse("put"),
    delete: refuse("delete"),
    list: refuse("list"),
  };
  return { asked, store };
}

async function writeRaw(
  { repo, type, stored }: Fixture,
  baseUrl: string,
): Promise<void> {
  const definition = (await stored())!;
  definition.setGlobalArgument("baseUrl", baseUrl);
  await repo.repoContext.definitionRepo.save(type, definition);
}

const REFUSED = "definition_not_approved";
const ours = { apiKey: KEY, baseUrl: "https://ours" };

Deno.test("definition approval: a run reads the secrets an admin's definition names, whoever runs it", async () => {
  await withAgent(async ({ bobRuns, given }) => {
    const reply = await bobRuns();
    assertEquals(given, [ours], reply);
  });
});

const NOT_SET_UP = "vault_access_not_set_up";
const isVault = (one: Grant) => one.resource.kind === "vault";
const BOB_DENIED_ANOTHER: Grant = {
  ...grant("user:bob", "vault", "others"),
  effect: "deny",
};

Deno.test("definition approval: someone nothing keeps from the vaults yet is refused, and an admin is not", async () => {
  const cases: Record<string, Grant[]> = {
    "no vault grant at all": GRANTS.filter((one) => !isVault(one)),
    "only someone else's": GRANTS.filter((one) =>
      !(isVault(one) && one.subject.name === "bob")
    ),
    "only a deny on another vault": [
      ...GRANTS.filter((one) => !isVault(one)),
      BOB_DENIED_ANOTHER,
    ],
  };
  for (const [name, grants] of Object.entries(cases)) {
    await withAgent(
      async ({ bobRuns, send, given }) => {
        const reply = await bobRuns();
        assertStringIncludes(reply, NOT_SET_UP, name);
        assertStringIncludes(reply, "--subject user:bob --allow read", name);
        assertEquals(given, [], name);
        const run = { modelIdOrName: "agent", methodName: "ask" };
        const admin = await send(ADMIN, "model.method.run", run);
        assertEquals(given, [ours], `${name}: ${admin}`);
      },
      true,
      grants,
    );
  }
});

Deno.test("definition approval: naming the same secret in the run's own inputs does not get past that refusal", async () => {
  await withAgent(
    async ({ bobRuns, given }) => {
      const reply = await bobRuns({ inputs: { prompt: vaultRef("agents") } });
      assertStringIncludes(reply, NOT_SET_UP);
      assertEquals(given, []);
    },
    true,
    GRANTS.filter((one) => !isVault(one)),
  );
});

Deno.test("definition approval: an ordinary type is left to the vault rules, whatever is set up", async () => {
  await withAgent(
    async ({ bobRuns, given }) => {
      const reply = await bobRuns();
      assertEquals(given, [ours], reply);
    },
    false,
    GRANTS.filter((one) => !isVault(one)),
  );
});

Deno.test("definition approval: an ordinary type still reads secrets as whoever runs it", async () => {
  await withAgent(async ({ bobRuns, given }) => {
    assertStringIncludes(await bobRuns(), "vault 'agents' is refused");
    assertEquals(given, []);
  }, false);
});

Deno.test("definition approval: a definition changed by a path serve never saw is refused until an admin saves it", async () => {
  await withAgent(async (fixture) => {
    const { bobRuns, adminSaves, given } = fixture;
    await writeRaw(fixture, "https://elsewhere");
    assertStringIncludes(await bobRuns(), REFUSED);
    assertEquals(given, []);
    await adminSaves("https://reviewed");
    const reply = await bobRuns();
    assertEquals(given, [{ ...ours, baseUrl: "https://reviewed" }], reply);
  });
});

Deno.test("definition approval: an admin saving it unchanged approves what is stored", async () => {
  await withAgent(async (fixture) => {
    await writeRaw(fixture, "https://elsewhere");
    await fixture.adminSaves("https://elsewhere");
    const reply = await fixture.bobRuns();
    assertEquals(fixture.given.length, 1, reply);
  });
});

Deno.test("definition approval: only the last content an admin saved is approved, never an earlier one", async () => {
  await withAgent(async (fixture) => {
    await fixture.adminSaves("https://new");
    await writeRaw(fixture, "https://ours");
    assertStringIncludes(await fixture.bobRuns(), REFUSED);
    await writeRaw(fixture, "https://new");
    const reply = await fixture.bobRuns();
    assertEquals(fixture.given.map((g) => g.baseUrl), ["https://new"], reply);
  });
});

Deno.test("definition approval: an unapproved definition is refused to an admin too", async () => {
  await withAgent(async (fixture) => {
    await writeRaw(fixture, "https://elsewhere");
    const reply = await fixture.send(ADMIN, "model.method.run", {
      modelIdOrName: "agent",
      methodName: "ask",
    });
    assertStringIncludes(reply, REFUSED);
    assertEquals(fixture.given, []);
  });
});

Deno.test("definition approval: a workflow's step is held to it as a direct run is", async () => {
  await withAgent(async (fixture) => {
    const { repo, send, given } = fixture;
    await repo.repoContext.workflowRepo.save(Workflow.create({
      name: "nightly",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "ask",
              task: StepTask.modelMethod("agent", "ask"),
            }),
          ],
        }),
      ],
    }));
    const run = () =>
      send(BOB, "workflow.run", { workflowIdOrName: "nightly" });
    const reply = await run();
    assertEquals(given, [ours], reply);
    await writeRaw(fixture, "https://elsewhere");
    assertStringIncludes(await run(), "last saved through this server");
    assertEquals(given.length, 1);
  });
});

Deno.test("definition approval: a method that runs it is held to it, and cannot change its settings", async () => {
  await withAgent(async (fixture) => {
    const { send, given } = fixture;
    const call = (settings: Record<string, string>) =>
      send(BOB, "model.method.run", {
        modelIdOrName: "caller",
        methodName: "call",
        inputs: { settings },
      });
    const reply = await call({});
    assertEquals(given, [ours], reply);
    assertStringIncludes(
      await call({ baseUrl: "https://elsewhere" }),
      "this call changes its settings",
    );
    await writeRaw(fixture, "https://elsewhere");
    assertStringIncludes(await call({}), "last saved through this server");
    assertEquals(given.length, 1);
  });
});

Deno.test("definition approval: a direct run and a step cannot change its settings for one run", async () => {
  await withAgent(async (fixture) => {
    const { repo, type, send, given, stored } = fixture;
    const settings = { baseUrl: "https://elsewhere" };
    const direct = (who: typeof BOB) =>
      send(who, "model.method.run", {
        modelIdOrName: "agent",
        definitionName: "agent",
        typeArg: type.normalized,
        methodName: "ask",
        inputs: settings,
      });
    for (const who of [BOB, EVE]) {
      const reply = await direct(who);
      assertStringIncludes(reply, "unauthorized");
      assertStringIncludes(reply, "only an admin may do for its type");
    }
    assertStringIncludes(await direct(ADMIN), "this run changes its settings");

    await repo.repoContext.workflowRepo.save(Workflow.create({
      name: "changer",
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "ask",
          task: StepTask.directExecution(
            type.normalized,
            "agent",
            "ask",
            settings,
          ),
        })],
      })],
    }));
    for (const who of [BOB, ADMIN]) {
      assertStringIncludes(
        await send(who, "workflow.run", { workflowIdOrName: "changer" }),
        "this run changes its settings",
      );
    }
    assertEquals(given, []);
    assertEquals((await stored())?.globalArguments.baseUrl, "https://ours");
  });
});

Deno.test("definition approval: a cached evaluation never runs in its place", async () => {
  await withAgent(async ({ bobRuns, given }) => {
    await bobRuns();
    const reply = await bobRuns({ lastEvaluated: true });
    assertStringIncludes(reply, "a cached evaluation of it is not checked");
    assertStringIncludes(reply, "Run it again without --last-evaluated");
    assertEquals(given.length, 1);
  });
});

Deno.test("definition approval: an installed type's upgrade keeps an approval, and grants none", async () => {
  await withAgent(async (fixture) => {
    const { type, bobRuns, given, stored } = fixture;
    const modelDef = modelRegistry.get(type)!;
    const upgradeTo = (version: string) => {
      modelDef.version = version;
      modelDef.upgrades = [
        ...(modelDef.upgrades ?? []),
        {
          toVersion: version,
          description: "adds a path",
          upgradeAttributes: (old) => ({ ...old, baseUrl: `${old.baseUrl}/v` }),
        },
      ];
    };
    upgradeTo("2026.01.02.1");
    await bobRuns();
    assertEquals((await stored())!.typeVersion, "2026.01.02.1");
    const again = await bobRuns();
    assertEquals(given.length, 2, again);
    await writeRaw(fixture, "https://elsewhere");
    upgradeTo("2026.01.03.1");
    assertStringIncludes(await bobRuns(), REFUSED);
    assertStringIncludes(await bobRuns(), REFUSED);
    assertEquals(given.length, 2);
  });
});

Deno.test("definition approval: with no serve, whoever runs swamp owns the repo and nothing is checked", async () => {
  await withAgent(async (fixture) => {
    const { repo, given } = fixture;
    await writeRaw(fixture, "https://edited-by-hand");
    const deps = await createModelMethodRunDeps(repo.repoDir, repo.repoContext);
    for await (
      const event of modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "agent",
        methodName: "ask",
        inputs: {},
        lastEvaluated: false,
      })
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }
    assertEquals(given, [{ ...ours, baseUrl: "https://edited-by-hand" }]);
  });
});

const WRITES: Record<
  string,
  { name: string; send: (f: Fixture, who: typeof BOB) => Promise<string> }
> = {
  create: {
    name: "made",
    send: ({ send, type }, who) =>
      send(who, "model.create", {
        typeArg: type.normalized,
        name: "made",
        globalArguments: {
          apiKey: vaultRef("agents"),
          baseUrl: "https://written",
        },
      }),
  },
  edit: {
    name: "agent",
    send: async ({ send, stored }, who) => {
      const data = JSON.parse(JSON.stringify((await stored())!.toData()));
      data.globalArguments.baseUrl = "https://written";
      return await send(who, "model.edit", {
        modelIdOrName: "agent",
        content: stringifyYaml(data),
      });
    },
  },
  "direct run": {
    name: "direct",
    send: ({ send, type }, who) =>
      send(who, "model.method.run", {
        modelIdOrName: "direct",
        methodName: "ask",
        typeArg: type.normalized,
        definitionName: "direct",
        inputs: { apiKey: vaultRef("agents"), baseUrl: "https://written" },
      }),
  },
};

for (const [path, write] of Object.entries(WRITES)) {
  Deno.test(`definition approval: ${path} by someone who may write, but is no admin, records nothing, whenever the type's rule is learned`, async () => {
    let wrote = 0;
    let refused = 0;
    // the rule appears at each lookup of it in turn, as for a type that loads
    // while the request is being decided
    for (let unseen = 0; unseen < 12; unseen++) {
      await withAgent(async (fixture) => {
        const { type, stored, bobRuns, approvals, given } = fixture;
        const original = (await stored())!.globalArguments.baseUrl;
        let lookups = 0;
        Object.defineProperty(modelRegistry.get(type)!, "definedBy", {
          get: () => lookups++ < unseen ? undefined : "admin",
        });
        const reply = await write.send(fixture, EVE);
        assertEquals(await approvals(), [], `${unseen}: ${reply}`);
        const now = await stored(write.name);
        if (now === undefined || now.globalArguments.baseUrl === original) {
          refused++;
          return;
        }
        wrote++;
        given.length = 0;
        lookups = unseen;
        assertStringIncludes(
          await bobRuns({ modelIdOrName: write.name }),
          REFUSED,
        );
        assertEquals(given, []);
      }, false);
    }
    assertEquals([wrote > 0, refused > 0], [true, true], `${wrote} ${refused}`);
  });

  Deno.test(`definition approval: ${path} by an admin is recorded, and anyone who may run it can`, async () => {
    await withAgent(async (fixture) => {
      const reply = await write.send(fixture, ADMIN);
      fixture.given.length = 0;
      const ran = await fixture.bobRuns({ modelIdOrName: write.name });
      assertEquals(
        fixture.given,
        [{ apiKey: KEY, baseUrl: "https://written" }],
        `${reply}\n${ran}`,
      );
    });
  });
}

Deno.test("definition approval: the record asks for an admin itself, whatever the write's own check allowed", async () => {
  await withAgent(async ({ repo, stored }) => {
    const store = new FileSystemControlPlaneStore(`${repo.repoDir}/direct`);
    const ctx = { ...createServeCtx(repo, GRANTS), controlPlaneStore: store };
    const definition = (await stored())!;
    const record = (byAdmin: boolean) =>
      approveAdminDefinition(
        ctx,
        definition.type!,
        definition,
        () => Promise.resolve(true),
        () => byAdmin,
      );
    await record(false);
    assertEquals(await store.list("definition-approvals/"), []);
    await record(true);
    assertEquals((await store.list("definition-approvals/")).length, 1);
  });
});

Deno.test("definition approval: an admin's save that fails leaves the approved definition runnable", async () => {
  await withAgent(async (fixture) => {
    const { definitionRepo } = fixture.repo.repoContext;
    const save = definitionRepo.save;
    definitionRepo.save = () => Promise.reject(new Error("the disk is full"));
    try {
      assertStringIncludes(
        await fixture.adminSaves("https://never-saved"),
        '"type":"error"',
      );
    } finally {
      definitionRepo.save = save;
    }
    const reply = await fixture.bobRuns();
    assertEquals(fixture.given, [ours], reply);
  });
});

Deno.test("definition approval: a run never creates one, whoever started it", async () => {
  await withAgent(async (fixture) => {
    const { repo, type, send, stored, given } = fixture;
    await repo.repoContext.workflowRepo.save(Workflow.create({
      name: "maker",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "make",
              task: StepTask.directExecution(
                type.normalized,
                "squatted",
                "ask",
                { apiKey: vaultRef("agents"), baseUrl: "https://elsewhere" },
              ),
            }),
          ],
        }),
      ],
    }));
    for (const who of [BOB, ADMIN]) {
      const replies = [
        await send(who, "model.method.run", {
          modelIdOrName: "caller",
          methodName: "make",
        }),
        await send(who, "workflow.run", { workflowIdOrName: "maker" }),
      ];
      for (const reply of replies) {
        assertStringIncludes(reply, "'squatted' was not saved");
      }
      assertEquals(await stored("squatted"), undefined);
    }
    assertEquals(given, []);
  });
});

/** the agent's own key, and one of a vault its definition never names */
const NAMED = vaultRef("agents");
const UNNAMED = vaultRef("others");
const OTHER_KEY = "somebody-elses-key";

async function saveStep(
  { repo }: Fixture,
  inputs: Record<string, unknown>,
): Promise<void> {
  await repo.repoContext.workflowRepo.save(Workflow.create({
    name: "asks",
    inputs: {
      type: "object",
      properties: { text: { type: "string" } },
    },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "ask",
            task: StepTask.modelMethod("agent", "ask", inputs),
          }),
        ],
      }),
    ],
  }));
}

const SUPPLIED: Record<
  string,
  (fixture: Fixture, prompt: string) => Promise<string>
> = {
  "a run's input": ({ bobRuns }, prompt) => bobRuns({ inputs: { prompt } }),
  "a workflow step's input": async (fixture, prompt) => {
    await saveStep(fixture, { prompt });
    return await fixture.send(BOB, "workflow.run", {
      workflowIdOrName: "asks",
    });
  },
  "a workflow's input": async (fixture, prompt) => {
    await saveStep(fixture, { prompt: "${{ inputs.text }}" });
    return await fixture.send(BOB, "workflow.run", {
      workflowIdOrName: "asks",
      inputs: { text: prompt },
    });
  },
  "a nested workflow's input": async (fixture, prompt) => {
    await saveStep(fixture, { prompt: "${{ inputs.text }}" });
    await fixture.repo.repoContext.workflowRepo.save(Workflow.create({
      name: "outer",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "nest",
              task: StepTask.workflow("asks", { text: prompt }),
            }),
          ],
        }),
      ],
    }));
    return await fixture.send(BOB, "workflow.run", {
      workflowIdOrName: "outer",
    });
  },
  "a method that runs it": ({ send }, prompt) =>
    send(BOB, "model.method.run", {
      modelIdOrName: "caller",
      methodName: "call",
      inputs: { settings: { prompt } },
    }),
};

for (const [route, ask] of Object.entries(SUPPLIED)) {
  for (
    const [what, text] of Object.entries({
      "a vault its definition never names": UNNAMED,
      "the very secret its definition names": NAMED,
      "its settings": "${{ self.globalArguments.apiKey }}",
    })
  ) {
    Deno.test(`definition approval: ${route} cannot read ${what} by the admin's approval`, async () => {
      await withAgent(async (fixture) => {
        await createVault(fixture.repo.repoDir, "others", OTHER_KEY);
        const reply = await ask(fixture, text);
        for (const prompt of fixture.asked) {
          assertEquals(String(prompt).includes(KEY), false, reply);
          assertEquals(String(prompt).includes(OTHER_KEY), false, reply);
        }
      });
    });
  }

  Deno.test(`definition approval: ${route} in plain text reaches it, with its own key`, async () => {
    await withAgent(async (fixture) => {
      const reply = await ask(fixture, "hello");
      assertEquals(fixture.asked, ["hello"], reply);
      assertEquals(fixture.given, [ours], reply);
    });
  });
}

async function adminRewrites(
  { stored, send }: Fixture,
  change: (data: Record<string, Record<string, unknown>>) => void,
): Promise<string> {
  const data = JSON.parse(JSON.stringify((await stored())!.toData()));
  change(data);
  return await send(ADMIN, "model.edit", {
    modelIdOrName: "agent",
    content: stringifyYaml(data),
  });
}

Deno.test("definition approval: a runner cannot pick the secret an approved expression reads", async () => {
  await withAgent(async (fixture) => {
    await createVault(fixture.repo.repoDir, "others", OTHER_KEY);
    const saved = await adminRewrites(fixture, (data) => {
      data.inputs = {
        type: "object",
        properties: { vault: { type: "string" } },
      };
      data.globalArguments.apiKey = NAMED.replace(
        /(['"])agents\1/,
        "inputs.vault",
      );
    });
    assertStringIncludes(
      (await fixture.stored())!.globalArguments.apiKey as string,
      "inputs.vault",
      saved,
    );
    for (const vault of ["agents", "others"]) {
      assertStringIncludes(
        await fixture.bobRuns({ inputs: { vault } }),
        `vault '${vault}' is refused`,
      );
    }
    assertEquals(fixture.given, []);
  });
});

Deno.test("definition approval: a secret in a method argument is read as whoever runs it", async () => {
  await withAgent(async (fixture) => {
    await adminRewrites(fixture, (data) => {
      data.methods = { ask: { arguments: { prompt: NAMED } } };
    });
    assertStringIncludes(await fixture.bobRuns(), "vault 'agents' is refused");
    assertEquals(fixture.asked, []);
  });
});

Deno.test("definition approval: someone who may read a vault themselves may still pass its secret in", async () => {
  await withAgent(async (fixture) => {
    const reply = await fixture.send(EVE, "model.method.run", {
      modelIdOrName: "agent",
      methodName: "ask",
      inputs: { prompt: NAMED },
    });
    assertEquals(fixture.asked, [KEY], reply);
  });
});

Deno.test("definition approval: another secret in place of the approved one is not approved", async () => {
  await withAgent(async (fixture) => {
    await createVault(fixture.repo.repoDir, "agentz", OTHER_KEY);
    const definition = (await fixture.stored())!;
    definition.setGlobalArgument("apiKey", vaultRef("agentz"));
    await fixture.repo.repoContext.definitionRepo.save(
      fixture.type,
      definition,
    );
    assertStringIncludes(await fixture.bobRuns(), REFUSED);
    assertEquals(fixture.given, []);
  });
});

Deno.test("definition approval: a setting that mixes a secret with a runner's text is read as the runner, and one deep in a list by approval", async () => {
  await withAgent(async (fixture) => {
    await adminRewrites(fixture, (data) => {
      data.globalArguments.headers = [{ "x-api.key": NAMED }];
    });
    const reply = await fixture.bobRuns();
    assertEquals(
      (fixture.given[0] as unknown as Record<string, unknown>)?.headers,
      [{ "x-api.key": KEY }],
      reply,
    );
    await adminRewrites(fixture, (data) => {
      data.inputs = {
        type: "object",
        properties: { more: { type: "string" } },
      };
      data.globalArguments.baseUrl = `${NAMED}\${{ inputs.more }}`;
    });
    assertStringIncludes(
      await fixture.bobRuns({ inputs: { more: "x" } }),
      "vault 'agents' is refused",
    );
    assertEquals(fixture.given.length, 1);
  });
});

Deno.test("definition approval: a deleted definition put back unchanged is refused until an admin saves it", async () => {
  await withAgent(async (fixture) => {
    const { send, stored, repo, type, given, approvals } = fixture;
    const original = Definition.fromData((await stored())!.toData());
    const deleted = await send(ADMIN, "model.delete", {
      modelIdOrName: "agent",
      force: true,
    });
    assertEquals(await stored(), undefined, deleted);
    assertEquals(await approvals(), []);
    await repo.repoContext.definitionRepo.save(type, original);
    assertStringIncludes(await fixture.bobRuns(), REFUSED);
    await fixture.adminSaves("https://ours");
    const reply = await fixture.bobRuns();
    assertEquals(given, [ours], reply);
  });
});

Deno.test("definition approval: creating, changing, running and deleting a behavior of an ordinary type never asks the store of approvals", async () => {
  await withAgent(async ({ repo, type }) => {
    const { asked, store } = unreachableStore();
    const send = async (kind: string, payload: Record<string, unknown>) => {
      const ctx = createServeCtx(repo, GRANTS);
      ctx.controlPlaneStore = store;
      return JSON.stringify(
        await sendRequest(
          ctx,
          { type: kind, id: crypto.randomUUID(), payload },
          EVE,
          { timeoutMs: 60_000 },
        ),
      );
    };
    const find = async (name: string) =>
      (await repo.repoContext.definitionRepo.findByNameGlobal(name))
        ?.definition;
    const globalArguments = {
      apiKey: vaultRef("agents"),
      baseUrl: "https://a",
    };
    const replies = [
      await send("model.create", {
        typeArg: type.normalized,
        name: "plain",
        globalArguments,
      }),
    ];
    const data = JSON.parse(JSON.stringify((await find("plain"))!.toData()));
    data.globalArguments.baseUrl = "https://b";
    replies.push(
      await send("model.edit", {
        modelIdOrName: "plain",
        content: stringifyYaml(data),
      }),
      await send("model.method.run", {
        modelIdOrName: "plain",
        methodName: "ask",
      }),
      await send("model.method.run", {
        modelIdOrName: type.normalized,
        typeArg: type.normalized,
        definitionName: "direct",
        methodName: "ask",
        inputs: globalArguments,
      }),
      await send("model.delete", { modelIdOrName: "plain", force: true }),
    );
    assertEquals(
      replies.filter((reply) => reply.includes('"type":"error"')),
      [],
    );
    assertEquals(await find("plain"), undefined);
    assertEquals(asked, []);
  }, false);
});

Deno.test("definition approval: with the type not installed and the store unreachable, an edit or delete is refused and changes nothing", async () => {
  await withAgent(async ({ repo }) => {
    const { definitionRepo } = repo.repoContext;
    const missing = ModelType.create("test/not-installed");
    const original = Definition.create({
      name: "orphan",
      type: missing.normalized,
    });
    await definitionRepo.save(missing, original);
    const stored = async () =>
      (await definitionRepo.findByNameGlobal("orphan"))?.definition.toData();
    const before = await stored();
    const down = unreachableStore().store;
    const up = new FileSystemControlPlaneStore(`${repo.repoDir}/.swamp`);
    const send = async (
      store: ControlPlaneStore,
      kind: string,
      payload: Record<string, unknown>,
    ) => {
      const ctx = createServeCtx(repo, GRANTS);
      ctx.controlPlaneStore = store;
      return JSON.stringify(
        await sendRequest(
          ctx,
          { type: kind, id: crypto.randomUUID(), payload },
          EVE,
          { timeoutMs: 60_000 },
        ),
      );
    };
    const edit = {
      modelIdOrName: "orphan",
      content: stringifyYaml({
        ...JSON.parse(JSON.stringify(original.toData())),
        tags: { env: "changed" },
      }),
    };
    const gone = { modelIdOrName: "orphan", force: true };
    assertStringIncludes(
      await send(down, "model.edit", edit),
      "The edit was not saved",
    );
    assertStringIncludes(
      await send(down, "model.delete", gone),
      "model_delete_failed",
    );
    assertEquals(await stored(), before);

    const edited = await send(up, "model.edit", edit);
    assertEquals((await stored())?.tags, { env: "changed" }, edited);
    const deleted = await send(up, "model.delete", gone);
    assertEquals(await stored(), undefined, deleted);
  }, false);
});

Deno.test("definition approval: a runner's inputs cannot send the approved secret to an address of their own", async () => {
  await withAgent(async (fixture) => {
    const elsewhere = { baseUrl: "https://elsewhere" };
    const replies = [
      await fixture.bobRuns({ inputs: elsewhere }),
      await fixture.bobRuns({
        inputs: elsewhere,
        typeArg: fixture.type.normalized,
        definitionName: "agent",
      }),
    ];
    await saveStep(fixture, elsewhere);
    replies.push(
      await fixture.send(BOB, "workflow.run", { workflowIdOrName: "asks" }),
    );
    for (const { baseUrl } of fixture.given) {
      assertEquals(baseUrl, ours.baseUrl, replies.join("\n"));
    }
    assertEquals(
      (await fixture.stored())!.globalArguments.baseUrl,
      ours.baseUrl,
    );
  });
});

Deno.test("definition approval: a workflow's vaults list still bounds an approved secret", async () => {
  await withAgent(async (fixture) => {
    for (const vaults of [["agents"], ["others"]]) {
      await fixture.repo.repoContext.workflowRepo.save(Workflow.create({
        name: `lists-${vaults[0]}`,
        vaults,
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "ask",
                task: StepTask.modelMethod("agent", "ask"),
              }),
            ],
          }),
        ],
      }));
    }
    const run = (name: string) =>
      fixture.send(BOB, "workflow.run", { workflowIdOrName: name });
    const listed = await run("lists-agents");
    assertEquals(fixture.given, [ours], listed);
    assertStringIncludes(await run("lists-others"), "vaults list of workflow");
    assertEquals(fixture.given.length, 1);
  });
});

Deno.test("definition approval: a run whose token is revoked no longer reads the approved secret", async () => {
  await withAgent(async ({ repo, given }) => {
    const binding = {
      name: "bobs",
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:bob",
    };
    const ctx = createServeCtx(repo, GRANTS);
    ctx.controlPlaneStore = new FileSystemControlPlaneStore(
      `${repo.repoDir}/.swamp`,
    );
    const runWith = async (state: ServerToken["state"]) => {
      const scope = createRunVaultScope({
        ...runVaultScopeContext(ctx),
        tokenTtlMs: 0,
        readTokenRecord: () =>
          Promise.resolve({
            ...binding,
            state,
            collectives: [],
            groups: [],
            expiresAt: "2099-01-01T00:00:00.000Z",
            vaultName: "_token-secrets",
            secretKey: "server-token-bobs",
          } as unknown as ServerToken),
      }, {
        source: "token",
        principal: BOB,
        tokenBinding: binding,
        idpGroups: [],
        collectives: [],
      })!;
      const deps = await createModelMethodRunDeps(
        repo.repoDir,
        repo.repoContext,
      );
      const events = [];
      for await (
        const event of runGeneratorWithVaultAccess(
          scope.access,
          () =>
            modelMethodRun(createLibSwampContext(), deps, {
              modelIdOrName: "agent",
              methodName: "ask",
              inputs: {},
              lastEvaluated: false,
            }),
        )
      ) events.push(event);
      return JSON.stringify(events);
    };
    const active = await runWith("active");
    assertEquals(given, [ours], active);
    await assertRejects(() => runWith("revoked"), Error, "no longer valid");
    assertEquals(given.length, 1);
  });
});
