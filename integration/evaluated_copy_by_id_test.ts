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
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Command } from "@cliffy/command";
import { z } from "zod";
import {
  createModelMethodRunCommand,
  MODEL_METHOD_RUN_SYNTAX,
} from "../src/cli/commands/model_method_run.ts";
import {
  createModelCreateCommand,
  MODEL_CREATE_SYNTAX,
} from "../src/cli/commands/model_create.ts";
import { requireInitializedRepo } from "../src/cli/repo_context.ts";
import { registerCompletionTypes } from "../src/cli/completion_types.ts";
import {
  resetImplicitServeRouting,
  setImplicitServeRouting,
} from "../src/cli/remote_run.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type Client,
  endCommand,
  MEMBER,
  refuseServe,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
  writeCommand,
} from "./serve_upstream_fixtures.ts";
import { dirname, join } from "@std/path";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelChanges } from "../src/domain/datastore_v3/repository_changes.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  runInUnitOfWork,
  stageTyped,
} from "../src/infrastructure/persistence/unit_of_work_scope.ts";

await initializeLogging({});

function registerMethods(type: ModelType): void {
  modelRegistry.invalidateType(type);
  const execute = async (
    _args: unknown,
    // deno-lint-ignore no-explicit-any
    context: any,
  ) => ({
    dataHandles: [await context.writeResource("out", "out", { body: "x" })],
  });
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
      // runs offline for a new name, as only a read method may
      look: {
        description: "Looks, and records what it saw",
        kind: "read",
        arguments: z.object({}),
        execute,
      },
    },
  });
}

/** a member's command in this thread; fails with the error it ended with */
async function member(
  scratch: Scratch,
  client: Client,
  serve: Serve,
  path: readonly string[],
  args: readonly string[],
): Promise<void> {
  const exitCode = Deno.exitCode;
  try {
    await withClientEnv(
      scratch,
      serveEnv(serve, "alice-token"),
      [...path],
      async () => {
        const root = registerCompletionTypes(new Command())
          .globalOption("--json", "JSON output") as unknown as Command;
        root.command(
          "cmd",
          path.at(-1) === "create"
            ? createModelCreateCommand(MODEL_CREATE_SYNTAX)
            : createModelMethodRunCommand(MODEL_METHOD_RUN_SYNTAX),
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
    assert(
      Deno.exitCode === exitCode || Deno.exitCode === 0,
      `exit code ${Deno.exitCode}`,
    );
  } finally {
    Deno.exitCode = exitCode;
  }
}

Deno.test({
  name:
    "team mode: a name created offline and by another member meanwhile has one holder, which runs from both checkouts, and nothing recorded under the refused one is sent (swamp-club#6580)",
  // serve runs in a worker, and the client keeps its connections pooled
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({
        grants: [
          ...MEMBER,
          { user: "caller", actions: ["admin"], kind: "access", pattern: "*" },
        ],
        managedConfig: true,
      });
      registerMethods(serve.modelType);
      const type = `@${serve.modelType.normalized}`;
      const first = await scratch.client("first", { managedConfig: true });
      const second = await scratch.client("second", { managedConfig: true });
      const look = (client: Client, name: string) =>
        member(scratch, client, serve, ["model", "method", "run"], [
          type,
          "look",
          name,
        ]);
      const runNamed = (client: Client, name: string) =>
        member(scratch, client, serve, ["model", "method", "run"], [
          name,
          "look",
        ]);

      await look(first, "warm");
      await refuseServe(serve.origin, () => look(first, "shared"));
      await member(scratch, second, serve, ["model", "create"], [
        serve.modelType.normalized,
        "shared",
      ]);
      // the next command sends what was saved offline
      await look(first, "warm");

      await runNamed(second, "shared");
      await runNamed(first, "shared");
      const log = await serve.log();
      const definitions = new Set(
        log.flatMap(({ partition, keys }) =>
          keys.some((key) =>
              key.startsWith("auto-definitions/") ||
              key.startsWith("config/models/")
            )
            ? [partition]
            : []
        ),
      );
      assertEquals(
        [...definitions].filter((one) => one.startsWith("definition--")).length,
        1,
        "only warm was created by running it",
      );
      const behaviors = new Set(
        log.filter(({ partition }) => partition.startsWith("model--"))
          .map(({ partition }) => partition),
      );
      assertEquals(behaviors.size, 2, "warm and the one shared");
      const copies = log.flatMap(({ partition, keys }) =>
        keys.filter((key) => key.startsWith("definitions-evaluated/"))
          .map((key) => ({ partition, key }))
      );
      // warm twice, and shared from each checkout
      assertEquals(copies.length, 4);
      for (const { partition, key } of copies) {
        assert(key.endsWith(`/${partition.slice(-36)}.yaml`), key);
      }
    });
  },
});

/** leaves the copy under the name, as a swamp before swamp-club#6580 wrote it */
async function saveAsOlderSwamp(
  scratch: Scratch,
  client: Client,
  serve: Serve,
  name: string,
  keepsId: boolean,
): Promise<void> {
  await withClientEnv(
    scratch,
    serveEnv(serve, "alice-token"),
    ["model", "method"],
    async () => {
      try {
        const { repoContext: repos } = await requireInitializedRepo({
          repoDir: client.repoDir,
          outputMode: "json",
        });
        const type = serve.modelType;
        const { definition } =
          (await repos.definitionRepo.findByNameGlobal(name))!;
        const byId = join(
          dirname(repos.evaluatedDefinitionRepo.getPath(type, definition.id)),
          `${definition.id}.yaml`,
        );
        const bytes = await Deno.readFile(byId);
        await Deno.writeFile(join(dirname(byId), `${name}.yaml`), bytes);
        if (!keepsId) await Deno.remove(byId);
        const changes = new ModelChanges(type, definition.id);
        const key = (file: string) =>
          RecordKey.create(`definitions-evaluated/${type.normalized}/${file}`);
        // no root: this swamp's would remove the copy again at its end
        const unit = repos.commitLog!.openUnit();
        await runInUnitOfWork(
          unit,
          () =>
            stageTyped(repos.markDirty, () => [
              changes.writeEvaluatedDefinition(key(`${name}.yaml`), bytes),
              ...(keepsId ? [] : [
                changes.removeEvaluatedDefinition(key(`${definition.id}.yaml`)),
              ]),
            ]),
        );
        await unit.commit();
      } finally {
        await endCommand();
      }
    },
  );
}

async function rename(
  scratch: Scratch,
  client: Client,
  serve: Serve,
  from: string,
  to: string,
): Promise<void> {
  await writeCommand(
    scratch,
    client,
    serveEnv(serve, "alice-token"),
    async (repos) => {
      const { definition, type } =
        (await repos.definitionRepo.findByNameGlobal(from))!;
      await repos.definitionRepo.save(
        type,
        Definition.fromData({ ...definition.toData(), name: to }),
      );
    },
  );
}

/** the evaluated copies each commit since `seen` names, by file */
async function copiesSince(serve: Serve, seen: number): Promise<string[][]> {
  return (await serve.log()).slice(seen).map(({ keys }) =>
    keys.filter((key) => key.startsWith("definitions-evaluated/"))
      .map((key) => key.split("/").at(-1)!).sort()
  ).filter((keys) => keys.length > 0);
}

async function copiesOnDisk(client: Client, serve: Serve): Promise<string[]> {
  const dir = join(
    client.repoDir,
    ".swamp",
    "definitions-evaluated",
    serve.modelType.normalized,
  );
  return (await Array.fromAsync(Deno.readDir(dir))).map(({ name }) => name)
    .sort();
}

for (const keepsId of [false, true]) {
  Deno.test({
    name:
      `team mode: a run removes the copies an older swamp kept under this behavior's current and former names, after its data (one under the id ${
        keepsId ? "too" : "gone"
      }) (swamp-club#6580)`,
    // serve runs in a worker, and the client keeps its connections pooled
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await withScratch(async (scratch) => {
        const serve = await scratch.serve({
          grants: MEMBER,
          managedConfig: true,
        });
        registerMethods(serve.modelType);
        const client = await scratch.client("only", { managedConfig: true });
        const run = (name: string, ...rest: string[]) =>
          member(scratch, client, serve, ["model", "method", "run"], [
            name,
            "look",
            ...rest,
          ]);
        const seen = async () => (await serve.log()).length;
        await member(scratch, client, serve, ["model", "create"], [
          serve.modelType.normalized,
          "before",
        ]);
        await run("before");
        const [byId] = await copiesOnDisk(client, serve);

        await saveAsOlderSwamp(scratch, client, serve, "before", true);
        await rename(scratch, client, serve, "before", "warm");
        let start = await seen();
        await run("warm");
        assertEquals(await copiesSince(serve, start), [[byId], [
          "before.yaml",
        ]]);
        assertEquals(await copiesOnDisk(client, serve), [byId]);

        await saveAsOlderSwamp(scratch, client, serve, "warm", keepsId);
        start = await seen();
        if (keepsId) {
          await assertRejects(
            () => run("warm", "--last-evaluated"),
            Error,
            "two saved evaluations",
          );
        } else {
          // a replay saves the copy it ran, so it removes the older one too
          await run("warm", "--last-evaluated");
        }
        if (keepsId) await run("warm");
        assertEquals(await copiesSince(serve, start), [[byId], ["warm.yaml"]]);
        assertEquals(await copiesOnDisk(client, serve), [byId]);

        start = await seen();
        await run("warm", "--last-evaluated");
        await run("warm");
        assertEquals(await copiesSince(serve, start), [[byId], [byId]]);
      });
    },
  });
}
