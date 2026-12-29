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

// one datastore, two checkouts, no serve: what each save that gives a
// definition a name does when another checkout has the name
import "../src/domain/models/models.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { DefinitionNameTakenError } from "../src/domain/definitions/definition_name_taken.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { v3DatastoreFor } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  adoptV3Config,
  commitConfigAdoption,
  type ConfigAdoptionPlan,
  ConfigAdoptionRefusedError,
  heldNamesChanged,
  planV3ConfigAdoption,
} from "../src/infrastructure/datastore_v3/v3_config_adoption.ts";
import type { DefinitionNames } from "../src/infrastructure/datastore_v3/definition_name_claim.ts";
import { inspectBehaviorNames } from "../src/infrastructure/datastore_v3/definition_name_inspection.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createModelCreateDeps,
  modelCreate,
} from "../src/libswamp/models/create.ts";
import { createModelEditDeps, modelEdit } from "../src/libswamp/models/edit.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import { DatabaseSync } from "node:sqlite";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import {
  createAdminGrantStore,
  materializeAdmins,
} from "../src/domain/access/admin_materializer.ts";
import { GRANT_MODEL_TYPE } from "../src/domain/models/access/grant_model.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

type Repo = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

class Checkout {
  constructor(readonly repo: Repo, readonly type: ModelType) {}

  get context() {
    return this.repo.repoContext;
  }
  /** the repository a run by type, and serve's records, create through */
  get auto() {
    return new YamlDefinitionRepository(
      this.repo.repoDir,
      this.context.eventBus,
      this.context.autoDefinitionsDir,
      false,
      this.context.markDirty,
    );
  }

  /** without a catch-up first, as a command whose catch-up came just before */
  stale<T>(fn: () => Promise<T>): Promise<T> {
    return runInRootUnitOfWork(this.context, { flush: undefined }, fn);
  }

  get v3() {
    const config = this.repo.datastoreConfig;
    if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
    return v3DatastoreFor(this.repo.repoDir, config);
  }

  async catchUp(): Promise<void> {
    await this.v3.catchUp();
  }

  /** commits as a swamp before this rule does, which asks no one */
  async asOlderSwamp<T>(fn: () => Promise<T>): Promise<T> {
    const names = this.v3.definitionNames as {
      taken: DefinitionNames["taken"];
    };
    const { taken } = names;
    names.taken = () => Promise.resolve(undefined);
    try {
      return await fn();
    } finally {
      names.taken = taken;
    }
  }

  async problems() {
    await this.catchUp();
    return await inspectBehaviorNames({
      repoDir: this.repo.repoDir,
      datastoreConfig: this.repo.datastoreConfig,
    });
  }

  author(definition: Definition): Promise<void> {
    return this.stale(() =>
      this.context.definitionRepo.save(this.type, definition)
    );
  }

  /** as an edit does: it finds the definition by name first */
  rename(from: string, to: string): Promise<void> {
    return this.stale(async () => {
      const repo = this.context.definitionRepo;
      const found = await repo.findByNameGlobal(from);
      await repo.save(
        this.type,
        Definition.fromData({ ...found!.definition.toData(), name: to }),
        { renamedFrom: from },
      );
    });
  }

  create(definition: Definition): Promise<void> {
    return this.stale(() => this.auto.saveCreated(this.type, definition));
  }

  /** the ids that hold the name, once this checkout has seen every commit */
  async holders(name: string): Promise<string[]> {
    await this.catchUp();
    const all = await this.context.definitionRepo.findAllIncludingAutoGlobal!();
    return all.filter(({ definition }) => definition.name === name)
      .map(({ definition }) => definition.id).sort();
  }

  /** every definition file, with its content */
  async files(): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    const walk = async (dir: string) => {
      try {
        for await (const entry of Deno.readDir(dir)) {
          const path = `${dir}/${entry.name}`;
          if (entry.isDirectory) await walk(path);
          else if (path.endsWith(".yaml")) {
            found[path] = await Deno.readTextFile(path);
          }
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    };
    await walk(this.context.autoDefinitionsDir!);
    await walk(`${this.repo.repoDir}/.swamp/config`);
    await walk(`${this.repo.repoDir}/models`);
    return found;
  }
}

function named(name: string, id?: string): Definition {
  return Definition.create({
    name,
    globalArguments: {},
    ...(id ? { id } : {}),
  });
}

function direct(
  name: string,
  fn: (here: Checkout, there: Checkout) => Promise<void>,
): void {
  Deno.test(`one name, one behavior: ${name} (swamp-club#6580)`, () =>
    withV3RowRepos({ managedConfig: true }, async (repos) => {
      const other = await requireInitializedRepoUnlocked({
        repoDir: repos.repoB,
        outputMode: "json",
      });
      await fn(
        new Checkout(repos.a, repos.modelType),
        new Checkout(other, repos.modelType),
      );
    }));
}

/** no definition file here changes, but the holder's own may arrive */
async function unchangedBut(
  at: Checkout,
  before: Record<string, string>,
  holder: Definition,
) {
  const after = Object.entries(await at.files()).filter(([path, text]) =>
    before[path] !== undefined || !text.includes(holder.id)
  );
  assertEquals(Object.fromEntries(after), before);
}

async function refused(
  at: Checkout,
  save: () => Promise<unknown>,
  holder: Definition,
) {
  const before = await at.files();
  await assertRejects(save, DefinitionNameTakenError);
  await unchangedBut(at, before, holder);
}

for (const first of ["create", "author"] as const) {
  for (const second of ["create", "author"] as const) {
    direct(
      `${
        second === "create" ? "a run by type" : "an authored file"
      } is refused a name ${
        first === "create" ? "a run by type" : "an authored file"
      } took in another checkout`,
      async (here, there) => {
        const holder = named("shared");
        await there[first](holder);
        await refused(here, () => here[second](named("shared")), holder);
        assertEquals(await here.holders("shared"), [holder.id]);
        assertEquals(await there.holders("shared"), [holder.id]);
      },
    );
  }
}

direct(
  "behavior create reports a name taken since its lookup as one that exists",
  async (here, there) => {
    const holder = named("raced");
    const deps = await createModelCreateDeps(
      here.repo.repoDir,
      undefined,
      here.context.definitionRepo as YamlDefinitionRepository,
    );
    const events = await here.stale(() =>
      Array.fromAsync(modelCreate(createLibSwampContext(), {
        ...deps,
        findByNameGlobal: async (name) => {
          const found = await deps.findByNameGlobal(name);
          await there.create(holder);
          return found;
        },
      }, { typeArg: here.type.normalized, name: "raced" }))
    );
    const last = events.at(-1)!;
    assertEquals(last.kind === "error" && last.error.code, "already_exists");
    assertEquals(await here.holders("raced"), [holder.id]);
  },
);

direct(
  "a rename onto a name taken since its lookup changes nothing, and the old name still works",
  async (here, there) => {
    const mine = named("mine");
    await here.author(mine);
    const deps = createModelEditDeps(
      here.repo.repoDir,
      here.context.definitionRepo as YamlDefinitionRepository,
    );
    const holder = named("wanted");
    const before = await here.files();
    const events = await here.stale(() =>
      Array.fromAsync(modelEdit(createLibSwampContext(), {
        ...deps,
        lookupDefinition: async (name) => {
          const found = await deps.lookupDefinition(name);
          if (name === "wanted") await there.author(holder);
          return found;
        },
      }, {
        modelIdOrName: "mine",
        stdinContent: JSON.stringify({ ...mine.toData(), name: "wanted" }),
        allowRename: true,
      }))
    );
    const last = events.at(-1)!;
    assertEquals(
      last.kind === "error" &&
        last.error.message.includes("already has that name"),
      true,
      JSON.stringify(last),
    );
    await unchangedBut(here, before, holder);
    assertEquals(await here.holders("mine"), [mine.id]);
    assertEquals(await here.holders("wanted"), [holder.id]);
  },
);

for (const tier of ["create", "author"] as const) {
  direct(
    `a renamed ${
      tier === "create" ? "auto-definition" : "authored behavior"
    } gives up its old name and holds its new one`,
    async (here, there) => {
      const mine = named("before");
      await here[tier](mine);
      await here.rename("before", "after");
      assertEquals(await there.holders("before"), []);
      assertEquals(await there.holders("after"), [mine.id]);
      await refused(there, () => there.author(named("after")), mine);
      const taker = named("before");
      await there.author(taker);
      assertEquals(await here.holders("before"), [taker.id]);
    },
  );
}

direct(
  "a checkout that missed a rename is refused when it writes the old name back over another's",
  async (here, there) => {
    const mine = named("old");
    await here.create(mine);
    await there.catchUp();
    await there.rename("old", "new");
    const taker = named("old");
    await there.author(taker);
    // the file still has the old name here, so the save claims nothing by itself
    await assertRejects(() =>
      here.stale(() =>
        here.auto.save(
          here.type,
          Definition.fromData({ ...mine.toData(), tags: { edited: "yes" } }),
        )
      )
    );
    assertEquals(await there.holders("old"), [taker.id]);
  },
);

direct(
  "moving an auto-definition into an authored file under its own id is not refused, and nor are edits of either copy",
  async (here) => {
    const mine = named("moved");
    await here.create(mine);
    await here.author(mine);
    for (
      const [n, save] of [here.auto, here.context.definitionRepo].entries()
    ) {
      await here.stale(() =>
        save.save(
          here.type,
          Definition.fromData({ ...mine.toData(), tags: { n: `${n}` } }),
        )
      );
    }
    assertEquals(new Set(await here.holders("moved")), new Set([mine.id]));
  },
);

direct(
  "a name deleted or renamed away between a refusal and the next try is created, and is the only holder",
  async (here, there) => {
    const gone = named("freed");
    await there.create(gone);
    await refused(here, () => here.create(named("freed")), gone);
    await there.stale(() =>
      there.context.definitionRepo.delete(there.type, gone.id)
    );
    // the next command
    await here.catchUp();
    const next = named("freed");
    await here.create(next);
    assertEquals(await there.holders("freed"), [next.id]);
  },
);

direct(
  "one of serve's own records whose name another writer takes first uses that writer's",
  async (here, there) => {
    const grant = GRANT_MODEL_TYPE;
    const theirs = Definition.create({
      name: "grant-config-1",
      type: grant.normalized,
    });
    const read = here.context.definitionRepo;
    let looked = 0;
    const store = createAdminGrantStore(
      new Proxy(read, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== "findByName") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (type: ModelType, name: string) => {
            const found = await target.findByName(type, name);
            if (looked++ === 0) {
              await there.stale(() => there.auto.save(grant, theirs));
            } else if (!found) {
              await here.catchUp();
              return await target.findByName(type, name);
            }
            return found;
          };
        },
      }),
      here.auto,
      here.context.unifiedDataRepo,
    );
    const id = await here.stale(() => store.ensureDefinition("grant-config-1"));
    assertEquals(id, theirs.id);
    assertEquals(await here.holders("grant-config-1"), [theirs.id]);
  },
);

direct(
  "both checkouts creating one name at the same moment leave one holder",
  async (here, there) => {
    const [a, b] = [named("both"), named("both")];
    const outcomes = await Promise.allSettled([
      here.create(a),
      there.author(b),
    ]);
    assertEquals(
      outcomes.map(({ status }) => status).sort(),
      ["fulfilled", "rejected"],
    );
    const winner = outcomes[0].status === "fulfilled" ? a : b;
    assertEquals(await here.holders("both"), [winner.id]);
    assertEquals(await there.holders("both"), [winner.id]);
  },
);

async function adoptable(
  at: Checkout,
  name: string,
  id?: string,
): Promise<string> {
  const dir = `${at.repo.repoDir}/models/${at.type.normalized}`;
  await Deno.mkdir(dir, { recursive: true });
  const definition = named(name, id);
  await Deno.writeTextFile(
    `${dir}/${name}.yaml`,
    JSON.stringify({ ...definition.toData(), type: at.type.normalized }),
  );
  return definition.id;
}

function adopt(at: Checkout) {
  const config = at.repo.datastoreConfig;
  if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
  return adoptV3Config({
    repoContext: at.context,
    repoDir: at.repo.repoDir,
    config,
    configBase: `${at.repo.repoDir}/.swamp/config`,
  });
}

const heldIn = (plan: ConfigAdoptionPlan) =>
  plan.skipped.map(({ name, reason, holderId }) => [name, reason, holderId]);

direct(
  "adoption leaves out a file whose name another behavior holds, names the holder, and takes it once the file has its id",
  async (here, there) => {
    const holder = named("held");
    await there.create(holder);
    await adoptable(here, "held");
    const free = await adoptable(here, "free");
    await here.catchUp();
    const plan = await adopt(here);
    assertEquals(plan.adoptions.map(({ name }) => name), ["free"]);
    assertEquals(heldIn(plan), [["held", "name-held", holder.id]]);
    assertEquals(await there.holders("held"), [holder.id]);
    assertEquals(await there.holders("free"), [free]);

    const dir = here.repo.repoDir;
    assertEquals(await heldNamesChanged(dir, plan.skipped), true);
    assertEquals(await heldNamesChanged(dir, plan.skipped), false);
    assertEquals(await heldNamesChanged(dir, []), false);
    assertEquals(await heldNamesChanged(dir, plan.skipped), true);

    await adoptable(here, "held", holder.id);
    assertEquals((await adopt(here)).adoptions.map(({ name }) => name), [
      "held",
    ]);
    assertEquals(new Set(await there.holders("held")), new Set([holder.id]));
  },
);

direct(
  "adoption loses only the file whose name is taken between its plan and its commit",
  async (here, there) => {
    const holder = named("late");
    await adoptable(here, "early");
    await adoptable(here, "late");
    await adoptable(here, "other");
    const config = here.repo.datastoreConfig;
    if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
    const base = `${here.repo.repoDir}/.swamp/config`;
    const plan = await planV3ConfigAdoption(here.repo.repoDir, config, base);
    assertEquals(plan.adoptions.length, 3);
    await there.create(holder);
    const held = await commitConfigAdoption(here.context, base, plan);
    assertEquals(held.map(({ name }) => name), ["late"]);
    const copies = (await Array.fromAsync(
      Deno.readDir(`${base}/models/${here.type.normalized}`),
    )).map(({ name }) => name).sort();
    assertEquals(copies, ["early.yaml", "other.yaml"]);
    assertEquals(await there.holders("late"), [holder.id]);
    assertEquals((await there.holders("other")).length, 1);
  },
);

/** the command ends once the new name is committed, before the old one goes */
async function commitOnlyFirst(
  at: Checkout,
  fn: () => Promise<void>,
): Promise<boolean> {
  const { commitStore } = at.v3;
  const { append } = commitStore;
  let cut = false;
  commitStore.append = function (commit, ...rest) {
    if (commit.ops.every((op) => op.kind === "tombstone")) {
      cut = true;
      return Promise.reject(new Error("killed"));
    }
    return append.call(this, commit, ...rest);
  };
  try {
    await fn().catch(() => {});
  } finally {
    commitStore.append = append;
  }
  return cut;
}

direct(
  "a pair an older swamp left keeps working, each half edits and deletes, and doctor lists it until one is gone",
  async (here, there) => {
    const [auto, authored] = [named("pair"), named("pair")];
    await there.create(auto);
    await here.asOlderSwamp(() => here.author(authored));
    const both = [auto.id, authored.id].sort();
    assertEquals(await here.holders("pair"), both);
    const { shared } = await here.problems();
    assertEquals(
      shared.map((
        { name, holders },
      ) => [name, holders.map((h) => h.id).sort()]),
      [["pair", both]],
    );
    const edited = (definition: Definition) =>
      Definition.fromData({ ...definition.toData(), tags: { edited: "yes" } });
    await here.author(edited(authored));
    await there.stale(() => there.auto.save(there.type, edited(auto)));
    assertEquals(await here.holders("pair"), both);
    await here.stale(() =>
      here.context.definitionRepo.delete(here.type, authored.id, "pair")
    );
    assertEquals(await there.holders("pair"), [auto.id]);
    assertEquals((await here.problems()).shared, []);
  },
);

direct(
  "a rename cut off between its two commits leaves both names held, doctor says so, and repeating it finishes",
  async (here, there) => {
    const mine = named("from");
    await here.author(mine);
    const cut = await commitOnlyFirst(here, () => here.rename("from", "to"));
    assertEquals(cut, true);
    assertEquals(await there.holders("to"), [mine.id]);
    assertEquals(await there.holders("from"), [mine.id]);
    await refused(there, () => there.author(named("from")), mine);
    assertEquals((await there.problems()).twoNames, [{
      id: mine.id,
      type: there.type.normalized,
      names: ["from", "to"],
    }]);
    await there.rename("from", "to");
    assertEquals((await here.problems()).twoNames, []);
    assertEquals(await here.holders("from"), []);
    assertEquals(await here.holders("to"), [mine.id]);
  },
);

direct(
  "adoption stopped by anything but a taken name writes no file and says so",
  async (here, there) => {
    const id = await adoptable(here, "mine");
    await adoptable(here, "other");
    const config = here.repo.datastoreConfig;
    if (isCustomDatastoreConfig(config)) throw new Error("not a filesystem");
    const base = `${here.repo.repoDir}/.swamp/config`;
    const plan = await planV3ConfigAdoption(here.repo.repoDir, config, base);
    // the same definition from another checkout: its file exists, unexpectedly
    await there.author(
      Definition.fromData({
        ...named("mine", id).toData(),
        tags: { theirs: "yes" },
      }),
    );
    await assertRejects(
      () => commitConfigAdoption(here.context, base, plan),
      ConfigAdoptionRefusedError,
    );
    const other = `${base}/models/${here.type.normalized}/other.yaml`;
    await assertRejects(() => Deno.stat(other), Deno.errors.NotFound);
  },
);

direct(
  "two checkouts open in one process that both found the name free leave one holder",
  async (here, there) => {
    // each append waits, so without the name's lock both checks come first
    const undo = [here, there].map(({ v3: { commitStore } }) => {
      const { append } = commitStore;
      commitStore.append = async function (...args) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return await append.apply(this, args);
      };
      return () => {
        commitStore.append = append;
      };
    });
    try {
      const outcomes = await Promise.allSettled([
        here.create(named("at-once")),
        there.author(named("at-once")),
      ]);
      assertEquals(
        outcomes.map(({ status }) => status).sort(),
        ["fulfilled", "rejected"],
      );
    } finally {
      undo.forEach((restore) => restore());
    }
    assertEquals((await here.holders("at-once")).length, 1);
  },
);

direct(
  "a behavior whose stored commit is damaged keeps its name, others are still created, and serve's grants still start",
  async (here) => {
    const kept = named("kept");
    await here.create(kept);
    await here.catchUp();
    const db = new DatabaseSync(here.v3.commitsDbPath);
    try {
      const { changes } = db.prepare(
        "UPDATE commits SET body = 'damaged' WHERE partition = ?",
      ).run(partitionOf({ kind: "definition", id: kept.id }).toString());
      assertEquals(Number(changes), 1);
    } finally {
      db.close();
    }
    here.v3.definitionNames.forget();

    await here.create(named("fresh"));
    await here.author(named("written"));
    for (const save of ["create", "author"] as const) {
      await assertRejects(
        () => here[save](named("kept")),
        DefinitionNameTakenError,
      );
    }
    const store = createAdminGrantStore(
      here.context.definitionRepo,
      here.auto,
      here.context.unifiedDataRepo,
    );
    const { created } = await here.stale(() =>
      materializeAdmins("token", ["user:root"], store)
    );
    assertEquals(created, 1);
  },
);
