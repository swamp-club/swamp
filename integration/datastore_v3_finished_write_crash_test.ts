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
import { assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import {
  acquireModelLocks,
  createModelLock,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { v3CatalogPath } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import {
  initializeV3Datastore,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  type Client,
  dataOf,
  json,
  latestOf,
  readCommand,
  type Scratch,
  type Serve,
  serveEnv,
  withScratch,
  writeCommand,
} from "./serve_upstream_fixtures.ts";
import { onThisHost } from "./killed_writer_host.ts";

await initializeLogging({});

const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));
const TYPE = ModelType.create("test/finished");

function src(path: string): string {
  return JSON.stringify(toFileUrl(join(REPO_ROOT, ...path.split("/"))).href);
}

interface Repo {
  readonly repoDir: string;
  readonly datastorePath: string;
  readonly modelId: string;
}

// the body runs in one open unit, then blocks, so only a SIGKILL ends it
function child({ repoDir, modelId }: Repo, body: string): string {
  return `
import ${src("src/domain/models/models.ts")};
import { join } from "@std/path";
import { initializeLogging } from ${
    src("src/infrastructure/logging/logger.ts")
  };
import { ModelType } from ${src("src/domain/models/model_type.ts")};
import { requireInitializedRepoUnlocked } from ${
    src("src/cli/repo_context.ts")
  };
import { checkpointOpenUnitOfWork, runInRootUnitOfWork } from ${
    src("src/infrastructure/persistence/repo_unit_of_work.ts")
  };
import { Data } from ${src("src/domain/data/data.ts")};
import { dataOf, json } from ${src("integration/serve_upstream_fixtures.ts")};
setInterval(() => {}, 1000);
await initializeLogging({});
${onThisHost()}
const type = ModelType.create(${JSON.stringify(TYPE.normalized)});
const modelId = ${JSON.stringify(modelId)};
const { repoContext } = await requireInitializedRepoUnlocked({
  repoDir: ${JSON.stringify(repoDir)},
  outputMode: "json",
});
const repo = repoContext.unifiedDataRepo;
const streamingOf = (name) =>
  Data.create({
    name,
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 100,
    streaming: true,
    tags: { type: "log" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
  });
const save = (name, value) =>
  repo.save(type, modelId, dataOf(name), value instanceof Uint8Array ? value : json(value));
await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
${body}
  console.log("READY");
  await new Promise(() => {});
});
`;
}

async function runChildAndKill(program: string): Promise<void> {
  const process = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    cwd: REPO_ROOT,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    // a hang guard, not a timing assertion
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const stderr = new Response(process.stderr).text();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(program));
  await writer.close();
  const stdout = process.stdout.pipeThrough(new TextDecoderStream())
    .getReader();
  let text = "";
  while (!/^READY$/m.test(text)) {
    const { value, done } = await stdout.read();
    if (done) break;
    text += value;
  }
  if (/^READY$/m.test(text)) process.kill("SIGKILL");
  await stdout.cancel();
  const status = await process.status;
  assertEquals(status.signal, "SIGKILL", `${text}\n${await stderr}`);
  await stderr;
}

async function initCheckout(
  repoDir: string,
  datastorePath: string,
): Promise<void> {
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
    `${marker.trimEnd()}\ndatastore:\n  type: filesystem\n  path: ${
      JSON.stringify(datastorePath)
    }\n  format: 3\n`,
  );
}

async function secondCheckout(repo: Repo): Promise<Repo> {
  const repoDir = `${repo.repoDir}-other`;
  await initCheckout(repoDir, repo.datastorePath);
  return { ...repo, repoDir };
}

async function withRepo(fn: (repo: Repo) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-finished-write-" }),
  );
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await initCheckout(repoDir, datastorePath);
    await fn({ repoDir, datastorePath, modelId: crypto.randomUUID() });
  } finally {
    await closeV3Datastores();
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function writing<T>(
  { repoDir }: Repo,
  fn: (repos: RepositoryContext) => Promise<T>,
): Promise<T> {
  try {
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    return await runInRootUnitOfWork(
      repoContext,
      { flush: undefined },
      () => fn(repoContext),
    );
  } finally {
    await closeV3Datastores();
  }
}

async function reading<T>(
  { repoDir }: Repo,
  fn: (repos: RepositoryContext) => Promise<T>,
): Promise<T> {
  try {
    const { repoContext } = await requireInitializedRepoReadOnly({
      repoDir,
      outputMode: "json",
    });
    return await fn(repoContext);
  } finally {
    await closeV3Datastores();
  }
}

function latest(repo: Repo, name: string) {
  return reading(repo, (repos) => latestOf(repos, TYPE, repo.modelId, name));
}

function save(repo: Repo, name: string, value: unknown) {
  return writing(repo, (repos) =>
    repos.unifiedDataRepo.save(
      TYPE,
      repo.modelId,
      dataOf(name),
      json(value),
    ));
}

/** straight from commits.db, so a file only this checkout has never counts */
function commitCount({ datastorePath }: Repo): number {
  using db = new DatabaseSync(join(datastorePath, "commits.db"));
  return (db.prepare("SELECT COUNT(*) AS n FROM commits").get() as {
    n: number;
  }).n;
}

function finishedRows({ repoDir }: Repo): number {
  using db = new DatabaseSync(v3CatalogPath(repoDir));
  return (db.prepare("SELECT COUNT(*) AS n FROM catalog_finished_writes")
    .get() as { n: number }).n;
}

function posix(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, ignore: Deno.build.os === "windows", fn });
}

posix(
  "finished writes: a read-only command after a SIGKILL still finds what the killed writer wrote, and the next write takes the next version",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(child(
        repo,
        `await save("a", { n: 1 }); await save("a", { n: 2 }); await save("b", { n: 9 });
       await save("big", new Uint8Array(300_000).fill(65));`,
      ));
      assertEquals(await latest(repo, "a"), { version: 2, content: '{"n":2}' });
      assertEquals(await latest(repo, "b"), { version: 1, content: '{"n":9}' });
      assertEquals((await latest(repo, "big"))?.content, "A".repeat(300_000));
      assertEquals(finishedRows(repo), 0);
      assertEquals((await save(repo, "a", { n: 3 })).version, 3);
    }),
);

posix(
  "finished writes: a writing command commits them before its own",
  () =>
    withRepo(async (repo) => {
      await save(repo, "a", { n: 1 });
      await runChildAndKill(child(repo, `await save("a", { n: 2 });`));
      assertEquals((await save(repo, "a", { n: 3 })).version, 3);
      assertEquals(
        await reading(
          repo,
          (repos) =>
            repos.unifiedDataRepo.listVersions(TYPE, repo.modelId, "a"),
        ),
        [1, 2, 3],
      );
    }),
);

posix(
  "finished writes: content its metadata does not describe is removed, not committed",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(child(
        repo,
        `await save("whole", { n: 1 });
       await save("torn", { n: 1 });
       const path = repo.getContentPath(type, modelId, "torn", 1);
       await Deno.writeTextFile(path, "half an append", { append: true });`,
      ));
      assertEquals((await latest(repo, "whole"))?.version, 1);
      assertEquals(await latest(repo, "torn"), null);
    }),
);

posix(
  "finished writes: when the newest version is left out, latest names the newest one kept",
  () =>
    withRepo(async (repo) => {
      await save(repo, "a", { n: 1 });
      await runChildAndKill(child(
        repo,
        `await save("a", { n: 2 }); await save("a", { n: 3 });
       const path = repo.getContentPath(type, modelId, "a", 3);
       await Deno.writeTextFile(path, "half an append", { append: true });`,
      ));
      assertEquals(await latest(repo, "a"), { version: 2, content: '{"n":2}' });
      const other = await secondCheckout(repo);
      assertEquals(await latest(other, "a"), {
        version: 2,
        content: '{"n":2}',
      });
    }),
);

posix(
  "finished writes: a version the killed writer deleted again stays deleted",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(child(
        repo,
        `await save("a", { n: 1 }); await save("b", { n: 1 });
       await repo.delete(type, modelId, "a");`,
      ));
      assertEquals(await latest(repo, "a"), null);
      assertEquals((await latest(repo, "b"))?.version, 1);
    }),
);

posix(
  "finished writes: while another run holds the behavior they wait, and the first command after it commits them",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(child(repo, `await save("a", { n: 1 });`));
      const lock = await createModelLock(
        { type: "filesystem", path: repo.datastorePath, format: 3 },
        TYPE.normalized,
        repo.modelId,
      );
      await lock.acquire();
      try {
        const before = commitCount(repo);
        await latest(repo, "a");
        assertEquals(commitCount(repo), before);
      } finally {
        await lock.release();
        await closeV3Datastores();
      }
      assertEquals(await latest(repo, "a"), { version: 1, content: '{"n":1}' });
      assertEquals((await save(repo, "a", { n: 2 })).version, 2);
    }),
);

posix(
  "finished writes: a version committed at a checkpoint and deleted since by another checkout is not brought back",
  () =>
    withRepo(async (repo) => {
      const other = await secondCheckout(repo);
      await runChildAndKill(child(
        repo,
        `await save("a", { n: 1 }); await save("a", { n: 2 });
       await checkpointOpenUnitOfWork(repoContext);`,
      ));
      await writing(other, (repos) =>
        repos.unifiedDataRepo.delete(TYPE, repo.modelId, "a", 1));
      const versions = (of: Repo) =>
        reading(of, (repos) =>
          repos.unifiedDataRepo.listVersions(TYPE, repo.modelId, "a"));
      await save(repo, "b", { n: 1 });
      assertEquals(await versions(repo), [2]);
      assertEquals(await versions(other), [2]);
    }),
);

posix(
  "finished writes: of many behaviors a killed writer wrote, all are committed, and one another run holds defers the rest of the cleanup without losing any",
  () =>
    withRepo(async (repo) => {
      const ids = Array.from({ length: 30 }, () => crypto.randomUUID());
      await runChildAndKill(child(
        repo,
        `for (const id of ${JSON.stringify(ids)}) {
         await repo.save(type, id, dataOf("a"), json({ id }));
       }`,
      ));
      const contents = () =>
        reading(repo, async (repos) => {
          const found: (string | undefined)[] = [];
          for (const id of ids) {
            found.push((await latestOf(repos, TYPE, id, "a"))?.content);
          }
          return found;
        });
      const expected = ids.map((id) => JSON.stringify({ id }));
      const lock = await createModelLock(
        { type: "filesystem", path: repo.datastorePath, format: 3 },
        TYPE.normalized,
        ids[7],
      );
      await lock.acquire();
      try {
        assertEquals(await contents(), expected);
        assertEquals(finishedRows(repo), 1);
      } finally {
        await lock.release();
        await closeV3Datastores();
      }
      assertEquals(await contents(), expected);
      assertEquals(finishedRows(repo), 0);
      const other = await secondCheckout(repo);
      assertEquals(
        (await reading(other, (repos) => latestOf(repos, TYPE, ids[7], "a")))
          ?.content,
        expected[7],
      );
    }),
);

type Op =
  | { readonly kind: "save" | "append"; readonly name: string }
  | { readonly kind: "delete"; readonly name: string; readonly pick: number }
  | { readonly kind: "checkpoint" };

const arbName = fc.constantFrom("a", "b");
const arbOps: fc.Arbitrary<Op[]> = fc.array(
  fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        kind: fc.constant("save" as const),
        name: arbName,
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("append" as const),
        name: arbName,
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("delete" as const),
        name: arbName,
        pick: fc.nat(9),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant("checkpoint" as const) }),
    },
  ),
  { minLength: 1, maxLength: 10 },
);

/** what must survive: every finished save, and no uncommitted change to a committed version */
function survivors(ops: readonly PlannedOp[]): Record<string, string> {
  const live = new Map<string, string>();
  let committed = new Map<string, string>();
  for (const op of ops) {
    if (op.kind === "checkpoint") committed = new Map(live);
    else if (op.kind === "delete") live.delete(op.at);
    else if (op.kind === "save") live.set(op.at, op.text);
    else live.set(op.at, live.get(op.at)! + op.text);
  }
  return Object.fromEntries(new Map([...live, ...committed]));
}

type PlannedOp =
  | { readonly kind: "checkpoint" }
  | {
    readonly kind: "save" | "append" | "delete";
    readonly name: string;
    readonly version: number;
    readonly at: string;
    readonly text: string;
  };

/** picks versions here, so the child and the model apply one script */
function planned(ops: readonly Op[]): PlannedOp[] {
  const next = new Map<string, number>();
  const live = new Map<string, number[]>();
  const plan: PlannedOp[] = [];
  for (const [i, op] of ops.entries()) {
    if (op.kind === "checkpoint") {
      plan.push(op);
      continue;
    }
    const { kind, name } = op;
    const versions = live.get(name) ?? [];
    let version: number;
    if (kind === "save") {
      version = (next.get(name) ?? 0) + 1;
      next.set(name, version);
      live.set(name, [...versions, version]);
    } else {
      if (versions.length === 0) continue;
      // the last version stays, since a name with none left changes identity
      if (kind === "delete" && versions.length === 1) continue;
      version = op.kind !== "delete"
        ? versions[versions.length - 1]
        : versions[op.pick % (versions.length - 1)];
      if (kind === "delete") {
        live.set(name, versions.filter((v) => v !== version));
      }
    }
    plan.push({ kind, name, version, at: `${name}/${version}`, text: `${i};` });
  }
  return plan;
}

posix(
  "finished writes: whatever a killed writer did, each version it finished survives and nothing half-done to a committed one does",
  () =>
    withRepo(async (repo) => {
      // one child runs every history, each on a behavior of its own; they share
      // its unit, so one checkpoint falls at the same point of all of them
      const histories = fc.sample(arbOps, 40).map((ops) => {
        const plan = planned(ops);
        const at = plan.findIndex((op) => op.kind === "checkpoint");
        const steps = plan.filter((op) => op.kind !== "checkpoint");
        const cut = at === -1 ? 0 : at;
        return {
          id: crypto.randomUUID(),
          before: steps.slice(0, cut),
          after: steps.slice(cut),
        };
      });
      await runChildAndKill(child(
        repo,
        `const bytes = (text) => new TextEncoder().encode(text);
       const histories = ${JSON.stringify(histories)};
       const apply = async (id, plan) => {
         for (const op of plan) {
           if (op.kind === "save") {
             const saved = await repo.save(type, id, streamingOf(op.name), bytes(op.text));
             if (saved.version !== op.version) throw new Error("version " + saved.version + " for " + JSON.stringify(op));
           } else if (op.kind === "append") await repo.append(type, id, op.name, bytes(op.text));
           else await repo.delete(type, id, op.name, op.version);
         }
       };
       for (const { id, before } of histories) await apply(id, before);
       await checkpointOpenUnitOfWork(repoContext);
       for (const { id, after } of histories) await apply(id, after);`,
      ));
      const found = await reading(repo, async (repos) => {
        const all: Record<string, string>[] = [];
        for (const { id } of histories) {
          const of: Record<string, string> = {};
          for (const name of ["a", "b"]) {
            for (
              const version of await repos.unifiedDataRepo.listVersions(
                TYPE,
                id,
                name,
              )
            ) {
              const content = await repos.unifiedDataRepo.getContent(
                TYPE,
                id,
                name,
                version,
              );
              of[`${name}/${version}`] = new TextDecoder().decode(content!);
            }
          }
          all.push(of);
        }
        return all;
      });
      for (const [i, { before, after }] of histories.entries()) {
        const plan = [...before, { kind: "checkpoint" as const }, ...after];
        assertEquals(found[i], survivors(plan), JSON.stringify(plan));
      }
    }),
);

Deno.test("finished writes: a command that ends commits once and leaves no record behind", () =>
  withRepo(async (repo) => {
    const before = commitCount(repo);
    await writing(repo, async (repos) => {
      for (let n = 0; n < 5; n++) {
        await repos.unifiedDataRepo.save(
          TYPE,
          repo.modelId,
          dataOf("a"),
          json({ n }),
        );
      }
      assertEquals(finishedRows(repo), 5);
    });
    assertEquals(commitCount(repo) - before, 1);
    assertEquals(finishedRows(repo), 0);
  }));

const FIRST_RUN_NAME = "first-run";

// what a first run by type does before its method body: the type resolver a
// workflow step uses creates the definition, then the run writes under its id
function firstRunChild(repo: Repo, body: string): string {
  return child(
    repo,
    `const { z } = await import("zod");
     const { modelRegistry } = await import(${
      src("src/domain/models/model.ts")
    });
     const { createDirectTypeResolver } = await import(${
      src("src/cli/direct_type_resolver.ts")
    });
     modelRegistry.register({
       type,
       version: "2026.01.01.1",
       globalArguments: z.object({ region: z.string() }),
       methods: { open: { description: "d", arguments: z.object({}), execute: () => Promise.resolve({}) } },
     });
     const resolve = createDirectTypeResolver(${
      JSON.stringify(repo.repoDir)
    }, repoContext);
     const run = async (region) =>
       (await resolve(type.normalized, ${
      JSON.stringify(FIRST_RUN_NAME)
    }, "open", { region })).definition.id;
     const id = await run("one");
     const write = (name) => repo.save(type, id, dataOf(name), json({ n: 1 }));
     ${body}`,
  );
}

async function firstRunDefinition(
  repo: Repo,
): Promise<{ id: string; region: unknown } | null> {
  return await reading(repo, async (repos) => {
    const found = await repos.definitionRepo.findByNameGlobal(FIRST_RUN_NAME);
    return found === null ? null : {
      id: found.definition.id,
      region: found.definition.globalArguments.region,
    };
  });
}

// another behavior's command, so recovery runs before the name is looked up
async function recoverWithAnotherWrite(repo: Repo): Promise<void> {
  await save({ ...repo, modelId: crypto.randomUUID() }, "other", { n: 0 });
}

posix(
  "first run: a SIGKILL after its data is written leaves the definition with the id that data is under, for every checkout",
  () =>
    withRepo(async (repo) => {
      const other = await secondCheckout(repo);
      await runChildAndKill(firstRunChild(repo, `await write("out");`));
      await recoverWithAnotherWrite(repo);
      for (const checkout of [repo, other]) {
        const found = await firstRunDefinition(checkout);
        assertEquals(found?.region, "one");
        assertEquals(
          await latest({ ...checkout, modelId: found!.id }, "out"),
          { version: 1, content: '{"n":1}' },
        );
      }
    }),
);

posix(
  "first run: a SIGKILL after only the durable lifecycle intent leaves the definition the intent is under",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(firstRunChild(
        repo,
        `await repo.saveNow(type, id, dataOf("_lifecycle_intent"), json({ settled: false }));`,
      ));
      await recoverWithAnotherWrite(repo);
      const found = await firstRunDefinition(repo);
      assertEquals(found?.region, "one");
      assertEquals(
        (await latest({ ...repo, modelId: found!.id }, "_lifecycle_intent"))
          ?.version,
        1,
      );
    }),
);

posix(
  "first run: a SIGKILL before any data leaves a definition the next run can use",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(firstRunChild(repo, ""));
      await recoverWithAnotherWrite(repo);
      assertEquals((await firstRunDefinition(repo))?.region, "one");
    }),
);

posix(
  "first run: an edit the killed command had not committed is undone, and the definition and its data stay",
  () =>
    withRepo(async (repo) => {
      await runChildAndKill(
        firstRunChild(repo, `await write("out"); await run("two");`),
      );
      await recoverWithAnotherWrite(repo);
      const found = await firstRunDefinition(repo);
      assertEquals(found?.region, "one");
      assertEquals(
        (await latest({ ...repo, modelId: found!.id }, "out"))?.version,
        1,
      );
    }),
);

function newDefinition(id: string, region: string): Definition {
  return Definition.create({
    id,
    name: FIRST_RUN_NAME,
    type: TYPE.normalized,
    globalArguments: { region },
  });
}

function autoDefinitions(
  repo: Pick<Repo, "repoDir">,
  repos: RepositoryContext,
): YamlDefinitionRepository {
  return new YamlDefinitionRepository(
    repo.repoDir,
    undefined,
    repos.autoDefinitionsDir,
    false,
    repos.markDirty,
  );
}

Deno.test("first run: the definition commits ahead of its data and adds no commit", () =>
  withRepo(async (repo) => {
    const before = commitCount(repo);
    await writing(repo, async (repos) => {
      await autoDefinitions(repo, repos).save(
        TYPE,
        newDefinition(repo.modelId, "one"),
      );
      assertEquals(commitCount(repo) - before, 1);
      await repos.unifiedDataRepo.save(
        TYPE,
        repo.modelId,
        dataOf("out"),
        json({ n: 1 }),
      );
      assertEquals(commitCount(repo) - before, 1);
    });
    assertEquals(commitCount(repo) - before, 2);
  }));

Deno.test("first run: a definition edited later in the same command commits its last edit, through a catch-up", () =>
  withRepo(async (repo) => {
    const other = await secondCheckout(repo);
    await save({ ...other, modelId: crypto.randomUUID() }, "peer", { n: 0 });
    try {
      const ctx = await requireInitializedRepoUnlocked({
        repoDir: repo.repoDir,
        outputMode: "json",
      });
      await runInRootUnitOfWork(
        ctx.repoContext,
        { flush: undefined },
        async () => {
          const definitions = autoDefinitions(repo, ctx.repoContext);
          await definitions.save(TYPE, newDefinition(repo.modelId, "one"));
          await definitions.save(TYPE, newDefinition(repo.modelId, "two"));
          // taking a behavior's lock catches the checkout up
          const locks = await acquireModelLocks(
            ctx.datastoreConfig,
            [{ modelType: TYPE.normalized, modelId: crypto.randomUUID() }],
            repo.repoDir,
            ctx.syncService,
            ctx.repoContext.catalogStore,
            () => {},
            { repoContext: ctx.repoContext },
          );
          await locks.release();
          const found = await definitions.findByName(TYPE, FIRST_RUN_NAME);
          assertEquals(found?.globalArguments.region, "two");
        },
      );
    } finally {
      await closeV3Datastores();
    }
    for (const checkout of [repo, other]) {
      assertEquals(await firstRunDefinition(checkout), {
        id: repo.modelId,
        region: "two",
      });
    }
  }));

Deno.test("first run: a unit that discards its failed work keeps the new definition and drops the data", () =>
  withRepo(async (repo) => {
    const other = await secondCheckout(repo);
    await assertRejects(
      async () => {
        try {
          const { repoContext } = await requireInitializedRepoUnlocked({
            repoDir: repo.repoDir,
            outputMode: "json",
          });
          await runInRootUnitOfWork(repoContext, {
            flush: () => Promise.resolve(),
            pushWhen: "completed",
          }, async () => {
            await autoDefinitions(repo, repoContext).save(
              TYPE,
              newDefinition(repo.modelId, "one"),
            );
            await repoContext.unifiedDataRepo.save(
              TYPE,
              repo.modelId,
              dataOf("out"),
              json({ n: 1 }),
            );
            throw new Error("the run failed");
          });
        } finally {
          await closeV3Datastores();
        }
      },
      Error,
      "the run failed",
    );
    for (const checkout of [repo, other]) {
      assertEquals(await firstRunDefinition(checkout), {
        id: repo.modelId,
        region: "one",
      });
      assertEquals(await latest(checkout, "out"), null);
    }
    await save(repo, "out", { n: 2 });
    assertEquals(await latest(other, "out"), {
      version: 1,
      content: '{"n":2}',
    });
  }));

// a member's command that holds the behavior's lease at serve when it is killed
function memberChild(
  scratch: Scratch,
  serve: Serve,
  member: Client,
  modelId: string = serve.models.web,
  create = "",
): string {
  return `
import ${src("src/domain/models/models.ts")};
import { initializeLogging } from ${
    src("src/infrastructure/logging/logger.ts")
  };
import { ModelType } from ${src("src/domain/models/model_type.ts")};
import { acquireModelLocks, requireInitializedRepoUnlocked } from ${
    src("src/cli/repo_context.ts")
  };
import { runInRootUnitOfWork } from ${
    src("src/infrastructure/persistence/repo_unit_of_work.ts")
  };
import { dataOf, json, withClientEnv } from ${
    src("integration/serve_upstream_fixtures.ts")
  };
setInterval(() => {}, 1000);
await initializeLogging({});
${onThisHost()}
const type = ModelType.create(${JSON.stringify(serve.modelType.normalized)});
const modelId = ${JSON.stringify(modelId)};
const repoDir = ${JSON.stringify(member.repoDir)};
await withClientEnv(
  ${JSON.stringify({ configDir: scratch.configDir })},
  ${JSON.stringify(serveEnv(serve, "alice-token"))},
  ["model", "method"],
  async () => {
    const ctx = await requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
    await acquireModelLocks(
      ctx.datastoreConfig,
      [{ modelType: type.normalized, modelId }],
      repoDir,
      ctx.syncService,
      ctx.repoContext.catalogStore,
      () => {},
      { repoContext: ctx.repoContext },
    );
    await runInRootUnitOfWork(ctx.repoContext, { flush: undefined }, async () => {
      ${create}
      await ctx.repoContext.unifiedDataRepo.save(type, modelId, dataOf("out"), json({ n: 1 }));
      console.log("READY");
      await new Promise(() => {});
    });
  },
);
`;
}

Deno.test({
  name:
    "finished writes: a killed team member's version stays readable there, and its next writing command commits it at serve",
  ignore: Deno.build.os === "windows",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({});
      const member = await scratch.client("a");
      const other = await scratch.client("b");
      const env = serveEnv(serve, "alice-token");
      const out = (client: Client) =>
        readCommand(
          scratch,
          client,
          env,
          (repos) => latestOf(repos, serve.modelType, serve.models.web, "out"),
        );
      await runChildAndKill(memberChild(scratch, serve, member));

      const landedBefore = (await serve.log()).length;
      assertEquals(await out(member), { version: 1, content: '{"n":1}' });
      assertEquals((await serve.log()).length, landedBefore);

      const saved = await writeCommand(
        scratch,
        member,
        env,
        (repos) =>
          repos.unifiedDataRepo.save(
            serve.modelType,
            serve.models.web,
            dataOf("out"),
            json({ n: 2 }),
          ),
      );
      assertEquals(saved.version, 2);
      assertEquals(await out(other), { version: 2, content: '{"n":2}' });
      const first = (await serve.log()).flatMap((entry) => entry.keys)
        .filter((key) => key.endsWith("/out/1/raw"));
      assertEquals(first.length, 1);
    });
  },
});

Deno.test({
  name:
    "first run: a killed team member's new definition is at serve with its data after the member's next writing command",
  ignore: Deno.build.os === "windows",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({});
      const member = await scratch.client("a");
      const other = await scratch.client("b");
      const env = serveEnv(serve, "alice-token");
      const id = crypto.randomUUID();
      await runChildAndKill(memberChild(
        scratch,
        serve,
        member,
        id,
        `const { YamlDefinitionRepository } = await import(${
          src("src/infrastructure/persistence/yaml_definition_repository.ts")
        });
      const { Definition } = await import(${
          src("src/domain/definitions/definition.ts")
        });
      await new YamlDefinitionRepository(repoDir, undefined, ctx.repoContext.autoDefinitionsDir, false, ctx.repoContext.markDirty)
        .save(type, Definition.create({ id: modelId, name: ${
          JSON.stringify(FIRST_RUN_NAME)
        }, type: type.normalized }));`,
      ));
      await writeCommand(
        scratch,
        member,
        env,
        (repos) =>
          repos.unifiedDataRepo.save(
            serve.modelType,
            serve.models.web,
            dataOf("next"),
            json({ n: 2 }),
          ),
      );
      for (const client of [member, other]) {
        const found = await readCommand(
          scratch,
          client,
          env,
          (repos) => repos.definitionRepo.findByNameGlobal(FIRST_RUN_NAME),
        );
        assertEquals<string | undefined>(found?.definition.id, id);
        assertEquals(
          await readCommand(
            scratch,
            client,
            env,
            (repos) => latestOf(repos, serve.modelType, id, "out"),
          ),
          { version: 1, content: '{"n":1}' },
        );
      }
    });
  },
});
