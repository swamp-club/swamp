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
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
} from "@std/assert";
import { Command } from "@cliffy/command";
import { z } from "zod";
import {
  createModelMethodRunCommand,
  MODEL_METHOD_RUN_SYNTAX,
} from "../src/cli/commands/model_method_run.ts";
import { registerCompletionTypes } from "../src/cli/completion_types.ts";
import {
  resetImplicitServeRouting,
  setImplicitServeRouting,
} from "../src/cli/remote_run.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { SERVE_MEMBER_MODEL_TYPE } from "../src/domain/models/serve/serve_member_names.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../src/domain/models/serve/serve_share_names.ts";
import { DefinitionNameTakenError } from "../src/domain/definitions/definition_name_taken.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type Client,
  endCommand,
  refuseServe,
  refuseServeWhile,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
  writeCommand,
  writeInOpenCommand,
} from "./serve_upstream_fixtures.ts";
import type { GrantSpec } from "./serve_upstream_server.ts";

await initializeLogging({});

// alice-token authenticates as user:caller
const ALICE_ALL: readonly GrantSpec[] = [
  {
    user: "caller",
    actions: ["read", "write", "run"],
    kind: "model",
    pattern: "*",
  },
  { user: "caller", actions: ["read", "write"], kind: "data", pattern: "*" },
];

function registerMethods(
  type: ModelType,
  onRun?: (method: string) => void,
): void {
  modelRegistry.invalidateType(type);
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      out: {
        description: "One data version per run",
        schema: z.object({ body: z.string() }),
        lifetime: "infinite",
        garbageCollection: 10,
      },
    },
    methods: {
      write: {
        description: "Writes one data version",
        kind: "update",
        arguments: z.object({}),
        execute: async (_args, context) => {
          onRun?.("write");
          return {
            dataHandles: [
              await context.writeResource!("out", "out", { body: "x" }),
            ],
          };
        },
      },
      look: {
        description: "Reads nothing",
        kind: "read",
        arguments: z.object({}),
        execute: () => {
          onRun?.("look");
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  });
}

/** a member's run in this thread; the error it ended with, if any */
async function run(
  scratch: Scratch,
  client: Client,
  serve: Serve,
  args: readonly string[],
): Promise<unknown> {
  const exitCode = Deno.exitCode;
  try {
    await withClientEnv(
      scratch,
      serveEnv(serve, "alice-token"),
      ["model", "method", "run"],
      async () => {
        const root = registerCompletionTypes(new Command())
          .globalOption("--json", "JSON output") as unknown as Command;
        root.command(
          "cmd",
          createModelMethodRunCommand(MODEL_METHOD_RUN_SYNTAX),
        );
        setImplicitServeRouting(false);
        try {
          await root.parse([
            "cmd",
            ...args,
            "--json",
            "--repo-dir",
            client.repoDir,
          ]);
        } finally {
          resetImplicitServeRouting();
          await endCommand();
        }
      },
    );
    return Deno.exitCode !== exitCode && Deno.exitCode !== 0
      ? new Error(`exit code ${Deno.exitCode}`)
      : undefined;
  } catch (error) {
    return error;
  } finally {
    Deno.exitCode = exitCode;
  }
}

/** a member whose copy was current before another saved `name`, and its id */
async function staleMember(
  scratch: Scratch,
  serve: Serve,
  name: string,
): Promise<{ runner: Client; id: string }> {
  const creator = await scratch.client("creator", { managedConfig: true });
  const runner = await scratch.client("runner", { managedConfig: true });
  const env = serveEnv(serve, "alice-token");
  await writeCommand(
    scratch,
    runner,
    env,
    (repos) =>
      repos.definitionRepo.save(
        serve.modelType,
        Definition.create({ name: "warm", globalArguments: {} }),
      ),
  );
  const saved = Definition.create({ name, globalArguments: {} });
  await writeCommand(
    scratch,
    creator,
    env,
    (repos) => repos.definitionRepo.save(serve.modelType, saved),
  );
  return { runner, id: saved.id };
}

/** the commits of a run's data, which serve keys under the behavior's id */
async function dataCommitsOf(serve: Serve, id: string) {
  return (await serve.log()).filter((entry) =>
    entry.keys.some((key) => key.includes(`/${id}/`))
  );
}

Deno.test({
  name:
    "team-mode run: a member runs by name a behavior another member just saved, catching up first and holding its lock (swamp-club#5478)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const { runner, id } = await staleMember(scratch, serve, "fresh");
      assertEquals(
        await run(scratch, runner, serve, ["fresh", "write"]),
        undefined,
      );
      const landed = await dataCommitsOf(serve, id);
      assertEquals(landed.length, 1, JSON.stringify(await serve.log()));
      // under the behavior's lease: a lockless run lands with no fence
      assert(landed[0].leaseFence !== undefined, JSON.stringify(landed[0]));
    });
  },
});

Deno.test({
  name:
    "team-mode run: a member's direct run of a type under a name another member just saved runs that behavior, never creating a second (swamp-club#5478)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const { runner, id } = await staleMember(scratch, serve, "named");
      assertEquals(
        await run(scratch, runner, serve, [
          `@${serve.modelType.normalized}`,
          "write",
          "named",
        ]),
        undefined,
      );
      const landed = await dataCommitsOf(serve, id);
      assertEquals(landed.length, 1, JSON.stringify(await serve.log()));
      assert(landed[0].leaseFence !== undefined, JSON.stringify(landed[0]));
    });
  },
});

/** runs `land` once `fn` has looked its name up, just before it creates it */
async function beforeCreate<T>(
  land: (type: ModelType) => Promise<void>,
  fn: () => Promise<T>,
): Promise<T> {
  const { saveCreated } = YamlDefinitionRepository.prototype;
  let landed = false;
  YamlDefinitionRepository.prototype.saveCreated = async function (
    type,
    definition,
  ) {
    if (!landed) {
      landed = true;
      await land(type);
    }
    return await saveCreated.call(this, type, definition);
  };
  try {
    const result = await fn();
    assert(landed, "the run reached its create");
    return result;
  } finally {
    YamlDefinitionRepository.prototype.saveCreated = saveCreated;
  }
}

async function newBehaviorRun(
  method: "write" | "look",
  options: { serveDown: boolean; sendAfter?: boolean },
) {
  const ran: string[] = [];
  let error: unknown;
  let log: Awaited<ReturnType<Serve["log"]>> = [];
  await withScratch(async (scratch) => {
    const serve = await scratch.serve({
      grants: ALICE_ALL,
      managedConfig: true,
    });
    registerMethods(serve.modelType, (name) => ran.push(name));
    const runner = await scratch.client("runner", { managedConfig: true });
    await writeCommand(
      scratch,
      runner,
      serveEnv(serve, "alice-token"),
      (repos) =>
        repos.definitionRepo.save(
          serve.modelType,
          Definition.create({ name: "warm", globalArguments: {} }),
        ),
    );
    const go = () =>
      run(scratch, runner, serve, [
        `@${serve.modelType.normalized}`,
        method,
        "unborn",
      ]);
    error = options.serveDown
      ? (await refuseServe(serve.origin, go)).result
      : await go();
    // the next command that writes sends what an offline one queued
    if (options.sendAfter) {
      await writeCommand(
        scratch,
        runner,
        serveEnv(serve, "alice-token"),
        (repos) =>
          repos.definitionRepo.save(
            serve.modelType,
            Definition.create({ name: "after", globalArguments: {} }),
          ),
      );
    }
    log = await serve.log();
  });
  const named = log.filter((entry) =>
    entry.keys.some((key) =>
      key.startsWith("auto-definitions/") && key.endsWith("/unborn.yaml")
    )
  );
  const data = log.filter((entry) =>
    entry.keys.some((key) => key.includes("/out/1/"))
  );
  return { ran, error, named, data };
}

Deno.test({
  name:
    "team-mode run: a member's first run of a new name lands its definition, then its data under the behavior's lease",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { ran, error, named, data } = await newBehaviorRun("write", {
      serveDown: false,
    });
    assertEquals(error, undefined);
    assertEquals(ran, ["write"]);
    assertEquals(named.length, 1);
    assertEquals(data.length, 1);
    assert(data[0].leaseFence !== undefined, JSON.stringify(data[0]));
  },
});

Deno.test({
  name:
    "team-mode run: with serve unreachable, a first run that changes things is refused before its method and leaves nothing to send",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { ran, error, named, data } = await newBehaviorRun("write", {
      serveDown: true,
      sendAfter: true,
    });
    assert(String(error).includes("unborn does not exist yet"), String(error));
    assertEquals({ ran, named, data }, { ran: [], named: [], data: [] });
  },
});

Deno.test({
  name:
    "team-mode run: with serve unreachable, a first run that only reads still runs",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { ran, error } = await newBehaviorRun("look", {
      serveDown: true,
    });
    assertEquals(error, undefined);
    assertEquals(ran, ["look"]);
  },
});

Deno.test({
  name:
    "team-mode run: a first run that loses serve while it creates its behavior never runs, and suggests no lease on it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      const ran: string[] = [];
      registerMethods(serve.modelType, (name) => ran.push(name));
      const runner = await scratch.client("runner", { managedConfig: true });
      let cutOff = false;
      const refusal = refuseServeWhile(serve.origin);
      const registered = modelRegistry.get(serve.modelType)!;
      modelRegistry.invalidateType(serve.modelType);
      modelRegistry.register({
        ...registered,
        // parsed as the run creates the definition, just before it is saved
        globalArguments: z.object({}).superRefine(() => {
          cutOff = true;
          refusal.refuse();
        }),
      });
      let error: unknown;
      try {
        error = await run(scratch, runner, serve, [
          `@${serve.modelType.normalized}`,
          "write",
          "unborn",
        ]);
      } finally {
        refusal[Symbol.dispose]();
      }
      assert(cutOff, "serve was cut off during the run");
      assert(String(error).includes("could not reach serve"), String(error));
      assertEquals(ran, []);
      assertEquals(String(error).includes("lease acquire"), false);
    });
  },
});

Deno.test({
  name:
    "team-mode run: serve takes one auto-definition per name, whichever member's lands first",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const env = serveEnv(serve, "alice-token");
      const outcomes: string[] = [];
      for (const member of ["first", "second"]) {
        const client = await scratch.client(member, { managedConfig: true });
        try {
          await writeCommand(
            scratch,
            client,
            env,
            (repos) =>
              repos.definitionRepo.saveCreated!(
                serve.modelType,
                Definition.create({ name: "shared", globalArguments: {} }),
              ),
          );
          outcomes.push("landed");
        } catch (error) {
          outcomes.push(`refused: ${error}`);
        }
      }
      const named = (await serve.log()).filter((entry) =>
        entry.keys.some((key) => key.endsWith("/shared.yaml"))
      );
      assertEquals(named.length, 1, JSON.stringify({ outcomes, named }));
    });
  },
});

Deno.test({
  name:
    "team-mode run: a member whose create loses the name to another member's runs once, on the behavior that has it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      const ran: string[] = [];
      registerMethods(serve.modelType, (method) => ran.push(method));
      const winner = await scratch.client("winner", { managedConfig: true });
      const loser = await scratch.client("loser", { managedConfig: true });
      const saved = Definition.create({ name: "raced", globalArguments: {} });
      assertEquals(
        await beforeCreate(
          (type) =>
            writeInOpenCommand(
              scratch,
              winner,
              serveEnv(serve, "alice-token"),
              (repos) => repos.definitionRepo.saveCreated!(type, saved),
            ),
          () =>
            run(scratch, loser, serve, [
              `@${serve.modelType.normalized}`,
              "write",
              "raced",
            ]),
        ),
        undefined,
      );
      assertEquals(ran, ["write"]);
      const log = await serve.log();
      const data = log.filter((e) => e.keys.some((k) => k.includes("/out/1/")));
      assertEquals(data.length, 1, JSON.stringify(log));
      assertEquals(
        (await dataCommitsOf(serve, saved.id)).length,
        1,
        JSON.stringify(log),
      );
    });
  },
});

Deno.test({
  name:
    "team-mode run: serve refuses an auto-definition whose name another holds under another type",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const env = serveEnv(serve, "alice-token");
      const otherType = ModelType.create(`${serve.modelType.normalized}-other`);
      registerMethods(otherType);
      const first = await scratch.client("first", { managedConfig: true });
      const second = await scratch.client("second", { managedConfig: true });
      const shared = () =>
        Definition.create({ name: "shared", globalArguments: {} });
      // the second's copy is from before the first landed, so only serve knows
      const refusal = await assertRejects(() =>
        writeCommand(scratch, second, env, async (repos) => {
          await writeInOpenCommand(
            scratch,
            first,
            env,
            (other) =>
              other.definitionRepo.saveCreated!(serve.modelType, shared()),
          );
          await repos.definitionRepo.saveCreated!(otherType, shared());
        })
      );
      assertInstanceOf(refusal, DefinitionNameTakenError, String(refusal));
      const named = (await serve.log()).filter((entry) =>
        entry.keys.some((key) => key.endsWith("/shared.yaml"))
      );
      assertEquals(named.length, 1, JSON.stringify(named));
    });
  },
});

Deno.test({
  name:
    "team-mode write: serve takes a member's and its shares' records of one name, and refuses a second of either type",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      const env = serveEnv(serve, "alice-token");
      const first = await scratch.client("first", { managedConfig: true });
      const second = await scratch.client("second", { managedConfig: true });
      const save = (client: Client, type: ModelType) =>
        writeCommand(
          scratch,
          client,
          env,
          (repos) =>
            repos.definitionRepo.saveCreated!(
              type,
              Definition.create({ name: "edge-1", globalArguments: {} }),
            ),
        );
      await save(first, SERVE_MEMBER_MODEL_TYPE);
      await save(second, SERVE_SHARE_MODEL_TYPE);
      const third = await scratch.client("third", { managedConfig: true });
      for (const type of [SERVE_MEMBER_MODEL_TYPE, SERVE_SHARE_MODEL_TYPE]) {
        const refusal = await assertRejects(() => save(third, type));
        assertInstanceOf(refusal, DefinitionNameTakenError, String(refusal));
      }
      const named = (await serve.log()).filter((entry) =>
        entry.keys.some((key) => key.endsWith("/edge-1.yaml"))
      );
      assertEquals(named.length, 2, JSON.stringify(named));
    });
  },
});

Deno.test({
  name:
    "team-mode run: a first run of a name held by a behavior the member may not read is told so, and runs nothing",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      const ran: string[] = [];
      registerMethods(serve.modelType, (method) => ran.push(method));
      const env = serveEnv(serve, "alice-token");
      const owner = await scratch.client("owner", { managedConfig: true });
      await writeCommand(
        scratch,
        owner,
        env,
        (repos) =>
          repos.definitionRepo.saveCreated!(
            serve.modelType,
            Definition.create({ name: "hidden", globalArguments: {} }),
          ),
      );
      await serve.setGrants([
        { ...ALICE_ALL[0], actions: ["write", "run"] },
        { ...ALICE_ALL[0], actions: ["read"], pattern: "own-*" },
        ALICE_ALL[1],
      ]);
      const member = await scratch.client("member", { managedConfig: true });
      const error = await run(scratch, member, serve, [
        `@${serve.modelType.normalized}`,
        "write",
        "hidden",
      ]);
      assert(
        String(error).includes("already has the name hidden") &&
          String(error).includes("may not have read access"),
        String(error),
      );
      assertEquals(ran, []);
    });
  },
});

Deno.test({
  name:
    "team-mode run: a create serve refuses is reported as refused when serve is lost right after",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const env = serveEnv(serve, "alice-token");
      const first = await scratch.client("first", { managedConfig: true });
      const second = await scratch.client("second", { managedConfig: true });
      const shared = () =>
        Definition.create({ name: "shared", globalArguments: {} });
      const realFetch = globalThis.fetch;
      let watching = false;
      let lost = 0;
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!watching || new URL(url).origin !== serve.origin) {
          return await realFetch(input, init);
        }
        if (lost > 0) {
          lost++;
          throw new Error("serve is lost");
        }
        const response = await realFetch(input, init);
        if (url.includes("/commits") && response.status >= 400) lost = 1;
        return response;
      };
      let refusal: unknown;
      try {
        await writeCommand(scratch, second, env, async (repos) => {
          await writeInOpenCommand(
            scratch,
            first,
            env,
            (other) =>
              other.definitionRepo.saveCreated!(serve.modelType, shared()),
          );
          watching = true;
          await repos.definitionRepo.saveCreated!(serve.modelType, shared())
            .catch((error) => refusal = error);
          watching = false;
        });
      } finally {
        globalThis.fetch = realFetch;
      }
      assert(lost > 1, "the catch-up after the refusal asked serve");
      assertInstanceOf(refusal, DefinitionNameTakenError, String(refusal));
    });
  },
});

Deno.test({
  name:
    "team-mode run: a first run whose name a behavior created by name takes uses that behavior, and so does the next run",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: ALICE_ALL,
        managedConfig: true,
      });
      const ran: string[] = [];
      registerMethods(serve.modelType, (method) => ran.push(method));
      const creator = await scratch.client("creator", { managedConfig: true });
      const runner = await scratch.client("runner", { managedConfig: true });
      const saved = Definition.create({ name: "raced", globalArguments: {} });
      const go = () =>
        run(scratch, runner, serve, [
          `@${serve.modelType.normalized}`,
          "write",
          "raced",
        ]);
      const error = await beforeCreate(
        (type) =>
          writeInOpenCommand(
            scratch,
            creator,
            serveEnv(serve, "alice-token"),
            (repos) => repos.definitionRepo.save(type, saved),
          ),
        go,
      );
      assertEquals(error, undefined);
      assertEquals(ran, ["write"]);
      assertEquals((await dataCommitsOf(serve, saved.id)).length, 1);
      assertEquals(await go(), undefined);
      assertEquals(ran, ["write", "write"]);
      assertEquals((await dataCommitsOf(serve, saved.id)).length, 2);
    });
  },
});
