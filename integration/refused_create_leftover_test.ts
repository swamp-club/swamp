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

// what a create refused for good leaves in a checkout is found by no lookup,
// and nothing else is hidden with it
import "../src/domain/models/models.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { outboxKeyOf } from "../src/domain/datastore_v3/commit_outbox.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import type { FilesystemDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import {
  closeV3Datastores,
  holdV3Writer,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { acquireV3WriterLock } from "../src/infrastructure/datastore_v3/v3_writer_lock.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import type { UserError } from "../src/domain/errors.ts";
import { splitByRecorder } from "../src/domain/data/data_lifecycle_service.ts";
import { v3OutboxPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  markRefusedUnknown,
  REFUSED_CREATES_UNKNOWN_CODE,
  refusedDefinitionsOf,
  setRefusedDefinitions,
  startRefusedRead,
} from "../src/infrastructure/persistence/refused_definitions.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import { createModelOutputDataDeps } from "../src/libswamp/models/output_data.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

type Repo = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

function v3Of(repo: Repo) {
  const config = repo.datastoreConfig;
  if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
  return v3DatastoreFor(repo.repoDir, config);
}

function open(repoDir: string): Promise<Repo> {
  return requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
}

/** as a run by type creates one */
function autoRepoOf(
  repo: Pick<Repo, "repoDir" | "repoContext">,
): YamlDefinitionRepository {
  return new YamlDefinitionRepository(
    repo.repoDir,
    undefined,
    repo.repoContext.autoDefinitionsDir,
    false,
    repo.repoContext.markDirty,
  );
}

function create(repo: Repo, type: ModelType, definition: Definition) {
  return runInRootUnitOfWork(
    repo.repoContext,
    { flush: undefined },
    () => autoRepoOf(repo).saveCreated(type, definition),
  );
}

function named(name: string, id?: string): Definition {
  return Definition.create({
    name,
    globalArguments: {},
    ...(id === undefined ? {} : { id }),
  });
}

/** the file and the kept entry an offline create leaves once it is refused */
async function leaveRefused(
  repo: Repo,
  type: ModelType,
  definition: Definition,
  code = "name-taken",
): Promise<string> {
  const { outbox, namespace, writer } = v3Of(repo);
  const text = JSON.stringify({
    ...definition.toData(),
    type: type.normalized,
  });
  const file = join(
    repo.repoContext.autoDefinitionsDir!,
    type.toDirectoryPath(),
    `${definition.name}.yaml`,
  );
  await Deno.mkdir(dirname(file), { recursive: true });
  await Deno.writeTextFile(file, text);
  const partition = partitionOf({ kind: "definition", id: definition.id });
  const commit = Commit.create({
    seq: 1,
    partition,
    namespace,
    txnId: crypto.randomUUID(),
    writer,
    fence: 1,
    at: new Date().toISOString(),
    ops: [
      await putOp({
        intent: {
          kind: "auto-definition.save",
          autoDefinition: { id: definition.id },
        },
        key: RecordKey.create(
          `auto-definitions/${type.normalized}/${definition.name}.yaml`,
        ),
        inline: btoa(text),
      }),
    ],
  });
  await outbox.prepare({
    commit,
    unitId: crypto.randomUUID(),
    base: { seq: 0, txnId: undefined },
    queuedOffline: true,
  });
  await outbox.markState([outboxKeyOf(commit)], "rejected", "refused", code);
  return file;
}

/** every way the repository answers with this id or name */
async function found(repo: Repo, type: ModelType, definition: Definition) {
  const id = createDefinitionId(definition.id);
  const { name } = definition;
  const defs = repo.repoContext.definitionRepo as YamlDefinitionRepository;
  const auto = autoRepoOf(repo);
  const has = (list: readonly Definition[]) => list.some((d) => d.id === id);
  const all = (list: readonly { definition: Definition }[]) =>
    has(list.map(({ definition }) => definition));
  return {
    findById: (await defs.findById(type, id))?.id === id,
    findByIdAuto: (await auto.findById(type, id))?.id === id,
    findByName: (await defs.findByName(type, name))?.id === id,
    findByNameAuto: (await auto.findByName(type, name))?.id === id,
    findByNameGlobal: (await defs.findByNameGlobal(name))?.definition.id === id,
    findByNameFromIndex:
      (await defs.findByNameGlobalFromIndex(name))?.definition.id === id,
    findByIdGlobal: (await defs.findByIdGlobal(id)) !== null,
    findByIdCached: (await defs.findByIdCached(id)) !== null,
    findAllByIdGlobal: all(await defs.findAllByIdGlobal(id)),
    findAll: has(await auto.findAll(type)),
    findAllIncludingAuto: has(await defs.findAllIncludingAuto(type)),
    findAutoDefinitions: all(await defs.findAutoDefinitions([type])),
    findAllGlobal: all(await auto.findAllGlobal()),
    findAllIncludingAutoGlobal: all(await defs.findAllIncludingAutoGlobal()),
    snapshotById: (await (await defs.snapshotById()).find(type, id)) !== null,
  };
}

const everywhere = (value: boolean, of: Record<string, boolean>) =>
  Object.fromEntries(Object.keys(of).map((key) => [key, value]));

Deno.test("a create refused for its name is found by no definition lookup, one only stopped by every one (swamp-club#6615)", async () => {
  await withV3RowRepos(
    { managedConfig: true },
    async ({ repoA, a, modelType }) => {
      const refused = named("refused");
      const stopped = named("stopped");
      await leaveRefused(a, modelType, refused);
      await leaveRefused(a, modelType, stopped, "expect-failed");
      const repo = await open(repoA);
      const answers = await found(repo, modelType, refused);
      assertEquals(answers, everywhere(false, answers) as typeof answers);
      const kept = await found(repo, modelType, stopped);
      assertEquals(kept, everywhere(true, kept) as typeof kept);
    },
  );
});

Deno.test("a name whose earlier create was refused can be given to a new behavior, over what the refused one left (swamp-club#6615)", async () => {
  await withV3RowRepos(
    { managedConfig: true },
    async ({ repoA, a, modelType }) => {
      const file = await leaveRefused(a, modelType, named("again"));
      const repo = await open(repoA);
      const next = named("again");
      await create(repo, modelType, next);
      assertEquals((await Deno.readTextFile(file)).includes(next.id), true);
      const lookup = await repo.repoContext.definitionRepo.findByNameGlobal(
        "again",
      );
      assertEquals(lookup?.definition.id, next.id);
    },
  );
});

Deno.test("another member's behavior at the same path is found, whatever this checkout had refused there (swamp-club#6615)", async () => {
  await withV3RowRepos({ managedConfig: true }, async (repos) => {
    const { repoA, repoB, a, modelType } = repos;
    await leaveRefused(a, modelType, named("shared"));
    const holder = named("shared");
    await create(await open(repoB), modelType, holder);
    const repo = await open(repoA);
    // a process that writes catches up once, before the other's create
    await v3Of(repo).catchUp();
    const answers = await found(repo, modelType, holder);
    assertEquals(answers, everywhere(true, answers) as typeof answers);
  });
});

Deno.test("a definition the datastore has had is never treated as refused, also once it is deleted (swamp-club#6615)", async () => {
  await withV3RowRepos(
    { managedConfig: true },
    async ({ repoA, a, modelType }) => {
      const mine = named("landed");
      await create(a, modelType, mine);
      await leaveRefused(a, modelType, mine);
      const repo = await open(repoA);
      const { outbox, namespace } = v3Of(repo);
      assertEquals(await outbox.refusedCreates(namespace), []);
      assertEquals((await found(repo, modelType, mine)).findById, true);

      const id = createDefinitionId(mine.id);
      await runInRootUnitOfWork(
        repo.repoContext,
        { flush: undefined },
        () => repo.repoContext.definitionRepo.delete(modelType, id),
      );
      await open(repoA);
      assertEquals(await outbox.refusedCreates(namespace), []);
    },
  );
});

Deno.test("a full rebuild of the local read model keeps what a refused create recorded, and the create stays refused (swamp-club#6615)", async () => {
  await withV3RowRepos(
    { managedConfig: true },
    async ({ repoA, a, modelType }) => {
      const refused = named("refused");
      await leaveRefused(a, modelType, refused);
      const repo = await open(repoA);
      const { outbox, namespace, readModel } = v3Of(repo);
      const [create] = await outbox.refusedCreates(namespace);
      assertEquals(create.id, refused.id);
      const kept = await outbox.entries();
      await readModel.recover(namespace, {
        since: 0,
        admits: () => true,
        signal: new AbortController().signal,
      });
      assertEquals(await outbox.entries(), kept);
      const after = await open(repoA);
      assertEquals(await v3Of(after).outbox.refusedCreates(namespace), [
        create,
      ]);
      const answers = await found(after, modelType, refused);
      assertEquals(answers, everywhere(false, answers) as typeof answers);
    },
  );
});

Deno.test("with a damaged outbox a reader works, a writer opened after it in the same process does not, until the outbox can be read (swamp-club#6652)", async () => {
  await withV3RowRepos({}, async ({ repoA, a, modelType }, datastorePath) => {
    const config = a.datastoreConfig as FilesystemDatastoreConfig;
    const kept = named("kept");
    await create(a, modelType, kept);
    await closeV3Datastores();
    const path = v3OutboxPath(join(datastorePath, "commits.db"));
    await Deno.writeTextFile(path, "damaged ".repeat(2_000));

    const reader = await requireInitializedRepoReadOnly({
      repoDir: repoA,
      outputMode: "json",
    });
    assertEquals(
      (await autoRepoOf(reader).findByName(modelType, "kept"))?.id,
      kept.id,
    );
    assertEquals(refusedDefinitionsOf(repoA, "")?.unknown, true);
    assertEquals(
      (autoRepoOf(reader).runRefusal(kept.id) as UserError).code,
      REFUSED_CREATES_UNKNOWN_CODE,
    );
    const handle = v3DatastoreFor(repoA, config);
    const broken = handle.outbox.refusedCreates;
    await handle.catchUp();
    assertEquals(refusedDefinitionsOf(repoA, "")?.unknown, true);
    handle.outbox.refusedCreates = () => Promise.resolve([]);
    await handle.catchUp();
    assertEquals(refusedDefinitionsOf(repoA, ""), undefined);
    handle.outbox.refusedCreates = broken;
    await assertRejects(() => open(repoA), Error, "not a database");

    await closeV3Datastores();
    await Deno.remove(path);
    const repaired = await open(repoA);
    assertEquals(refusedDefinitionsOf(repoA, ""), undefined);
    assertEquals(autoRepoOf(repaired).runRefusal(kept.id), undefined);

    // a writer between its commits holds no lease, and still stops
    const { outbox: shared } = v3Of(repaired);
    const readable = shared.refusedCreates;
    shared.refusedCreates = () => Promise.reject(new Error("disk error"));
    await assertRejects(() => open(repoA), Error, "disk error");
    await assertRejects(() => v3Of(repaired).catchUp(), Error, "disk error");
    shared.refusedCreates = readable;
    await v3Of(repaired).catchUp();
    assertEquals(refusedDefinitionsOf(repoA, ""), undefined);

    // one that fails only once the lock is held
    const release = await acquireV3WriterLock(datastorePath, {
      fenceStore: v3DatastoreFor(repoA, config),
    });
    try {
      const { outbox } = v3DatastoreFor(repoA, config);
      const read = outbox.refusedCreates;
      outbox.refusedCreates = () => Promise.reject(new Error("disk error"));
      await assertRejects(() => open(repoA), Error, "disk error");
      assertEquals(
        (autoRepoOf(repaired).runRefusal(kept.id) as UserError).code,
        REFUSED_CREATES_UNKNOWN_CODE,
      );
      outbox.refusedCreates = read;
      await open(repoA);
      assertEquals(autoRepoOf(repaired).runRefusal(kept.id), undefined);
    } finally {
      await release();
    }
  });
});

Deno.test("while the refused list is unknown, no refused create is brought back and prune refuses to take others' data (swamp-club#6652)", async () => {
  await withV3RowRepos({}, async ({ repoA, a, modelType }) => {
    const refused = named("refused");
    await leaveRefused(a, modelType, refused);
    const repo = await open(repoA);
    const { refusedCreates, dataRecorders } = repo.repoContext;
    const find = () => refusedCreates!.find(modelType.normalized, refused.id);
    assertEquals((await find())?.kind, "ready");
    markRefusedUnknown(repoA, "", startRefusedRead());
    for (const id of [refused.id, crypto.randomUUID()]) {
      const found = await refusedCreates!.find(modelType.normalized, id);
      assert(found?.kind === "unknown");
      assertEquals(found.error.code, REFUSED_CREATES_UNKNOWN_CODE);
    }
    const orphan = {
      type: modelType,
      modelId: refused.id,
      dataNames: ["out"],
      versionCount: 1,
      bytesReclaimed: 1,
    };
    const split = (others: boolean) =>
      splitByRecorder([orphan], dataRecorders!(), others);
    assertEquals((await split(false)).taken, []);
    await assertRejects(() => split(true), Error, "could not be read");
    await refusedCreates!.refresh();
    assertEquals((await find())?.kind, "ready");
    assertEquals((await split(true)).taken.length, 1);
  });
});

for (
  const [left, change] of [
    ["is gone", undefined],
    ["is not YAML", "a: [unclosed"],
    ["is no definition", "just text"],
    ["says another type", "type: test/another\n"],
  ] as const
) {
  Deno.test(`a refused create whose queued copy ${left} is not brought back (swamp-club#6652)`, async () => {
    await withV3RowRepos({}, async ({ repoA, a, modelType }) => {
      const refused = named("refused");
      await leaveRefused(a, modelType, refused);
      const repo = await open(repoA);
      const { outbox } = v3Of(repo);
      const find = () =>
        repo.repoContext.refusedCreates!.find(modelType.normalized, refused.id);
      assertEquals((await find())?.kind, "ready");
      const { entries } = await outbox.entries();
      const text = change?.startsWith("type:")
        ? JSON.stringify({ ...refused.toData(), type: "test/another" })
        : change;
      outbox.entries = () =>
        Promise.resolve({
          entries: text === undefined ? [] : entries.map((entry) => ({
            ...entry,
            commit: Object.assign(
              Object.create(Object.getPrototypeOf(entry.commit)),
              entry.commit,
              {
                ops: entry.commit.ops.map((op) => ({
                  ...op,
                  content: {
                    inline: new TextEncoder().encode(text).toBase64(),
                  },
                })),
              },
            ),
          })),
        } as unknown as Awaited<ReturnType<typeof outbox.entries>>);
      assertEquals(await find(), { kind: "unreadable" });
    });
  });
}

Deno.test("a process that keeps its writer hold hides a create found refused when it takes the hold again (swamp-club#6615)", async () => {
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const { repoA, a, modelType } = repos;
    const config = a.datastoreConfig as FilesystemDatastoreConfig;
    await closeV3Datastores();
    const own = await acquireV3WriterLock(datastorePath, {
      ttlMs: 900,
      retakeLost: true,
      fenceStore: v3DatastoreFor(repoA, config),
    });
    try {
      await holdV3Writer(config, repoA, { retakeLost: true });
      const refused = named("refused");
      await leaveRefused(a, modelType, refused);
      const hidden = () =>
        refusedDefinitionsOf(repoA, "")?.ids.has(refused.id) === true;
      assertEquals(hidden(), false);
      const between = await plantV3WriterLease(datastorePath, {
        pid: Deno.ppid,
      });
      await between.release();
      await waitFor(hidden, "the retake to read what was refused");
    } finally {
      await own();
    }
  });
});

for (const namespace of ["", "infra"]) {
  Deno.test(`a run recorded under a create that was refused for good is listed by no output read, and still found by id for the reaper${namespace && ", in a namespace too"} (swamp-club#6615)`, async () => {
    await withV3RowRepos({ namespace }, async ({ repoA, a, modelType }) => {
      const refused = named("refused");
      await leaveRefused(a, modelType, refused);
      const id = createDefinitionId(refused.id);
      const outputOf = (definitionId: typeof id) => {
        const output = ModelOutput.create({
          definitionId,
          methodName: "noop",
          provenance: {
            definitionHash: "h",
            modelVersion: "2026.01.01.1",
            triggeredBy: "manual",
          },
        });
        output.markRunning();
        output.markSucceeded();
        return output;
      };
      const repo = await open(repoA);
      const { outputRepo } = repo.repoContext;
      const lookups = await found(repo, modelType, refused);
      assertEquals(lookups, everywhere(false, lookups) as typeof lookups);
      // without it, a run could be recorded under the id
      assertEquals(
        repo.repoContext.definitionRepo.runRefusal!(id) !== undefined,
        true,
      );
      const other = outputOf(createDefinitionId(crypto.randomUUID()));
      const hers = outputOf(id);
      for (const output of [other, hers]) {
        const path = outputRepo.getPath(modelType, "noop", output);
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(path, JSON.stringify(output.toData()));
      }
      const ids = (outputs: readonly { readonly id: string }[]) =>
        outputs.map((output) => output.id);
      const listed = (found: readonly { output: { readonly id: string } }[]) =>
        ids(found.map(({ output }) => output));
      const since = new Date(0);
      const reads = async () => ({
        findAll: ids(await outputRepo.findAll(modelType)),
        findAllGlobal: listed(await outputRepo.findAllGlobal()),
        summaries: listed(await outputRepo.findAllGlobalSummaries()),
        since: listed(await outputRepo.findAllGlobalSince(since)),
        directRuns: ids((await outputRepo.directRuns.read()).runs),
      });
      for (const [read, found] of Object.entries(await reads())) {
        assertEquals(found, [other.id], read);
      }
      assertEquals(await outputRepo.findById(modelType, "noop", hers.id), null);
      assertEquals(
        await outputRepo.findLatestByDefinition(modelType, id),
        null,
      );
      assertEquals(await outputRepo.findHistoryByDefinition(modelType, id), []);
      const running = await outputRepo.findByIds(
        modelType,
        "noop",
        new Set([hers.id]),
      );
      assertEquals([...running.keys()], [hers.id]);
      const deps = createModelOutputDataDeps(repoA, repo.datastoreResolver);
      assertEquals(await deps.matchOutputByPartialId(hers.id), {
        status: "not_found",
      });

      // the control: the same files once the create is no longer refused
      setRefusedDefinitions(repoA, namespace, {
        ids: new Set(),
        withoutData: new Set(),
      });
      for (const [read, found] of Object.entries(await reads())) {
        assertEquals([...found].sort(), [other.id, hers.id].sort(), read);
      }
    });
  });
}
