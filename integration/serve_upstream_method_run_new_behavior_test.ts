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
import type { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type Client,
  endCommand,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
  writeCommand,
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

function registerMethods(type: ModelType): void {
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
        execute: async (_args, context) => ({
          dataHandles: [
            await context.writeResource!("out", "out", { body: "x" }),
          ],
        }),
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
      // its data lands under the definition the other member saved, leased
      const landed = await dataCommitsOf(serve, id);
      assertEquals(landed.length, 1, JSON.stringify(await serve.log()));
      assert(landed[0].leaseFence !== undefined, JSON.stringify(landed[0]));
    });
  },
});
