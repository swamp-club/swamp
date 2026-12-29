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
import fc from "fast-check";
import { Definition } from "../src/domain/definitions/definition.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { ModelChanges } from "../src/domain/datastore_v3/repository_changes.ts";
import type { OutboxCommitSink } from "../src/infrastructure/datastore_v3/outbox_commit_sink.ts";
import { setV3DatastoreFaultsForTesting } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { v3DatastoreFor } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  runInUnitOfWork,
  stageTyped,
} from "../src/infrastructure/persistence/unit_of_work_scope.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";

await initializeLogging({});

const encode = (text: string) => new TextEncoder().encode(text);

/** one checkout of a datastore with no serve in front of it */
class Checkout {
  constructor(readonly repos: RowRepos) {}

  get type() {
    return this.repos.modelType;
  }
  get context() {
    return this.repos.a.repoContext;
  }
  get dir() {
    return join(
      this.repos.repoA,
      ".swamp",
      "definitions-evaluated",
      this.type.normalized,
    );
  }

  get v3() {
    const config = this.repos.a.datastoreConfig;
    if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
    return v3DatastoreFor(this.repos.repoA, config);
  }

  /** one command: it catches up before it writes, as each does at its start */
  async root(fn: () => Promise<void>): Promise<void> {
    await this.v3.catchUp();
    await runInRootUnitOfWork(this.context, { flush: undefined }, fn);
  }

  async define(definition: Definition): Promise<void> {
    await this.root(() =>
      this.context.definitionRepo.save(this.type, definition)
    );
  }

  /** what a run saves of its evaluation */
  async evaluate(definition: Definition): Promise<void> {
    await this.root(() =>
      this.context.evaluatedDefinitionRepo.save(
        this.type,
        definition,
        undefined,
      )
    );
  }

  /** as a swamp before swamp-club#6580 saves it, seeing the id's copy or not */
  async evaluateOlder(
    definition: Definition,
    seesId: boolean,
  ): Promise<void> {
    await this.v3.catchUp();
    // a unit of its own: an older swamp's root removes no copies at its end
    const unit = this.context.commitLog!.openUnit();
    await runInUnitOfWork(unit, async () => {
      const text = JSON.stringify({
        ...definition.toData(),
        type: this.type.normalized,
      });
      await Deno.mkdir(this.dir, { recursive: true });
      await Deno.writeTextFile(
        join(this.dir, `${definition.name}.yaml`),
        text,
      );
      if (seesId) await Deno.remove(join(this.dir, `${definition.id}.yaml`));
      const changes = new ModelChanges(this.type, definition.id);
      const key = (file: string) =>
        RecordKey.create(
          `definitions-evaluated/${this.type.normalized}/${file}.yaml`,
        );
      await stageTyped(this.context.markDirty, () => [
        changes.writeEvaluatedDefinition(key(definition.name), encode(text)),
        ...(seesId
          ? [changes.removeEvaluatedDefinition(key(definition.id))]
          : []),
      ]);
    });
    await unit.commit();
  }

  async replayed(definition: Definition): Promise<unknown> {
    const found = await this.context.evaluatedDefinitionRepo.findForReplay(
      this.type,
      definition.name,
      definition.id,
    );
    return found?.definition.globalArguments.from;
  }

  async onDisk(): Promise<string[]> {
    return (await Array.fromAsync(Deno.readDir(this.dir)))
      .map(({ name }) => name.replace(".yaml", "")).sort();
  }

  async recorded(definition: Definition): Promise<string[]> {
    const v3 = this.v3;
    await v3.catchUp();
    const keys = await v3.readModel.liveKeysUnder(
      v3.namespace,
      partitionOf({ kind: "model", type: this.type, id: definition.id }),
      "definitions-evaluated/",
    );
    return keys.map((key) => key.split("/").at(-1)!.replace(".yaml", ""))
      .sort();
  }
}

function named(name: string, from = "first"): Definition {
  return Definition.create({ name, globalArguments: { from } });
}

function changed(
  definition: Definition,
  change: { name?: string; from?: string },
): Definition {
  const data = definition.toData();
  return Definition.fromData({
    ...data,
    name: change.name ?? data.name,
    globalArguments: change.from === undefined
      ? data.globalArguments
      : { from: change.from },
  });
}

function direct(
  name: string,
  fn: (checkout: Checkout) => Promise<void>,
): void {
  Deno.test(
    `evaluated copies: ${name} (swamp-club#6580)`,
    () => withV3RowRepos({}, (repos) => fn(new Checkout(repos))),
  );
}

direct("two behaviors with one name each keep their own", async (at) => {
  const authored = named("shared", "authored");
  const auto = named("shared", "auto");
  await at.evaluate(authored);
  await at.evaluate(auto);
  assertEquals(await at.replayed(authored), "authored");
  assertEquals(await at.replayed(auto), "auto");
  for (const one of [authored, auto]) {
    const own = await at.context.evaluatedDefinitionRepo.findOwn(
      at.type,
      "shared",
      one.id,
    );
    assertEquals(own?.id, one.id);
  }
});

direct(
  "a name taken over from a renamed behavior runs before and after the renamed one's next run",
  async (at) => {
    const first = named("one");
    await at.evaluateOlder(first, false);
    const renamed = changed(first, { name: "two" });
    const taker = named("one", "taker");
    await at.evaluate(renamed);
    await at.evaluate(taker);
    await at.evaluate(renamed);
    await at.evaluate(taker);
    assertEquals(await at.onDisk(), [first.id, taker.id].sort());
    assertEquals(await at.replayed(taker), "taker");
    assertEquals(await at.replayed(renamed), "first");
  },
);

direct("a copy saved under a former name is not replayed", async (at) => {
  const first = named("one");
  await at.evaluate(first);
  assertEquals(await at.replayed(changed(first, { name: "two" })), undefined);
});

direct(
  "older and newer swamps take turns, and a replay is always the last evaluation or refused",
  async (at) => {
    const behavior = named("turns", "0");
    const own = behavior.id;
    await at.evaluateOlder(behavior, false);
    assertEquals(await at.replayed(behavior), "0");

    await at.evaluate(changed(behavior, { from: "1" }));
    assertEquals(await at.replayed(behavior), "1");
    assertEquals(await at.onDisk(), [own]);
    assertEquals(await at.recorded(behavior), [own]);

    await at.evaluateOlder(changed(behavior, { from: "2" }), true);
    assertEquals(await at.replayed(behavior), "2");

    await at.evaluate(changed(behavior, { from: "3" }));
    assertEquals(await at.replayed(behavior), "3");

    await at.evaluateOlder(changed(behavior, { from: "4" }), false);
    await assertRejects(
      () => at.replayed(behavior),
      Error,
      "two saved evaluations",
    );
    await at.evaluate(changed(behavior, { from: "5" }));
    assertEquals(await at.replayed(behavior), "5");
    assertEquals(await at.onDisk(), [own]);
  },
);

direct(
  "a file of the name that another behavior wrote stays on disk when this one's record goes",
  async (at) => {
    const behavior = named("mine");
    const other = named("mine", "other");
    await at.evaluateOlder(behavior, false);
    const path = join(at.dir, "mine.yaml");
    const theirs = JSON.stringify({
      ...other.toData(),
      type: at.type.normalized,
    });
    await Deno.writeTextFile(path, theirs);
    await at.evaluate(changed(behavior, { from: "again" }));
    assertEquals(await Deno.readTextFile(path), theirs);
    assertEquals(await at.recorded(behavior), [behavior.id]);
    assertEquals(await at.replayed(behavior), "again");
  },
);

direct(
  "deleting a behavior's evaluation removes the copy under its id and those under its names",
  async (at) => {
    const first = named("one");
    const renamed = changed(first, { name: "two" });
    await at.evaluate(renamed);
    await at.evaluateOlder(first, false);
    await at.evaluateOlder(renamed, false);
    await at.root(() =>
      at.context.evaluatedDefinitionRepo.delete(at.type, first.id)
    );
    assertEquals(await at.recorded(first), []);
    // the last file's folder goes with it
    await assertRejects(() => at.onDisk(), Deno.errors.NotFound);
  },
);

direct(
  "a process that runs again removes an older copy once, though it has not caught up since",
  async (at) => {
    const behavior = named("again");
    await at.evaluateOlder(behavior, false);
    await at.v3.catchUp();
    const { commitStore, namespace } = at.v3;
    const partition = partitionOf({
      kind: "model",
      type: at.type,
      id: behavior.id,
    });
    const seqs: number[] = [];
    for (const from of ["1", "2", "3"]) {
      // no catch-up first: a serve or a workflow does not make one per run
      await runInRootUnitOfWork(
        at.context,
        { flush: undefined },
        () =>
          at.context.evaluatedDefinitionRepo.save(
            at.type,
            changed(behavior, { from }),
            undefined,
          ),
      );
      seqs.push((await commitStore.head(namespace, partition)).seq);
    }
    // the first run's evaluation and the removal, then one commit per run
    assertEquals(seqs, [3, 4, 5]);
  },
);

const removals = { fail: false };

/** fails the commits that only remove evaluated copies, while asked to */
function withoutRemovals(sink: OutboxCommitSink): OutboxCommitSink {
  return new Proxy(sink, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "append") return value.bind(target);
      return (...args: Parameters<OutboxCommitSink["append"]>) =>
        removals.fail && args[0].ops.every((op) =>
            op.kind === "tombstone" &&
            op.key.toString().startsWith("definitions-evaluated/")
          )
          ? Promise.reject(new Error("stopped before the removal's commit"))
          : value.apply(target, args);
    },
  });
}

Deno.test("evaluated copies: a run stopped between removing the older file and committing it keeps its evaluation, and the next run finishes (swamp-club#6580)", async () => {
  setV3DatastoreFaultsForTesting({ wrapSink: withoutRemovals });
  removals.fail = true;
  try {
    await withV3RowRepos({}, async (repos) => {
      const at = new Checkout(repos);
      const behavior = named("stopped", "older");
      await at.evaluateOlder(behavior, false);
      await at.evaluate(changed(behavior, { from: "newer" }));
      assertEquals(
        await at.recorded(behavior),
        [behavior.id, "stopped"].sort(),
      );
      assertEquals(await at.onDisk(), [behavior.id]);
      assertEquals(await at.replayed(behavior), "newer");

      removals.fail = false;
      await at.evaluate(changed(behavior, { from: "newest" }));
      assertEquals(await at.recorded(behavior), [behavior.id]);
      assertEquals(await at.replayed(behavior), "newest");
    });
  } finally {
    removals.fail = false;
    setV3DatastoreFaultsForTesting(undefined);
  }
});

const step = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("evaluate" as const),
      who: fc.nat(1),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("older" as const),
      who: fc.nat(1),
      seesId: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("rename" as const),
      who: fc.nat(1),
      to: fc.nat(2),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("removals" as const),
      fail: fc.boolean(),
    }),
  },
);

Deno.test("evaluated copies: whatever older and newer swamps do, every behavior saves its evaluation and a replay is the last one or none (swamp-club#6580)", async () => {
  setV3DatastoreFaultsForTesting({ wrapSink: withoutRemovals });
  try {
    await withV3RowRepos({}, async (repos) => {
      const at = new Checkout(repos);
      let sequence = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.array(step, { minLength: 4, maxLength: 14 }),
          async (steps) => {
            removals.fail = false;
            const names = [0, 1, 2].map((n) => `n${sequence}-${n}`);
            sequence++;
            const behaviors = [named(names[0]), named(names[1])];
            const last: ({ from: string; name: string } | undefined)[] = [
              undefined,
              undefined,
            ];
            // copies left under a name the behavior has since lost, once an
            // older swamp evaluated it under another: one is replayed again
            // when it is renamed back, as today
            const left = [new Map<string, string>(), new Map<string, string>()];
            let value = 0;
            for (const one of steps) {
              if (one.kind === "removals") {
                removals.fail = one.fail;
                continue;
              }
              const behavior = behaviors[one.who];
              if (one.kind === "rename") {
                behaviors[one.who] = changed(behavior, { name: names[one.to] });
              } else {
                const from = String(value++);
                const next = changed(behavior, { from });
                if (one.kind === "evaluate") {
                  await at.evaluate(next);
                  left[one.who].clear();
                  left[one.who].set(next.name, from);
                } else {
                  // serve refuses an older swamp a file another behavior holds
                  const other = behaviors[1 - one.who];
                  if (
                    (await at.recorded(other)).includes(behavior.name)
                  ) continue;
                  const seesId = one.seesId &&
                    (await at.recorded(behavior)).includes(behavior.id);
                  await at.evaluateOlder(next, seesId);
                  left[one.who].set(next.name, from);
                }
                behaviors[one.who] = next;
                last[one.who] = { from, name: next.name };
              }
              for (const [who, each] of behaviors.entries()) {
                const saved = last[who];
                let replayed: unknown;
                try {
                  replayed = await at.replayed(each);
                } catch (error) {
                  assertEquals((error as Error).name, "TwoEvaluationsError");
                  continue;
                }
                if (replayed === undefined) {
                  assert(
                    saved === undefined || saved.name !== each.name,
                    "a saved evaluation is not found",
                  );
                } else {
                  assertEquals(
                    replayed,
                    saved?.name === each.name
                      ? saved.from
                      : left[who].get(each.name),
                  );
                }
              }
            }
          },
        ),
        {
          numRuns: 60,
          examples: [[[
            { kind: "evaluate", who: 0 },
            { kind: "rename", who: 0, to: 1 },
            { kind: "older", who: 0, seesId: false },
            { kind: "rename", who: 0, to: 0 },
            { kind: "older", who: 0, seesId: false },
          ]]],
        },
      );
    });
  } finally {
    removals.fail = false;
    setV3DatastoreFaultsForTesting(undefined);
  }
});
