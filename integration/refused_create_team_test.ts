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

// alice makes a behavior offline while bob takes the name: what alice's
// checkout keeps of it gets in nobody's way, and what landed under it comes back
import "../src/domain/models/models.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { configure, reset } from "@logtape/logtape";
import { z } from "zod";
import { dirname, join } from "@std/path";
import { createDirectTypeResolver } from "../src/cli/direct_type_resolver.ts";
import {
  assertOfflineRunAllowed,
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
  v3LocationOf,
} from "../src/cli/repo_context.ts";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import {
  type CommitOutbox,
  outboxKeyOf,
} from "../src/domain/datastore_v3/commit_outbox.ts";
import { Data } from "../src/domain/data/data.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { ProvenanceMap } from "../src/domain/expressions/provenance_map.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createDataPruneDeps,
  dataPrunePreview,
} from "../src/libswamp/data/prune.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { resetServeLeasesForTesting } from "../src/infrastructure/datastore_v3/serve_lease_registry.ts";
import { resetServeOfflineForTesting } from "../src/infrastructure/datastore_v3/serve_offline.ts";
import { resetLeaseRenewalsForTesting } from "../src/infrastructure/datastore_v3/serve_upstream_binding.ts";
import { v3DatastoreFor } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { DatabaseSync } from "node:sqlite";
import { v3OutboxPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { requestServerResponse } from "../src/cli/remote_run.ts";
import { createDataPruneRenderer } from "../src/presentation/renderers/data_prune.ts";
import type { DataPruneData } from "../src/libswamp/data/prune.ts";
import type { DataPruneResponse } from "../src/serve/protocol.ts";
import { DataPruneReplySchema } from "../src/serve/reply_schemas.ts";
import { inspectBehaviorNames } from "../src/infrastructure/datastore_v3/definition_name_inspection.ts";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import {
  PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import {
  refusedDefinitionsOf,
  setRefusedDefinitions,
} from "../src/infrastructure/persistence/refused_definitions.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  type Client,
  dataOf,
  endCommand,
  json,
  MEMBER,
  readCommand,
  refuseServeWhile,
  type Scratch,
  type Serve,
  serveEnv,
  type ServeRefusal,
  startProxy,
  withClientEnv,
  withScratch,
  writeInOpenCommand,
} from "./serve_upstream_fixtures.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/refused-team");
const OTHER_TYPE = ModelType.create("test/refused-team-other");
const NO_ARGUMENTS = ModelType.create("test/refused-team-plain");
modelRegistry.register({
  type: NO_ARGUMENTS,
  version: "2026.01.01.1",
  methods: {
    go: {
      description: "does nothing",
      kind: "read",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  },
});
for (const type of [TYPE, OTHER_TYPE]) {
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({ value: z.string().optional() }),
    methods: {
      go: {
        description: "does nothing",
        kind: "read",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });
}

type Command = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

interface Ran {
  readonly id: string;
  readonly created: boolean;
  readonly notice?: string;
  readonly value: unknown;
}

class Member {
  constructor(
    readonly scratch: Scratch,
    readonly serve: Serve,
    readonly client: Client,
    readonly token: string,
  ) {}

  /** one CLI command of this member */
  async command<T>(fn: (ctx: Command) => Promise<T>): Promise<T> {
    resetServeLeasesForTesting();
    resetLeaseRenewalsForTesting();
    resetServeOfflineForTesting();
    const env = serveEnv(this.serve, this.token);
    return await withClientEnv(
      this.scratch,
      env,
      ["model", "method"],
      async () => {
        try {
          const ctx = await requireInitializedRepoUnlocked({
            repoDir: this.client.repoDir,
            outputMode: "json",
          });
          return await runInRootUnitOfWork(
            ctx.repoContext,
            { flush: undefined },
            () => fn(ctx),
          );
        } finally {
          await endCommand();
        }
      },
    );
  }

  /** `swamp <type> go <name>`, writing one data version */
  run(
    name: string,
    value?: string,
    type = TYPE,
    beforeCreate?: () => Promise<void>,
  ): Promise<Ran> {
    return this.command(async (ctx) => {
      const { refusedCreates } = ctx.repoContext;
      if (beforeCreate !== undefined && refusedCreates !== undefined) {
        ctx.repoContext.refusedCreates = {
          saved: (id) => refusedCreates.saved(id),
          refusedBefore: (type, name) =>
            refusedCreates.refusedBefore(type, name),
          refresh: () => refusedCreates.refresh(),
          find: async (type, id) => {
            const found = await refusedCreates.find(type, id);
            await beforeCreate();
            return found;
          },
        };
      }
      const resolve = createDirectTypeResolver(
        this.client.repoDir,
        ctx.repoContext,
      );
      const result = await resolve(
        type.normalized,
        name,
        "go",
        {},
        value === undefined ? {} : { value },
        "unrestricted",
        undefined,
        {
          inputs: ProvenanceMap.authored(),
          globalArgs: ProvenanceMap.authored(),
        },
      );
      const looked = await ctx.repoContext.definitionRepo.findByNameGlobal(
        name,
      );
      assertEquals(looked?.definition.id, result.definition.id);
      await assertOfflineRunAllowed(ctx.datastoreConfig, {
        modelType: type.normalized,
        modelId: result.definition.id,
        behaviorName: name,
        methodName: "go",
        methodKind: "read",
      });
      await this.save(ctx, result.definition.id, type, name);
      return {
        id: result.definition.id,
        created: result.created,
        ...(result.notice === undefined ? {} : { notice: result.notice }),
        value: result.definition.globalArguments.value,
      };
    });
  }

  async save(ctx: Command, id: string, type = TYPE, name = "job") {
    await ctx.repoContext.unifiedDataRepo.save(
      type,
      id,
      Data.create({
        name: "out",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: name },
        ownerDefinition: { ownerType: "manual", ownerRef: "test" },
      }),
      json({ by: this.token }),
    );
  }

  /** `swamp data prune`, by the ids it took and those it left out */
  prune(options: { dryRun?: boolean; includeOthers?: boolean } = {}) {
    return this.command(async (ctx) => {
      const { repoContext } = ctx;
      const deps = createDataPruneDeps(
        ctx.repoDir,
        {
          extensionWorkflowRepo: repoContext.extensionWorkflowRepo,
          lockfilePath: join(ctx.repoDir, "upstream_extensions.json"),
        },
        ctx.datastoreResolver,
        repoContext.unifiedDataRepo,
        repoContext.definitionRepo,
        repoContext.dataRecorders?.(),
      );
      const preview = await dataPrunePreview(
        createLibSwampContext(),
        deps,
        options.includeOthers,
      );
      const { reclaimedModels, leftOut } = await deps.deleteOrphanedData({
        dryRun: options.dryRun ?? false,
        includeOthers: options.includeOthers,
      });
      const took = reclaimedModels.map(({ modelId }) => modelId);
      assertEquals(preview.items.map(({ modelId }) => modelId), took);
      assertEquals(preview.leftOut, leftOut);
      return {
        took,
        recordedBy: reclaimedModels.map(({ recordedBy }) => recordedBy),
        left: leftOut.map(({ modelId, reason, recordedBy }) => ({
          modelId,
          reason,
          recordedBy,
        })),
      };
    });
  }

  delete(id: string): Promise<void> {
    return this.command((ctx) =>
      ctx.repoContext.definitionRepo.delete(TYPE, createDefinitionId(id))
    );
  }

  /** while another member's command is open: its end closes both */
  async createInOpenCommand(name: string): Promise<string> {
    const made = Definition.create({
      name,
      type: TYPE.normalized,
      globalArguments: {},
    });
    await writeInOpenCommand(
      this.scratch,
      this.client,
      serveEnv(this.serve, this.token),
      (repos) => repos.autoDefinitionRepo.saveCreated(TYPE, made),
    );
    return made.id;
  }

  /** what a read-only command shows of the id, by name, id and query */
  async traces(id: string): Promise<readonly string[]> {
    return await readCommand(
      this.scratch,
      this.client,
      serveEnv(this.serve, this.token),
      async ({ definitionRepo, unifiedDataRepo, dataQueryService }) => {
        const named = await definitionRepo.findByNameGlobal("job");
        const listed = await definitionRepo.findAllIncludingAutoGlobal();
        const rows = await dataQueryService!.query("true") as readonly {
          modelId: string;
        }[];
        const has = (found: readonly { modelId: string }[]) =>
          found.some(({ modelId }) => modelId === id);
        return Object.entries({
          name: named?.definition.id === id,
          id: await definitionRepo.findById(TYPE, createDefinitionId(id)) !==
            null,
          list: listed.some(({ definition }) => definition.id === id),
          query: has(rows),
          data: has(await unifiedDataRepo.findAllGlobal()),
          dataSync: has(unifiedDataRepo.findAllGlobalSync()),
          dataSince: has(await unifiedDataRepo.findAllGlobalSince(new Date(0))),
          dataOfType: has(await unifiedDataRepo.findAllForType(TYPE)),
          dataTagged: has(await unifiedDataRepo.findByTaggedName("job", "out")),
        }).filter(([, shown]) => shown).map(([way]) => way);
      },
    );
  }

  /** as createInOpenCommand: data under the id */
  async saveInOpenCommand(id: string): Promise<void> {
    await writeInOpenCommand(
      this.scratch,
      this.client,
      serveEnv(this.serve, this.token),
      (repos) =>
        repos.unifiedDataRepo.save(
          TYPE,
          id,
          dataOf("out", id),
          json({ by: this.token }),
        ),
    );
  }

  holder(name: string): Promise<string | undefined> {
    return this.command(async (ctx) =>
      (await ctx.repoContext.definitionRepo.findByNameGlobal(name))?.definition
        .id
    );
  }

  outbox<T>(fn: (outbox: CommitOutbox, namespace: string) => Promise<T>) {
    return this.command(async (ctx) => {
      const { outbox, namespace } = v3DatastoreFor(
        ctx.repoDir,
        await v3LocationOf(await resolveDatastoreForRepo(ctx.repoDir)),
      );
      return await fn(outbox, namespace);
    });
  }

  refused(): Promise<readonly string[]> {
    return this.outbox(async (outbox, namespace) =>
      (await outbox.refusedCreates(namespace)).map(({ id }) => id)
    );
  }
}

interface Team {
  readonly serve: Serve;
  readonly alice: Member;
  readonly bob: Member;
  readonly reach: ServeRefusal;
}

function team(
  name: string,
  fn: (team: Team) => Promise<void>,
  namespace?: string,
): void {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () =>
      withScratch(async (scratch) => {
        const serve = await scratch.serve({
          ...(namespace === undefined ? {} : { namespace }),
          grants: [
            ...MEMBER,
            ...MEMBER.map((grant) => ({ ...grant, user: "bob" })),
          ],
        });
        const alice = new Member(
          scratch,
          serve,
          await scratch.client("a"),
          "alice-token",
        );
        const bob = new Member(
          scratch,
          serve,
          await scratch.client("b"),
          "bob-token",
        );
        using reach = refuseServeWhile(serve.origin);
        await fn({ serve, alice, bob, reach });
      }),
  });
}

/** alice's offline create of the name, refused because bob's landed first */
async function refuseAlices(
  { alice, bob, reach }: Team,
  value = "alice",
): Promise<{ readonly alices: string; readonly bobs: string }> {
  await alice.command(() => Promise.resolve());
  reach.refuse();
  const { id: alices } = await alice.run("job", value);
  reach.admit();
  const { id: bobs } = await bob.run("job", "bob");
  assertEquals(await alice.refused(), [alices]);
  return { alices, bobs };
}

/** as an older swamp in alice's checkout could, before it checked */
async function landDataUnder(team: Team, id: string): Promise<void> {
  await team.bob.command((ctx) => team.bob.save(ctx, id));
}

team(
  "a refused create: alice's next run of the name uses the behavior that holds it, whatever its arguments (swamp-club#6615)",
  async (all) => {
    const { alices, bobs } = await refuseAlices(all);
    assertEquals(await all.alice.holder("job"), bobs);
    assertEquals((await all.alice.run("job", "changed")).id, bobs);
    assertEquals(alices === bobs, false);
  },
);

team(
  "a refused create: once the holder is deleted with its data, alice's run makes a new behavior (swamp-club#6615)",
  async (all) => {
    const { alices, bobs } = await refuseAlices(all);
    await all.bob.command((ctx) =>
      ctx.repoContext.unifiedDataRepo.delete(TYPE, bobs, "out")
    );
    await all.bob.delete(bobs);
    const next = await all.alice.run("job", "alice");
    assertEquals([alices, bobs].includes(next.id), false);
    assertEquals(next.created, true);
    assertEquals(await all.bob.holder("job"), next.id);
  },
);

team(
  "a refused create whose data landed: alice's next run saves the definition first and says so, and bob can use the name (swamp-club#6615)",
  async (all) => {
    const { alices, bobs } = await refuseAlices(all);
    await landDataUnder(all, alices);
    await all.bob.command((ctx) =>
      ctx.repoContext.unifiedDataRepo.delete(TYPE, bobs, "out")
    );
    await all.bob.delete(bobs);
    await assertRejects(() => all.bob.run("job"), Error, "which no definition");

    // the value is the one it had: nothing about the definition changes
    const { notice, ...ran } = await all.alice.run("job", "alice");
    assertEquals(ran, { id: alices, created: false, value: "alice" });
    assertMatch(
      notice ?? "",
      new RegExp(`^Brought back job \\(${alices}\\) with data recorded 20.*Z$`),
    );
    assertEquals(await all.alice.refused(), []);
    assertEquals((await all.bob.run("job", "alice")).id, alices);
    const again = await all.alice.run("job", "alice");
    assertEquals([again.id, again.notice], [alices, undefined]);
  },
);

async function orphan(all: Team, value?: string): Promise<string> {
  const { alices, bobs } = await refuseAlices(all, value);
  await landDataUnder(all, alices);
  await all.bob.command((ctx) =>
    ctx.repoContext.unifiedDataRepo.delete(TYPE, bobs, "out")
  );
  await all.bob.delete(bobs);
  await all.alice.command(() => Promise.resolve());
  return alices;
}

team(
  "a refused create whose data landed is brought back with the run's arguments on top (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    const ran = await all.alice.run("job", "changed");
    assertEquals([ran.id, ran.value], [alices, "changed"]);
    assertEquals(
      await all.bob.command(async (ctx) =>
        (await ctx.repoContext.definitionRepo.findByNameGlobal("job"))
          ?.definition
          .globalArguments
      ),
      { value: "changed" },
    );
  },
);

team(
  "a refused create whose data landed is not brought back offline: nothing runs or is queued, and the next online run does it (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    const log = (await all.serve.log()).length;
    all.reach.refuse();
    const error = await assertRejects(
      () => all.alice.run("job", "alice"),
      Error,
    );
    assertStringIncludes(error.message, "once serve is reachable");
    all.reach.admit();
    await all.alice.command(() => Promise.resolve());
    assertEquals((await all.serve.log()).length, log);
    assertEquals((await all.alice.run("job", "alice")).id, alices);
  },
);

team(
  "a refused create whose file a person changed is not brought back, and the file is named and kept (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    const file = join(
      all.alice.client.repoDir,
      ".swamp/auto-definitions/test/refused-team/job.yaml",
    );
    const edited =
      `id: ${alices}\nname: job\nglobalArguments:\n  value: mine\n`;
    await Deno.mkdir(dirname(file), { recursive: true });
    await Deno.writeTextFile(file, edited);
    const error = await assertRejects(
      () => all.alice.run("job", "alice"),
      Error,
    );
    assertStringIncludes(error.message, await Deno.realPath(file));
    assertEquals(await Deno.readTextFile(file), edited);
  },
);

team(
  "a refused create whose data landed is not brought back for a run of another type (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    const other = await all.alice.run("job", "alice", OTHER_TYPE);
    assertEquals([other.id === alices, other.created], [false, true]);
  },
);

team(
  "a refused create whose definition landed and was deleted since is never brought back, also after the log is compacted (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    await all.alice.run("job", "alice");
    await all.bob.delete(alices);
    await assertRejects(() => all.alice.run("job", "alice"), Error, "which no");
    await all.serve.compact();
    await assertRejects(() => all.alice.run("job", "alice"), Error, "which no");
    assertEquals(await all.bob.holder("job"), undefined);
  },
);

team(
  "a refused create whose data landed: bob takes the name during alice's run, so bob's is used and nothing runs under alice's id (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    let bobs = "";
    const ran = await all.alice.run("job", "alice", TYPE, async () => {
      bobs = await all.bob.createInOpenCommand("job");
    });
    assertEquals(ran.id, bobs);
    assertEquals(await all.alice.refused(), [alices]);
  },
);

team(
  "a create refused for another reason: its behavior is still found, but nothing runs or is recorded under it, and another name works (swamp-club#6615)",
  async (all) => {
    const { alice, serve, reach } = all;
    await alice.command(() => Promise.resolve());
    reach.refuse();
    const { id } = await alice.run("job", "alice");
    // as an older serve refuses a missing grant, with no code
    await alice.outbox(async (outbox) => {
      const { entries } = await outbox.entries();
      const create = entries.find(({ commit }) =>
        commit.partition.identity.kind === "definition"
      )!;
      await outbox.markState(
        [outboxKeyOf(create.commit)],
        "rejected",
        "Not authorized to write model:job",
      );
    });
    reach.admit();
    assertEquals(await alice.holder("job"), id);

    const refused = await assertRejects(() => alice.run("job", "new"), Error);
    assertStringIncludes(refused.message, "exists only in this checkout");
    assertStringIncludes(refused.message, "Not authorized to write model:job");
    assertStringIncludes(refused.message, "Ask an admin");
    assertStringIncludes(refused.message, "under another name");
    const log = await serve.log();
    await assertRejects(
      () => alice.command((ctx) => alice.save(ctx, id)),
      Error,
      "exists only in this checkout",
    );
    assertEquals(await serve.log(), log);
    assertEquals((await alice.run("job-2", "alice")).created, true);
  },
);

team(
  "a refused create: no data is recorded under its id, whatever asks for it (swamp-club#6615)",
  async (all) => {
    const { alices } = await refuseAlices(all);
    const log = await all.serve.log();
    await assertRejects(
      () => all.alice.command((ctx) => all.alice.save(ctx, alices)),
      Error,
      "its name was taken",
    );
    assertEquals(await all.serve.log(), log);
  },
);

team(
  "data prune leaves a teammate's orphaned data unless asked for it, and takes one's own (swamp-club#6615)",
  async (all) => {
    const { alice, bob } = all;
    const { id: hers } = await alice.run("hers", "a");
    const { id: his } = await bob.run("his", "b");
    await alice.delete(hers);
    await bob.delete(his);
    const left = [{
      modelId: hers,
      reason: "recorded_by_others" as const,
      recordedBy: ["user:caller"],
    }];
    const expected = { took: [his], recordedBy: [["user:bob"]], left };
    assertEquals(await bob.prune({ dryRun: true }), expected);
    assertEquals(await bob.prune(), expected);
    assertEquals(await bob.prune(), { took: [], recordedBy: [], left });
    assertEquals(await bob.prune({ includeOthers: true }), {
      took: [hers],
      recordedBy: [["user:caller"]],
      left: [],
    });
  },
);

team(
  "data prune leaves what this checkout keeps of refused work unless asked for it (swamp-club#6615)",
  async (all) => {
    const alices = await orphan(all);
    assertEquals(
      (await all.alice.prune()).left.map(({ modelId, reason }) => ({
        modelId,
        reason,
      })),
      [{ modelId: alices, reason: "refused_create" }],
    );
    assertEquals((await all.alice.run("job", "alice")).id, alices);
  },
);

/** what a renderer logs */
async function loggedBy(render: () => void): Promise<string> {
  const lines: string[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: ({ message }) => {
        lines.push(message.map(String).join(""));
      },
    },
    loggers: [
      { category: ["data"], sinks: ["kept"], lowestLevel: "info" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  try {
    render();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return lines.join("\n");
}

team(
  "a member's data prune sent to serve leaves out others' data, and takes it when asked to (swamp-club#6615)",
  async ({ alice, bob, serve }) => {
    const { id: hers } = await alice.run("hers", "a");
    const { id: his } = await bob.run("his", "b");
    await alice.delete(hers);
    await bob.delete(his);
    let printed = "";
    const prune = async (payload: Record<string, unknown>) => {
      const { data } = await requestServerResponse<DataPruneResponse>(
        { server: serve.origin.replace(/^http/, "ws"), token: "bob-token" },
        { type: "data.prune", payload },
        DataPruneReplySchema,
      ) as unknown as { data: DataPruneData };
      printed = await loggedBy(() =>
        createDataPruneRenderer("log").handlers().completed({
          kind: "completed",
          data,
        })
      );
      return [
        data.reclaimedModels.map(({ modelId }) => modelId),
        data.leftOut?.map(({ modelId, recordedBy }) => [modelId, recordedBy]),
      ];
    };
    const left = [[hers, ["user:caller"]]];
    assertEquals(await prune({ dryRun: true }), [[his], left]);
    assertEquals(await prune({}), [[his], left]);
    assertStringIncludes(printed, "Prune complete");
    assertEquals(await prune({}), [[], left]);
    assertStringIncludes(printed, "Nothing was reclaimed: all orphaned data");
    assertStringIncludes(printed, "recorded by user:caller");
    assertEquals(await prune({ includeOthers: true }), [[hers], []]);
  },
);

team(
  "an offline run of a name refused here before still creates it, and says it may be refused too (swamp-club#6615)",
  async (all) => {
    const { alice, bob, reach } = all;
    const { alices, bobs } = await refuseAlices(all);
    await bob.command((ctx) =>
      ctx.repoContext.unifiedDataRepo.delete(TYPE, bobs, "out")
    );
    await bob.delete(bobs);
    await alice.command(() => Promise.resolve());
    reach.refuse();
    const again = await alice.run("job", "alice");
    assertEquals([again.created, again.id === alices], [true, false]);
    assertStringIncludes(again.notice ?? "", "refused an earlier job");
    const other = await alice.run("job-2", "alice");
    assertEquals([other.created, other.notice], [true, undefined]);
    reach.admit();
    assertEquals(await bob.holder("job"), undefined);
    await alice.command(() => Promise.resolve());
    assertEquals(await bob.holder("job"), again.id);
  },
);

team(
  "doctor names the data a refused create left, who recorded it and where to bring it back, and not a deleted behavior's (swamp-club#6615)",
  async (all) => {
    const { alice } = all;
    const { id: gone } = await alice.run("gone", "a");
    await alice.delete(gone);
    const { alices, bobs } = await refuseAlices(all);
    await landDataUnder(all, alices);
    const inspect = (member: Member) =>
      member.command(async (ctx) =>
        (await inspectBehaviorNames({
          repoDir: ctx.repoDir,
          datastoreConfig: ctx.datastoreConfig,
          location: await v3LocationOf(
            await resolveDatastoreForRepo(ctx.repoDir),
          ),
        })).orphaned
      );
    await alice.command(() => Promise.resolve());
    assertEquals(await inspect(alice), [{
      id: alices,
      type: TYPE.normalized,
      name: "job",
      recordedBy: ["user:bob"],
      here: true,
    }]);
    assertEquals(await alice.holder("job"), bobs);
  },
);

team(
  "a command that stays open: data that lands under its refused create is shown by the next catch-up (swamp-club#6615)",
  async (all) => {
    const { alice, bob } = all;
    const { alices } = await refuseAlices(all);
    await alice.command(async (ctx) => {
      const v3 = v3DatastoreFor(
        ctx.repoDir,
        await v3LocationOf(await resolveDatastoreForRepo(ctx.repoDir)),
      );
      const withoutData = () =>
        refusedDefinitionsOf(ctx.repoDir, "")?.withoutData.has(alices);
      assertEquals(withoutData(), true);
      await bob.saveInOpenCommand(alices);
      await v3.catchUp();
      assertEquals(withoutData(), false);
    });
  },
);

team(
  "a run asks serve for nothing more because creates were refused here, be it none or 1,000 (swamp-club#6615)",
  async ({ alice, serve }) => {
    const proxy = startProxy(serve.origin);
    try {
      const member = new Member(
        alice.scratch,
        { ...serve, origin: proxy.origin },
        alice.client,
        alice.token,
      );
      const cost = async () => {
        const before = proxy.requests.length;
        await member.run("job", "same");
        return proxy.requests.slice(before).map(({ method, path }) =>
          `${method} ${path.replaceAll(/[0-9a-f-]{36}/g, "<id>")}`
        ).sort();
      };
      await member.run("job", "same");
      const none = await cost();
      const path = await member.command(async (ctx) =>
        v3OutboxPath(
          v3DatastoreFor(
            ctx.repoDir,
            await v3LocationOf(await resolveDatastoreForRepo(ctx.repoDir)),
          ).commitsDbPath,
        )
      );
      const db = new DatabaseSync(path);
      try {
        const insert = db.prepare(
          "INSERT INTO outbox_refused_creates (namespace, id, kind, type, name) VALUES ('', ?, 'refused', ?, ?)",
        );
        db.exec("BEGIN");
        for (let n = 0; n < 1_000; n++) {
          insert.run(crypto.randomUUID(), TYPE.normalized, `gone-${n}`);
        }
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      assertEquals((await member.refused()).length, 1_000);
      assertEquals(await cost(), none);
    } finally {
      await proxy.close();
    }
  },
);

team(
  "a refused create of a type without arguments is brought back too (swamp-club#6615)",
  async (all) => {
    const { alice, bob, reach } = all;
    await alice.command(() => Promise.resolve());
    reach.refuse();
    const { id } = await alice.run("plain", undefined, NO_ARGUMENTS);
    reach.admit();
    const { id: bobs } = await bob.run("plain", undefined, NO_ARGUMENTS);
    await alice.command(() => Promise.resolve());
    await bob.command((ctx) => bob.save(ctx, id, NO_ARGUMENTS, "plain"));
    await bob.command(async ({ repoContext }) => {
      await repoContext.unifiedDataRepo.delete(NO_ARGUMENTS, bobs, "out");
      await repoContext.definitionRepo.delete(
        NO_ARGUMENTS,
        createDefinitionId(bobs),
      );
    });
    const ran = await alice.run("plain", undefined, NO_ARGUMENTS);
    assertEquals([ran.id, ran.created], [id, false]);
    assertStringIncludes(ran.notice ?? "", "Brought back plain");
  },
);

team(
  "a refused create: the holder made by create, or of another type, answers to the name as for anyone (swamp-club#6615)",
  async ({ alice, bob, reach }) => {
    await alice.command(() => Promise.resolve());
    reach.refuse();
    const { id: alices } = await alice.run("job", "alice");
    const { id: typed } = await alice.run("typed", "alice");
    reach.admit();
    const created = await bob.createInOpenCommand("job");
    await bob.command(() => Promise.resolve());
    const { id: other } = await bob.run("typed", "bob", OTHER_TYPE);
    assertEquals((await alice.run("job", "alice")).id, created);
    assertEquals(new Set(await alice.refused()), new Set([alices, typed]));
    assertEquals(await alice.holder("typed"), other);
    const refused = (member: Member) =>
      assertRejects(() => member.run("typed", "x"), Error);
    assertEquals((await refused(alice)).message, (await refused(bob)).message);
  },
);

team(
  "a refused create leaves no trace in a read-only command, online or offline (swamp-club#6615)",
  async (all) => {
    const { alices, bobs } = await refuseAlices(all);
    const everywhere = [
      "name",
      "id",
      "list",
      "query",
      "data",
      "dataSync",
      "dataSince",
      "dataOfType",
      "dataTagged",
    ];
    assertEquals(await all.alice.traces(alices), []);
    assertEquals(await all.alice.traces(bobs), everywhere);
    all.reach.refuse();
    assertEquals(await all.alice.traces(alices), []);
    assertEquals(await all.alice.traces(bobs), everywhere);
    all.reach.admit();
  },
);

team(
  "a refused create whose content was too large to keep inline is brought back, and a sweep keeps that content (swamp-club#6615)",
  async (all) => {
    const value = "x".repeat(20_000);
    const alices = await orphan(all, value);
    await all.alice.command(async (ctx) => {
      const v3 = v3DatastoreFor(
        ctx.repoDir,
        await v3LocationOf(await resolveDatastoreForRepo(ctx.repoDir)),
      );
      // a sweep keeps what the outbox says it still refers to
      const { entries } = await v3.outbox.entries();
      const chunks = entries.filter(({ commit }) =>
        commit.partition.identity.kind === "definition"
      ).flatMap(({ commit }) => [...commit.chunkRefs()]);
      assert(chunks.length > 0);
      assertEquals(
        new Set(await v3.outbox.referencedChunks(v3.namespace, chunks)),
        new Set(chunks),
      );
    });
    const ran = await all.alice.run("job", value);
    assertEquals([ran.id, ran.value === value], [alices, true]);
  },
);

team(
  "a refused create whose kept entry is damaged: other names still work, and the name goes to its holder (swamp-club#6615)",
  async (all) => {
    const { alice } = all;
    const { bobs } = await refuseAlices(all);
    const path = await alice.command(async (ctx) =>
      v3OutboxPath(
        v3DatastoreFor(
          ctx.repoDir,
          await v3LocationOf(await resolveDatastoreForRepo(ctx.repoDir)),
        ).commitsDbPath,
      )
    );
    const db = new DatabaseSync(path);
    try {
      assert(
        db.prepare(
          "UPDATE outbox_entries SET body = '{' WHERE partition LIKE 'definition--%'",
        ).run().changes > 0,
      );
    } finally {
      db.close();
    }
    assertEquals((await alice.run("job", "alice")).id, bobs);
    assertEquals((await alice.run("another", "alice")).created, true);
  },
);

team(
  "doctor on a member's checkout with nothing refused reports nothing (swamp-club#6615)",
  async ({ alice, bob }) => {
    await alice.run("one", "a");
    const { id: gone } = await bob.run("two", "b");
    await bob.delete(gone);
    const clean = {
      shared: [],
      twoNames: [],
      unknown: [],
      orphaned: [],
      heldFiles: [],
    };
    const own = await alice.command(async (ctx) =>
      await inspectBehaviorNames({
        repoDir: ctx.repoDir,
        datastoreConfig: ctx.datastoreConfig,
        location: await v3LocationOf(
          await resolveDatastoreForRepo(ctx.repoDir),
        ),
      })
    );
    assertEquals(own, clean);
  },
);

team(
  "a command that stays open: the first create refused when it repairs its copy is hidden at once (swamp-club#6615)",
  async ({ alice, bob, serve }) => {
    const { id: shared } = await alice.run("shared", "a");
    const mine = Definition.create({
      name: "job",
      type: TYPE.normalized,
      globalArguments: {},
    });
    await withClientEnv(
      alice.scratch,
      serveEnv(serve, alice.token),
      ["model", "method"],
      async () => {
        try {
          const { repoDir } = await requireInitializedRepoUnlocked({
            repoDir: alice.client.repoDir,
            outputMode: "json",
          });
          const v3 = v3DatastoreFor(
            repoDir,
            await v3LocationOf(await resolveDatastoreForRepo(repoDir)),
          );
          const { outbox, namespace, writer, commitStore } = v3;
          const partition = partitionOf({ kind: "definition", id: mine.id });
          await outbox.prepare({
            commit: Commit.create({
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
                    autoDefinition: { id: mine.id },
                  },
                  key: RecordKey.create(
                    `auto-definitions/${TYPE.normalized}/job.yaml`,
                  ),
                  inline: btoa(JSON.stringify({
                    ...mine.toData(),
                    type: TYPE.normalized,
                  })),
                }),
              ],
            }),
            unitId: crypto.randomUUID(),
            base: { seq: 0, txnId: undefined },
            queuedOffline: true,
          });
          // the copy holds a commit serve never had where bob's lands
          const data = PartitionKey.forModel(TYPE.normalized, shared);
          const { seq } = await commitStore.head(namespace, data);
          const [{ commit: last }] = await commitStore.readPartition(
            namespace,
            data,
            seq,
            1,
          );
          await commitStore.append(
            await Commit.fromJSON({
              ...JSON.parse(JSON.stringify(last)),
              seq: seq + 1,
              txnId: crypto.randomUUID(),
            }),
          );
          await withClientEnv(
            bob.scratch,
            serveEnv(serve, bob.token),
            ["model", "method"],
            async () => {
              const { repoContext } = await requireInitializedRepoUnlocked({
                repoDir: bob.client.repoDir,
                outputMode: "json",
              });
              const { autoDefinitionRepo, unifiedDataRepo } = repoContext;
              const commit = (save: () => Promise<void>) =>
                runInRootUnitOfWork(repoContext, { flush: undefined }, save);
              await commit(() =>
                autoDefinitionRepo.saveCreated(
                  TYPE,
                  Definition.create({
                    name: "job",
                    type: TYPE.normalized,
                    globalArguments: {},
                  }),
                )
              );
              // a copy is repaired only once serve is past where it parts
              for (const by of ["b", "c"]) {
                await commit(() =>
                  unifiedDataRepo.save(
                    TYPE,
                    shared,
                    dataOf("out", shared),
                    json({ by }),
                  ).then(() => {})
                );
              }
            },
          );
          const hidden = () =>
            refusedDefinitionsOf(repoDir, namespace)?.ids.has(mine.id) ===
              true;
          assertEquals(hidden(), false);
          // a read of the partition compares commits, which the feed does not
          assertEquals(
            await v3.servePartitionShown!(data, new AbortController().signal),
            true,
          );
          assertEquals(hidden(), true);
        } finally {
          await endCommand();
        }
      },
    );
  },
);

team(
  "a member's checkout in a namespace keeps its runs where refused creates are hidden by that namespace (swamp-club#6615)",
  async ({ alice }) => {
    const marker = join(alice.client.repoDir, ".swamp.yaml");
    const text = await Deno.readTextFile(marker);
    await Deno.writeTextFile(
      marker,
      text.replace(/^datastore:\n/m, "datastore:\n  namespace: infra\n"),
    );
    await alice.command(({ repoDir, repoContext }) => {
      const { outputRepo, unifiedDataRepo, definitionRepo } = repoContext;
      assertEquals(unifiedDataRepo.namespace, "infra");
      const id = createDefinitionId(crypto.randomUUID());
      const output = ModelOutput.create({
        definitionId: id,
        methodName: "go",
        provenance: {
          definitionHash: "h",
          modelVersion: "2026.01.01.1",
          triggeredBy: "manual",
        },
      });
      const path = outputRepo.getPath(TYPE, "go", output);
      assertEquals(
        path.startsWith(join(repoDir, ".swamp", "infra", "outputs")),
        true,
        path,
      );
      const none = { ids: new Set<string>(), withoutData: new Set<string>() };
      const ids = new Set<string>([id]);
      setRefusedDefinitions(repoDir, "infra", { ids, withoutData: ids });
      try {
        assertEquals(definitionRepo.runRefusal!(id) !== undefined, true);
      } finally {
        setRefusedDefinitions(repoDir, "infra", none);
      }
      return Promise.resolve();
    });
  },
  "infra",
);
