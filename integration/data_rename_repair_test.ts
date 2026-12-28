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
import { join } from "@std/path";
import {
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { scanRepoRenameDamage } from "../src/cli/commands/doctor_datastores.ts";
import { DataDeleteService } from "../src/domain/data/data_delete_service.ts";
import type { DefinitionRepository } from "../src/domain/definitions/repositories.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { renameSecondTime } from "../src/infrastructure/persistence/second_rename_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { dataOf, json } from "./serve_upstream_fixtures.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/renamed");

class Store {
  readonly #datastore: string;

  private constructor(
    private readonly dir: string,
    readonly modelId: string,
  ) {
    this.#datastore = join(dir, "datastore");
  }

  static async with(
    fn: (store: Store) => Promise<void>,
    modelId: string = crypto.randomUUID(),
  ): Promise<void> {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ prefix: "swamp-rename-repair-" }),
    );
    try {
      const store = new Store(dir, modelId);
      await initializeV3Datastore(store.#datastore, "test");
      await store.checkout("first");
      await fn(store);
    } finally {
      await closeV3Datastores();
      await Deno.remove(dir, { recursive: true }).catch((error) => {
        if (Deno.build.os !== "windows") throw error;
      });
    }
  }

  async checkout(name: string): Promise<void> {
    const repoDir = join(this.dir, name);
    await Deno.mkdir(repoDir);
    const homeDir = join(this.dir, "home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const marker = join(repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      marker,
      `${
        (await Deno.readTextFile(marker)).trimEnd()
      }\ndatastore:\n  type: filesystem\n  path: ${
        JSON.stringify(this.#datastore)
      }\n  format: 3\n`,
    );
  }

  async write<T>(
    fn: (repos: RepositoryContext) => Promise<T>,
    checkout = "first",
  ): Promise<T> {
    try {
      const { repoContext } = await requireInitializedRepoUnlocked({
        repoDir: join(this.dir, checkout),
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

  save(name: string, n: number) {
    return this.write((repos) =>
      repos.unifiedDataRepo.save(TYPE, this.modelId, dataOf(name), json(n))
    );
  }

  delete(name: string, version: number) {
    const definitions = {
      findByNameGlobal: () =>
        Promise.resolve({
          definition: { id: this.modelId, name: "demo" },
          type: TYPE,
        }),
      findById: () => Promise.resolve(null),
    } as unknown as DefinitionRepository;
    return this.write((repos) =>
      new DataDeleteService(repos.unifiedDataRepo, definitions)
        .delete("demo", name, version)
    );
  }

  async damage(): Promise<void> {
    await this.save("old", 1);
    await this.save("old", 2);
    await this.write((repos) =>
      repos.unifiedDataRepo.rename(TYPE, this.modelId, "old", "now")
    );
    await this.write((repos) =>
      renameSecondTime(
        repos.unifiedDataRepo,
        TYPE,
        this.modelId,
        "old",
        "copy",
      )
    );
  }

  async seenFrom(checkout: string) {
    const repoDir = join(this.dir, checkout);
    try {
      // first, so nothing else has caught the checkout up for it
      const damage = await scanRepoRenameDamage(repoDir, "v3", "json");
      const { repoContext } = await requireInitializedRepoReadOnly({
        repoDir,
        outputMode: "json",
      });
      const records = await repoContext.dataQueryService.query(
        `modelId == "${this.modelId}"`,
      );
      const repo = repoContext.unifiedDataRepo;
      const read = await repo.findByName(TYPE, this.modelId, "old");
      const old = read && await repo.getContent(
        TYPE,
        this.modelId,
        read.name,
        read.version,
      );
      return {
        listed: records.map((r) => (r as { name: string }).name).sort(),
        old: old === null ? null : new TextDecoder().decode(old),
        damage: damage.map((d) => ({
          oldName: d.oldName,
          currentName: d.currentName,
          copyName: d.copyName,
          version: d.version,
          stray: d.stray,
          hidden: d.hidden,
        })),
      };
    } finally {
      await closeV3Datastores();
    }
  }
}

const DAMAGE = {
  oldName: "old",
  currentName: "now",
  copyName: "copy",
  version: 4,
  stray: true,
  hidden: true,
};

Deno.test("data rename repair: deleting the marker and the stray version brings the hidden item back in every checkout (swamp-club#6514)", async () => {
  await Store.with(async (store) => {
    await store.damage();
    await store.checkout("second");
    for (const checkout of ["first", "second"]) {
      assertEquals(await store.seenFrom(checkout), {
        listed: ["copy"],
        old: "1",
        damage: [DAMAGE],
      });
    }

    await store.delete("old", 4);
    assertEquals(await store.seenFrom("second"), {
      listed: ["copy"],
      old: "2",
      damage: [{ ...DAMAGE, oldName: undefined }],
    });

    const deleted = await store.delete("now", 4);
    assertEquals(deleted.versionsDeleted, 1);
    await store.checkout("third");
    for (const checkout of ["first", "second", "third"]) {
      assertEquals(await store.seenFrom(checkout), {
        listed: ["copy", "now"],
        old: "2",
        damage: [],
      });
    }
    assertEquals((await store.save("now", 3)).version, 5);
  });
});

Deno.test("data rename repair: only a version with no record is accepted, and one saved since is real (swamp-club#6514)", async () => {
  await Store.with(async (store) => {
    await store.damage();
    for (const version of [2, 3, 5]) {
      await assertRejects(
        () => store.delete("now", version),
        Error,
        `Version ${version} does not exist for "now"`,
      );
    }
    const isStray = (name: string, version: number) =>
      store.write((repos) =>
        repos.unifiedDataRepo.isStrayVersion(
          TYPE,
          store.modelId,
          name,
          version,
        )
      );
    assertEquals(await isStray("now", 4), true);
    assertEquals(await isStray("now", 1), false);
    assertEquals(await isStray("old", 3), false);

    assertEquals((await store.save("now", 3)).version, 5);
    assertEquals(await isStray("now", 5), false);
    const seen = await store.seenFrom("first");
    assertEquals(seen.listed, ["copy", "now"]);
    // it hides nothing below a newer version, yet it is still there to clear
    assertEquals(seen.damage, [{ ...DAMAGE, hidden: false }]);
  });
});

Deno.test("data rename repair: the stray version may go first (swamp-club#6514)", async () => {
  await Store.with(async (store) => {
    await store.damage();
    await store.delete("now", 4);
    assertEquals(await store.seenFrom("first"), {
      listed: ["copy", "now"],
      old: "1",
      damage: [{ ...DAMAGE, stray: false, hidden: false }],
    });
    await store.delete("old", 4);
    await store.checkout("second");
    for (const checkout of ["first", "second"]) {
      assertEquals(await store.seenFrom(checkout), {
        listed: ["copy", "now"],
        old: "2",
        damage: [],
      });
    }
  });
});

Deno.test("data rename repair: a behavior id in capitals is matched to its records, damaged or not (swamp-club#6514)", async () => {
  const id = () => `A${crypto.randomUUID().slice(1).toUpperCase()}`;
  await Store.with(async (store) => {
    await store.save("a", 1);
    await store.write((repos) =>
      repos.unifiedDataRepo.rename(TYPE, store.modelId, "a", "b")
    );
    assertEquals((await store.seenFrom("first")).damage, []);
  }, id());
  await Store.with(async (store) => {
    await store.damage();
    assertEquals((await store.seenFrom("first")).damage, [DAMAGE]);
    await store.delete("old", 4);
    await store.delete("now", 4);
    assertEquals((await store.seenFrom("first")).damage, []);
  }, id());
});

Deno.test("data rename repair: an ordinary rename, a chain and a deleted target leave no stray version", async () => {
  await Store.with(async (store) => {
    for (const name of ["a", "gone"]) await store.save(name, 1);
    await store.write(async ({ unifiedDataRepo: repo }) => {
      await repo.rename(TYPE, store.modelId, "a", "b");
      await repo.rename(TYPE, store.modelId, "b", "c");
      await repo.rename(TYPE, store.modelId, "gone", "deleted");
      await repo.delete(TYPE, store.modelId, "deleted");
    });
    const seen = await store.seenFrom("first");
    assertEquals(seen, {
      listed: ["c"],
      old: null,
      damage: [],
    });
  });
});
