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
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import fc from "fast-check";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import {
  PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import {
  Definition,
  type DefinitionId,
} from "../src/domain/definitions/definition.ts";
import {
  setV3DatastoreFaultsForTesting,
  type V3Datastore,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { v3DatastoreFor } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import type { OutboxCommitSink } from "../src/infrastructure/datastore_v3/outbox_commit_sink.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { commitBody, post, withServer } from "./serve_datastore_api_harness.ts";
import { grant } from "./serve_request_harness.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

/** the log read op by op, sharing nothing with the check under test */
class LogScan {
  readonly #read = new Map<string, { seq: number; held: string[] }>();
  constructor(readonly v3: V3Datastore) {}

  /** each live file as `tier id name` */
  async live(prefix: string): Promise<string[]> {
    const { commitStore } = this.v3;
    const partitions = [
      ...commitStore.definitionHeads(SOLO_NAMESPACE).map((one) =>
        one.partition
      ),
      ...commitStore.authoredDefinitionPartitions(SOLO_NAMESPACE),
    ];
    const found: string[] = [];
    for (const partition of partitions) {
      const key = PartitionKey.parse(partition);
      const { seq } = await commitStore.head(SOLO_NAMESPACE, key);
      let known = this.#read.get(partition);
      if (known?.seq !== seq) {
        const files = new Map<string, string>();
        const changes = await commitStore.readPartition(
          SOLO_NAMESPACE,
          key,
          1,
          1000,
        );
        for (const op of changes.flatMap(({ commit }) => commit.ops)) {
          if (op.kind !== "put" && op.kind !== "tombstone") continue;
          const at = op.key.toString();
          if (op.kind === "tombstone") files.delete(at);
          else if ("inline" in op.content) {
            const { id, name } = parseYaml(atob(op.content.inline)) as Record<
              string,
              string
            >;
            const tier = at.startsWith("config/") ? "authored" : "auto";
            files.set(at, `${tier} ${id} ${name}`);
          }
        }
        known = { seq, held: [...files.values()] };
        this.#read.set(partition, known);
      }
      found.push(...known.held);
    }
    return found.filter((one) => one.split(" ")[2].startsWith(prefix)).sort();
  }
}

const idsHolding = (live: readonly string[], name: string) =>
  [
    ...new Set(
      live.map((one) => one.split(" ")).filter((one) => one[2] === name)
        .map((one) => one[1]),
    ),
  ].sort();

let fault: "none" | "before" | "after" = "none";

/** the next commit is lost before it lands, or lands with its reply lost */
function failing(sink: OutboxCommitSink): OutboxCommitSink {
  return new Proxy(sink, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "append") return value.bind(target);
      return async (...args: Parameters<OutboxCommitSink["append"]>) => {
        const now = fault;
        fault = "none";
        if (now === "before") throw new Error("lost before it landed");
        const landed = await target.append(...args);
        if (now === "after") throw new Error("landed, and the reply was lost");
        return landed;
      };
    },
  });
}

const NAMES = 3;
const step = fc.record({
  who: fc.nat(1),
  kind: fc.constantFrom(
    "create",
    "create",
    "author",
    "author",
    "rename",
    "rename",
    "edit",
    "delete",
  ),
  behavior: fc.nat(5),
  name: fc.nat(NAMES - 1),
  current: fc.boolean(),
  fault: fc.constantFrom("none", "none", "none", "before", "after"),
});

Deno.test("one name, one behavior: whatever two checkouts create, rename, edit and delete in both tiers, with commits and replies lost, a name keeps one holder, a refusal and another's work change nothing (swamp-club#6580)", async () => {
  setV3DatastoreFaultsForTesting({ wrapSink: failing });
  const seen = { refused: 0, saved: 0, renamed: 0, lost: 0 };
  try {
    await withV3RowRepos({ managedConfig: true }, async (repos) => {
      const other = await requireInitializedRepoUnlocked({
        repoDir: repos.repoB,
        outputMode: "json",
      });
      const at = [repos.a, other].map((repo) => {
        const config = repo.datastoreConfig;
        if (isCustomDatastoreConfig(config)) throw new Error("not a folder");
        const context = repo.repoContext;
        return {
          context,
          v3: v3DatastoreFor(repo.repoDir, config),
          auto: () =>
            new YamlDefinitionRepository(
              repo.repoDir,
              context.eventBus,
              context.autoDefinitionsDir,
              false,
              context.markDirty,
            ),
          root: (fn: () => Promise<unknown>) =>
            runInRootUnitOfWork(context, { flush: undefined }, fn),
        };
      });
      const type = repos.modelType;
      const scan = new LogScan(at[0].v3);
      let run = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.array(step, { minLength: 5, maxLength: 14 }),
          async (steps) => {
            const prefix = `p${run++}-`;
            const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
            for (const one of steps) {
              const { context, v3, auto, root } = at[one.who];
              const id = ids[one.behavior] as DefinitionId;
              const name = `${prefix}${one.name}`;
              const before = await scan.live(prefix);
              if (one.current) await v3.catchUp();
              const repo = context.definitionRepo;
              const definition = Definition.fromData({
                ...Definition.create({ name, type: type.normalized }).toData(),
                id,
              });
              const mine = await repo.findById(type, id);
              fault = one.fault as typeof fault;
              let failed: unknown;
              let tried = true;
              try {
                await root(async () => {
                  if (one.kind === "create") {
                    return await auto().saveCreated(type, definition);
                  }
                  if (one.kind === "author") {
                    return await repo.save(type, definition);
                  }
                  if (!mine) return void (tried = false);
                  if (one.kind === "delete") {
                    return await repo.delete(type, id, mine.name);
                  }
                  await repo.save(
                    type,
                    Definition.fromData({
                      ...mine.toData(),
                      ...(one.kind === "rename"
                        ? { name }
                        : { tags: { edited: String(run) } }),
                    }),
                    one.kind === "rename" ? { renamedFrom: mine.name } : {},
                  );
                });
              } catch (error) {
                failed = error;
              }
              const lost = one.fault !== "none" && fault === "none";
              fault = "none";
              const after = await scan.live(prefix);
              const others = (live: readonly string[]) =>
                live.filter((held) => held.split(" ")[1] !== id);
              assertEquals(others(after), others(before), "another's work");
              // a rename is two commits, and the second may find the old name
              // gone; so is an authored save under a name this checkout lacks
              const renames = one.kind === "rename" ||
                (one.kind === "author" && mine !== null && mine.name !== name);
              if (failed !== undefined && !lost && !renames) {
                assertEquals(after, before, `a refusal: ${failed}`);
              }
              if (lost) seen.lost++;
              else if (failed !== undefined) seen.refused++;
              else if (tried) {
                seen[one.kind === "rename" ? "renamed" : "saved"]++;
              }
              for (let n = 0; n < NAMES; n++) {
                const held = idsHolding(after, `${prefix}${n}`);
                assert(held.length <= 1, `${prefix}${n} has ${held}`);
              }
            }
            const live = await scan.live(prefix);
            for (const { context, v3 } of at) {
              await v3.catchUp();
              for (let n = 0; n < NAMES; n++) {
                const name = `${prefix}${n}`;
                const found = await new YamlDefinitionRepository(
                  context === at[0].context ? repos.repoA : repos.repoB,
                ).findByNameGlobal(name);
                assertEquals(
                  found ? [found.definition.id as string] : [],
                  idsHolding(live, name),
                  `${name} runs its holder`,
                );
              }
            }
          },
        ),
        {
          numRuns: 80,
          examples: [[
            ([
              [0, "author", 2, 1],
              [1, "delete", 2, 0],
              [0, "create", 0, 1],
              [0, "author", 2, 0],
            ] as const).map(([who, kind, behavior, name]) => ({
              who,
              kind,
              behavior,
              name,
              current: who === 1,
              fault: "none" as const,
            })),
          ]],
        },
      );
    });
  } finally {
    fault = "none";
    setV3DatastoreFaultsForTesting(undefined);
  }
  for (const [what, count] of Object.entries(seen)) {
    assert(count > 5, `${what} happened only ${count} times`);
  }
});

interface Holder {
  readonly tier: "auto" | "authored";
  readonly id: string;
}

const forwarded = fc.record({
  kind: fc.constantFrom("auto", "authored", "free", "free"),
  name: fc.nat(2),
  shell: fc.boolean(),
});

Deno.test({
  name:
    "one name, one behavior: serve lands a forwarded commit exactly when its name is free by then, alone and in batches that free a name and take it (swamp-club#6580)",
  // the server's sockets close after the test ends
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const seen = { landed: 0, refused: 0, freedAndTaken: 0 };
    const editor = grant({
      actions: ["read", "write", "run"],
      resource: { kind: "model", pattern: "*" },
    });
    await withServer(
      [editor],
      async (server) => {
        const scan = new LogScan(server.v3);
        let run = 0;
        const encode = (value: unknown) =>
          new TextEncoder().encode(JSON.stringify(value));
        await fc.assert(
          fc.asyncProperty(
            fc.array(fc.array(forwarded, { minLength: 1, maxLength: 4 }), {
              minLength: 2,
              maxLength: 5,
            }),
            async (batches) => {
              const prefix = `s${run++}-`;
              const holders = new Map<string, Holder & { type: string }>();
              for (const batch of batches) {
                const heads = new Map<string, number>();
                const items: { partition: PartitionKey; body: Uint8Array }[] =
                  [];
                const expected: number[] = [];
                const freed = new Set<string>();
                for (const one of batch) {
                  const name = `${prefix}${one.name}`;
                  const holder = holders.get(name);
                  if (one.kind === "free" && !holder) continue;
                  const tier = one.kind === "free"
                    ? holder!.tier
                    : one.kind as Holder["tier"];
                  const id = one.kind === "free"
                    ? holder!.id
                    : crypto.randomUUID();
                  const type = one.kind === "free"
                    ? holder!.type
                    : one.shell
                    ? "command/shell"
                    : server.modelType.normalized;
                  const partition = tier === "auto"
                    ? partitionOf({ kind: "definition", id })
                    : partitionOf({
                      kind: "config",
                      definitionKind: "model",
                      name,
                    });
                  const subject = tier === "auto"
                    ? { autoDefinition: { id } }
                    : { definition: { kind: "model", name } };
                  const prefixed = tier === "auto"
                    ? "auto-definition"
                    : "definition";
                  const key = tier === "auto"
                    ? `auto-definitions/${type}/${name}.yaml`
                    : `config/models/${type}/${name}.yaml`;
                  const content = stringifyYaml(JSON.parse(JSON.stringify(
                    { ...Definition.create({ name, type }).toData(), id },
                  )));
                  const op = one.kind === "free"
                    ? {
                      kind: "tombstone",
                      intent: { kind: `${prefixed}.delete`, ...subject },
                      key,
                    }
                    : {
                      kind: "put",
                      intent: {
                        kind: tier === "auto"
                          ? "auto-definition.save"
                          : "definition.create",
                        ...subject,
                      },
                      key,
                      inline: btoa(content),
                    };
                  const at = partition.toString();
                  const seq = heads.get(at) ??
                    (await server.v3.commitStore.head(
                      server.v3.namespace,
                      partition,
                    )).seq;
                  items.push({
                    partition,
                    body: commitBody({
                      expectedSeq: seq,
                      txnId: crypto.randomUUID(),
                      ops: [op],
                      chunks: [],
                    }),
                  });
                  if (one.kind === "free") {
                    holders.delete(name);
                    freed.add(name);
                  } else if (holder) {
                    // the batch stops at the first commit that does not land
                    expected.push(403);
                    seen.refused++;
                    break;
                  } else {
                    if (freed.has(name)) seen.freedAndTaken++;
                    holders.set(name, { tier, id, type });
                  }
                  heads.set(at, seq + 1);
                  expected.push(200);
                  seen.landed++;
                }
                if (items.length === 0) continue;
                const header = encode({
                  items: items.map(({ partition }) => ({
                    partition: partition.toString(),
                  })),
                });
                const length = new Uint8Array(4);
                new DataView(length.buffer).setUint32(0, header.length);
                const parts = [length, header, ...items.map((i) => i.body)];
                const { json } = await post(
                  `${server.url}/commits`,
                  "alice-token",
                  Uint8Array.from(parts.flatMap((part) => [...part])),
                );
                assertEquals(
                  (json.results as { status: number }[]).map((r) => r.status),
                  expected,
                  JSON.stringify(json),
                );
                assertEquals(
                  await scan.live(prefix),
                  [...holders].map(([name, { tier, id }]) =>
                    `${tier} ${id} ${name}`
                  ).sort(),
                );
              }
            },
          ),
          { numRuns: 100 },
        );
      },
      undefined,
      { managedConfig: true },
    );
    for (const [what, count] of Object.entries(seen)) {
      assert(count > 5, `${what} happened only ${count} times`);
    }
  },
});
