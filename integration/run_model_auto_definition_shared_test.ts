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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { SERVE_MEMBER_MODEL_TYPE } from "../src/domain/models/serve/serve_member_names.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../src/domain/models/serve/serve_share_names.ts";
import { Data } from "../src/domain/data/data.ts";
import type { FilesystemDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createDirectTypeResolver } from "../src/cli/direct_type_resolver.ts";
import { DefinitionNameTakenError } from "../src/domain/definitions/definition_name_taken.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { startProcessHost } from "./process_host.ts";
import { createWorkerModelRunDeps } from "../src/libswamp/worker/run_deps.ts";

await initializeLogging({});

type Ctx = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

async function initRepo(repoDir: string, datastorePath: string) {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    marker.trimEnd() + "\n" + [
      "datastore:",
      "  type: filesystem",
      `  path: ${JSON.stringify(datastorePath)}`,
      "  format: 3",
    ].join("\n") + "\n",
  );
}

function open(repoDir: string): Promise<Ctx> {
  return requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

interface Fixture {
  datastore: FilesystemDatastoreConfig;
  repoA: string;
  repoB: string;
  parentType: ModelType;
  childType: ModelType;
  otherType: ModelType;
  childName: string;
}

async function withClones(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const parentType = ModelType.create(`test/run-model-parent-${suffix}`);
  const childType = ModelType.create(`test/run-model-child-${suffix}`);
  const childName = `item-${suffix}`;
  const otherType = ModelType.create(`test/run-model-other-${suffix}`);
  for (const type of [childType, otherType]) {
    modelRegistry.register({
      type,
      version: "2026.01.01.1",
      methods: {
        ping: {
          description: "does nothing",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
    });
  }
  modelRegistry.register({
    type: parentType,
    version: "2026.01.01.1",
    methods: {
      spawn: {
        description: "creates the child on first use",
        arguments: z.object({}),
        execute: async (_args, context) => {
          const result = await context.runModel!({
            modelType: childType.normalized,
            name: childName,
            method: "ping",
          });
          if (!result.ok) throw new Error(result.error.message);
          return {};
        },
      },
    },
  });
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-run-model-shared-" }),
  );
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoA = join(dir, "a");
    const repoB = join(dir, "b");
    await initRepo(repoA, datastorePath);
    await initRepo(repoB, datastorePath);
    await fn({
      datastore: { type: "filesystem", path: datastorePath },
      repoA,
      repoB,
      parentType,
      childType,
      otherType,
      childName,
    });
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync();
    modelRegistry.invalidateType(parentType);
    modelRegistry.invalidateType(childType);
    modelRegistry.invalidateType(otherType);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

// each clone authors its own parent; only the child is created on first use
async function spawnFrom(ctx: Ctx, repoDir: string, f: Fixture) {
  const parentName = `parent-${crypto.randomUUID().slice(0, 8)}`;
  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: undefined },
    () =>
      ctx.repoContext.definitionRepo.save(
        f.parentType,
        Definition.create({ name: parentName, globalArguments: {} }),
      ),
  );
  const deps = await createWorkerModelRunDeps(repoDir, ctx.repoContext);
  const errors: string[] = [];
  await runInRootUnitOfWork(ctx.repoContext, { flush: undefined }, async () => {
    for await (
      const event of modelMethodRun(
        libSwampContextForRepo(ctx.repoContext),
        deps,
        {
          modelIdOrName: parentName,
          methodName: "spawn",
          inputs: {},
          lastEvaluated: false,
          skipAllReports: true,
        },
      )
    ) {
      if (event.kind === "error") errors.push(JSON.stringify(event));
    }
  });
  assertEquals(errors, []);
}

async function childIds(ctx: Ctx, f: Fixture): Promise<string[]> {
  return (await ctx.repoContext.definitionRepo.findAllIncludingAutoGlobal())
    .filter((entry) => entry.definition.name === f.childName)
    .map((entry) => entry.definition.id);
}

Deno.test("runModel: a behavior created by type on one clone is the one another clone sharing the v3 datastore finds and uses, not a second behavior of the same name", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    await spawnFrom(a, f.repoA, f);
    const created = await childIds(a, f);
    assertEquals(created.length, 1, "clone A created the child once");
    await closeV3Datastores();

    const b = await open(f.repoB);
    assertEquals(await childIds(b, f), created, "clone B finds A's child");
    await spawnFrom(b, f.repoB, f);
    assertEquals(
      await childIds(b, f),
      created,
      "clone B reuses A's child instead of creating its own",
    );
    await closeV3Datastores();

    for (const repo of [f.repoA, f.repoB]) {
      const childFile = join(
        repo,
        "models",
        f.childType.toDirectoryPath(),
        `${f.childName}.yaml`,
      );
      assert(!(await exists(childFile)), `${childFile} was written`);
    }
  });
});

Deno.test("runModel: a clone that opened before another one created a behavior by type uses that behavior, not a second one of the same name", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    await spawnFrom(a, f.repoA, f);
    const created = await childIds(a, f);
    assertEquals(created.length, 1, "clone A created the child once");
    await spawnFrom(b, f.repoB, f);
    assertEquals(await childIds(b, f), created, "clone B uses A's child");
  });
});

/** what a workflow step of a type and a name does before its method runs */
async function resolveFrom(
  ctx: Ctx,
  repoDir: string,
  type: ModelType,
  name: string,
): Promise<string> {
  const resolve = createDirectTypeResolver(repoDir, ctx.repoContext);
  let id = "";
  await runInRootUnitOfWork(ctx.repoContext, { flush: undefined }, async () => {
    id =
      (await resolve(type.normalized, name, "ping", {}, undefined, new Set()))
        .definition.id;
  });
  return id;
}

function create(ctx: Ctx, type: ModelType, definition: Definition) {
  return runInRootUnitOfWork(
    ctx.repoContext,
    { flush: undefined },
    () => ctx.repoContext.definitionRepo.saveCreated!(type, definition),
  );
}

async function idsNamed(ctx: Ctx, name: string): Promise<string[]> {
  return (await ctx.repoContext.definitionRepo.findAllIncludingAutoGlobal())
    .filter((entry) => entry.definition.name === name)
    .map((entry) => entry.definition.id);
}

Deno.test("workflow step by type: a clone that opened before another one created the name uses that behavior", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const id = await resolveFrom(a, f.repoA, f.childType, f.childName);
    assertEquals(await resolveFrom(b, f.repoB, f.childType, f.childName), id);
    assertEquals(await idsNamed(b, f.childName), [id]);
  });
});

Deno.test("workflow step by type: clones that create ten names at the same moment agree on one behavior for each", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const names = Array.from({ length: 10 }, (_, i) => `${f.childName}-${i}`);
    const pairs = await Promise.all(names.map((name) =>
      Promise.all([
        resolveFrom(a, f.repoA, f.childType, name),
        resolveFrom(b, f.repoB, f.childType, name),
      ])
    ));
    for (const [first, second] of pairs) assertEquals(first, second);
  });
});

Deno.test("workflow step by type: a name another clone just created under another type is refused", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const id = await resolveFrom(a, f.repoA, f.childType, f.childName);
    await assertRejects(
      () => resolveFrom(b, f.repoB, f.otherType, f.childName),
      Error,
      f.childName,
    );
    assertEquals(await idsNamed(b, f.childName), [id]);
  });
});

for (
  const [kind, name] of [["a filename", "taken"], [
    "no filename",
    "@acme/taken",
  ]]
) {
  Deno.test(`saveCreated: a clone whose lookup was before another's create is refused and leaves nothing, for a name that is ${kind}`, async () => {
    await withClones(async (f) => {
      const a = await open(f.repoA);
      const b = await open(f.repoB);
      const winner = Definition.create({ name, globalArguments: {} });
      const loser = Definition.create({ name, globalArguments: {} });
      await create(a, f.childType, winner);
      await assertRejects(
        () => create(b, f.childType, loser),
        DefinitionNameTakenError,
      );
      assertEquals(await idsNamed(b, name), [winner.id]);
      await closeV3Datastores();
      assertEquals(await idsNamed(await open(f.repoB), name), [winner.id]);
    });
  });
}

Deno.test("saveCreated: a create past a compacted history leaves the clone's copy complete, and commits what its command had staged", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const named = (name: string) =>
      Definition.create({ name, globalArguments: {} });
    const [folded, byId, made] = [
      named("folded"),
      named("@acme/folded"),
      named("made"),
    ];
    await create(a, f.childType, folded);
    await create(a, f.childType, byId);
    const { commitStore } = v3DatastoreFor(f.repoA, f.datastore);
    await commitStore.compactHistory(Number.MAX_SAFE_INTEGER, {
      fence: commitStore.writerFence()!,
    });
    const modelId = crypto.randomUUID();
    await runInRootUnitOfWork(b.repoContext, { flush: undefined }, async () => {
      await b.repoContext.unifiedDataRepo.save(
        f.childType,
        modelId,
        Data.create({
          name: "staged",
          contentType: "text/plain",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
        }),
        new TextEncoder().encode("kept"),
      );
      await b.repoContext.definitionRepo.saveCreated!(f.childType, made);
    });
    assertEquals(
      v3DatastoreFor(f.repoB, f.datastore).readModel.isComplete(),
      true,
    );
    await assertRejects(
      () => create(b, f.childType, named(byId.name)),
      DefinitionNameTakenError,
    );
    const staged = (ctx: Ctx) =>
      ctx.repoContext.unifiedDataRepo.getContent(
        f.childType,
        modelId,
        "staged",
        1,
      );
    assertEquals(new TextDecoder().decode((await staged(b))!), "kept");
    await closeV3Datastores();
    const again = await open(f.repoA);
    assertEquals(new TextDecoder().decode((await staged(again))!), "kept");
    for (const { name, id } of [folded, byId, made]) {
      assertEquals(await idsNamed(again, name), [id]);
    }
  });
});

Deno.test("saveCreated: a hub's member and that member's shares keep one name each under their own type, and a second member of the name is refused", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const named = () =>
      Definition.create({ name: "edge-1", globalArguments: {} });
    const [member, share] = [named(), named()];
    await create(a, SERVE_MEMBER_MODEL_TYPE, member);
    await create(b, SERVE_SHARE_MODEL_TYPE, share);
    await assertRejects(
      () => create(b, SERVE_MEMBER_MODEL_TYPE, named()),
      DefinitionNameTakenError,
    );
    await assertRejects(
      () => create(b, f.childType, named()),
      DefinitionNameTakenError,
    );
    assertEquals(
      (await idsNamed(b, "edge-1")).sort(),
      [member.id, share.id].sort(),
    );
  });
});

Deno.test("workflow step by type: a name whose behavior another clone deleted is created again under a new id", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const first = await resolveFrom(a, f.repoA, f.childType, f.childName);
    const found = await a.repoContext.definitionRepo.findByNameGlobal(
      f.childName,
    );
    await runInRootUnitOfWork(
      a.repoContext,
      { flush: undefined },
      () =>
        a.repoContext.definitionRepo.delete(f.childType, found!.definition.id),
    );
    const second = await resolveFrom(b, f.repoB, f.childType, f.childName);
    assert(second !== first, "the deleted id came back");
    assertEquals(await idsNamed(b, f.childName), [second]);
  });
});

Deno.test("workflow step by type: a create that died after its commit, before its file, is found again under its id", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const write = Deno.rename;
    Deno.rename = (from, to) =>
      String(to).endsWith(`${f.childName}.yaml`)
        ? Promise.reject(new Error("the process died here"))
        : write(from, to);
    try {
      await assertRejects(
        () => resolveFrom(a, f.repoA, f.childType, f.childName),
        Error,
        "died here",
      );
    } finally {
      Deno.rename = write;
    }
    await closeV3Datastores();
    const b = await open(f.repoB);
    const id = await resolveFrom(b, f.repoB, f.childType, f.childName);
    await closeV3Datastores();
    const again = await open(f.repoA);
    assertEquals(
      await resolveFrom(again, f.repoA, f.childType, f.childName),
      id,
    );
    assertEquals(await idsNamed(again, f.childName), [id]);
  });
});

/** a clone's command in a process of its own, open before any of them creates */
function startClone(repoDir: string, type: ModelType) {
  const messages: { opened?: true; ids?: string[]; failed?: string }[] = [];
  const next = async (what: string) => {
    await waitFor(() => messages.length > 0, what, { timeoutMs: 60_000 });
    const message = messages.shift()!;
    assertEquals(message.failed, undefined, what);
    return message;
  };
  const host = startProcessHost<
    readonly string[] | "open" | "close",
    typeof messages[number]
  >(
    "clone",
    (post) => {
      let ctx: Ctx;
      const handle = async (request: readonly string[] | "open" | "close") => {
        if (request === "open") {
          ctx = await open(repoDir);
          return post({ opened: true });
        }
        if (request === "close") {
          await closeV3Datastores();
          return post({});
        }
        const ids: string[] = [];
        for (const name of request) {
          ids.push(await resolveFrom(ctx, repoDir, type, name));
        }
        post({ ids });
      };
      return (request) => {
        handle(request).catch((error) => post({ failed: String(error) }));
      };
    },
    (message) => void messages.push(message),
  );
  return {
    async open() {
      host.postMessage("open");
      await next("the clone opens");
    },
    async create(names: readonly string[]) {
      host.postMessage(names);
      return (await next("the clone creates")).ids!;
    },
    async close() {
      host.postMessage("close");
      await next("the clone closes");
      host.terminate();
    },
  };
}

Deno.test("workflow step by type: two processes that create ten names at the same moment agree on one behavior for each", async () => {
  await withClones(async (f) => {
    const clones = [f.repoA, f.repoB].map((r) => startClone(r, f.childType));
    const names = Array.from({ length: 10 }, (_, i) => `${f.childName}-${i}`);
    try {
      for (const clone of clones) await clone.open();
      const [first, second] = await Promise.all(
        clones.map((clone) => clone.create(names)),
      );
      assertEquals(first, second);
      assertEquals(new Set(first).size, names.length);
    } finally {
      for (const clone of clones) await clone.close();
    }
  });
});

Deno.test("workflow step by type: a run that loses the name at its commit uses the winner's behavior without the global argument it leaves out", async () => {
  await withClones(async (f) => {
    const type = ModelType.create(`${f.childType.normalized}-args`);
    modelRegistry.register({
      type,
      version: "2026.01.01.1",
      globalArguments: z.object({
        region: z.string(),
        force: z.boolean().optional(),
      }),
      methods: {
        ping: {
          description: "does nothing",
          arguments: z.object({}),
          execute: () => Promise.resolve({}),
        },
      },
    });
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const resolve = createDirectTypeResolver(f.repoB, b.repoContext);
    const winner = Definition.create({
      name: f.childName,
      globalArguments: { region: "us", force: true },
    });
    const { saveCreated } = YamlDefinitionRepository.prototype;
    let raced = false;
    YamlDefinitionRepository.prototype.saveCreated = async function (
      ...args
    ) {
      if (!raced) {
        raced = true;
        await create(a, type, winner);
      }
      return await saveCreated.apply(this, args);
    };
    try {
      await runInRootUnitOfWork(
        b.repoContext,
        { flush: undefined },
        async () => {
          const { definition } = await resolve(
            type.normalized,
            f.childName,
            "ping",
            {},
            { region: "us" },
            new Set(),
          );
          assertEquals(definition.id, winner.id);
          assertEquals(definition.globalArguments, { region: "us" });
        },
      );
    } finally {
      YamlDefinitionRepository.prototype.saveCreated = saveCreated;
      modelRegistry.invalidateType(type);
    }
    assert(raced, "the run reached its create");
    await closeV3Datastores();
    const stored = (await (await open(f.repoA)).repoContext.definitionRepo
      .findAllIncludingAutoGlobal())
      .filter((entry) => entry.definition.name === f.childName);
    assertEquals(
      stored.map(({ definition }) => [
        definition.id,
        definition.globalArguments,
      ]),
      [[winner.id, { region: "us" }]],
    );
  });
});

Deno.test("workflow step by type: a run that loses the name to a behavior created by name keeps its own, and the next run uses the named one", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    const b = await open(f.repoB);
    const name = f.childName;
    const named = Definition.create({ name, globalArguments: {} });
    const { saveCreated } = YamlDefinitionRepository.prototype;
    let raced = false;
    YamlDefinitionRepository.prototype.saveCreated = async function (
      type,
      definition,
    ) {
      if (!raced) {
        raced = true;
        await runInRootUnitOfWork(
          a.repoContext,
          { flush: undefined },
          () => a.repoContext.definitionRepo.save(type, named),
        );
      }
      return await saveCreated.call(this, type, definition);
    };
    let first: string;
    try {
      first = await resolveFrom(b, f.repoB, f.childType, name);
    } finally {
      YamlDefinitionRepository.prototype.saveCreated = saveCreated;
    }
    assert(raced, "the run reached its create");
    assert(first !== named.id, "the run found the named behavior");
    await closeV3Datastores();
    // clone A's checkout has the named behavior's file
    const again = await open(f.repoA);
    assertEquals(
      await resolveFrom(again, f.repoA, f.childType, name),
      named.id,
    );
  });
});
