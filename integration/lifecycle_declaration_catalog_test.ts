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
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

// sources import nothing, so a copy stands in for the loader's bundle
const copyingBundler = async (_cmd: string, args: string[]) => {
  const source = await Deno.readTextFile(args[args.length - 1]);
  await Deno.writeTextFile(args[args.indexOf("-o") + 1], source);
  return { stdout: "", stderr: "", code: 0 };
};

const LIFECYCLE = `{
    states: ["draft", "done"],
    initial: "draft",
    final: ["done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
  }`;

function modelSource(type: string, extra = ""): string {
  return `const { z } = globalThis.__swamp_zod;
export const model = {
  type: "${type}",
  version: "2026.12.14.1",
  globalArguments: z.object({}),
  resources: {},
  methods: {
    finish: { description: "Finish", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
  },${extra}
};
`;
}

interface Repo {
  dir: string;
  modelsDir: string;
  catalog: ExtensionCatalogStore;
  types: { own: string; plain: string; spread: string };
  /** source paths the loader recorded a declaration for, this command */
  recorded: string[];
}

/** a fresh command: the catalog is reread and nothing is imported */
async function openCommand(repo: Repo, rescan = true): Promise<void> {
  for (const type of Object.values(repo.types)) {
    modelRegistry.invalidateType(ModelType.create(type));
  }
  repo.recorded.length = 0;
  const loader = new ExtensionLoader(
    stubDenoRuntime,
    modelKindAdapter,
    repo.dir,
    undefined,
    new ExtensionRepository({
      catalog: repo.catalog,
      lockfileRepository: await LockfileRepository.create(
        join(repo.modelsDir, "upstream_extensions.json"),
      ),
      repoRoot: repo.dir,
    }),
  );
  if (rescan) {
    await loader.buildIndex(repo.modelsDir, { indexOnly: true });
  } else {
    loader.registerFromCatalog();
  }
  modelRegistry.setTypeLoader((t, entry) => loader.loadSingleType(t, entry));
}

async function withDeclarationRepo(fn: (repo: Repo) => Promise<void>) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_declaration_" }),
  );
  const modelsDir = join(dir, "extensions", "models");
  await initializeTestRepo(dir);
  await ensureDir(modelsDir);
  await Deno.writeTextFile(join(modelsDir, "upstream_extensions.json"), "{}");
  const id = crypto.randomUUID().slice(0, 8);
  const types = {
    own: `@test/own-${id}`,
    plain: `@test/plain-${id}`,
    spread: `@test/spread-${id}`,
  };
  await Deno.writeTextFile(
    join(modelsDir, "own.ts"),
    modelSource(types.own, `\n  lifecycle: ${LIFECYCLE},`),
  );
  await Deno.writeTextFile(
    join(modelsDir, "plain.ts"),
    modelSource(types.plain),
  );
  await Deno.writeTextFile(
    join(modelsDir, "spread.ts"),
    `const shared = {};\nexport const model = { ...shared, type: "${types.spread}", version: "2026.12.14.1", methods: {} };\n`,
  );
  const catalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  const repo: Repo = { dir, modelsDir, catalog, types, recorded: [] };
  const record = catalog.setLifecycleDeclaration.bind(catalog);
  catalog.setLifecycleDeclaration = (path, declaration, fingerprint) => {
    repo.recorded.push(path);
    record(path, declaration, fingerprint);
  };
  try {
    await withMockedCommand(copyingBundler, () => fn(repo));
  } finally {
    for (const type of Object.values(types)) {
      modelRegistry.invalidateType(ModelType.create(type));
    }
    modelRegistry.setCatalogLifecycleDeclarations({
      declaring: new Set(),
      unverified: new Set(),
      known: new Set(),
    });
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** model sources the catalog backfill reads, beside indexing's own read */
async function backfillReadsDuring(
  repo: Repo,
  fn: () => Promise<void>,
): Promise<string[]> {
  const readSync = Deno.readTextFileSync;
  const reads: string[] = [];
  Deno.readTextFileSync = (path) => {
    if (
      String(path).startsWith(repo.modelsDir) &&
      (new Error().stack ?? "").includes("recordLifecycleAttachers")
    ) {
      reads.push(String(path));
    }
    return readSync(path);
  };
  try {
    await fn();
  } finally {
    Deno.readTextFileSync = readSync;
  }
  return reads;
}

function bearingOf(repo: Repo) {
  const { bearing, unverified } = modelRegistry.lifecycleBearingTypes();
  const pick = (set: Set<string>) =>
    Object.entries(repo.types).filter(([, t]) => set.has(t)).map(([k]) => k);
  return { bearing: pick(bearing), unverified: pick(unverified) };
}

Deno.test("lifecycle declarations: indexing records each model's own lifecycle statically, and a spread is unverified, with nothing imported", async () => {
  await withDeclarationRepo(async (repo) => {
    assertEquals(await backfillReadsDuring(repo, () => openCommand(repo)), []);
    assertEquals(bearingOf(repo), { bearing: ["own"], unverified: ["spread"] });
    for (const type of Object.values(repo.types)) {
      assert(modelRegistry.has(type), `${type} is registered`);
      assertEquals(modelRegistry.get(type), undefined, `${type} not imported`);
    }
    // a type the catalog has no row for is unverified, never lifecycle-less
    modelRegistry.setCatalogLifecycleDeclarations({
      declaring: new Set(),
      unverified: new Set(),
      known: new Set(),
    });
    assertEquals(bearingOf(repo), {
      bearing: [],
      unverified: ["own", "plain", "spread"],
    });
  });
});

Deno.test("lifecycle declarations: an unchanged source is not read again, and an edited one is recorded at its new fingerprint", async () => {
  await withDeclarationRepo(async (repo) => {
    await openCommand(repo);
    await openCommand(repo);
    assertEquals(repo.recorded, []);
    await Deno.writeTextFile(
      join(repo.modelsDir, "plain.ts"),
      modelSource(repo.types.plain, `\n  lifecycle: ${LIFECYCLE},`),
    );
    // indexing records it from the source it read, so no second read follows
    assertEquals(await backfillReadsDuring(repo, () => openCommand(repo)), []);
    assertEquals(repo.recorded, [join(repo.modelsDir, "plain.ts")]);
    assertEquals(bearingOf(repo), {
      bearing: ["own", "plain"],
      unverified: ["spread"],
    });
  });
});

Deno.test("lifecycle declarations: rows indexed before the column are read once from the catalog alone, then not again", async () => {
  await withDeclarationRepo(async (repo) => {
    await openCommand(repo);
    const db = new DatabaseSync(
      join(repo.dir, ".swamp", "_extension_catalog.db"),
    );
    try {
      db.exec(
        "UPDATE bundle_types SET declares_lifecycle = '', lifecycle_declaration_fingerprint = ''",
      );
    } finally {
      db.close();
    }
    await openCommand(repo, false);
    assertEquals(repo.recorded.length, 3);
    assertEquals(bearingOf(repo), { bearing: ["own"], unverified: ["spread"] });
    await openCommand(repo, false);
    assertEquals(repo.recorded, []);
  });
});

Deno.test("lifecycle declarations: a loaded type's own definition wins over the catalog", async () => {
  await withDeclarationRepo(async (repo) => {
    await openCommand(repo);
    const db = new DatabaseSync(
      join(repo.dir, ".swamp", "_extension_catalog.db"),
    );
    try {
      // the catalog wrongly says the lifecycle type declares none
      db.exec(
        "UPDATE bundle_types SET declares_lifecycle = 'none' WHERE declares_lifecycle = 'declares'",
      );
    } finally {
      db.close();
    }
    await openCommand(repo, false);
    assertEquals(bearingOf(repo).bearing, []);
    await modelRegistry.ensureTypeLoaded(repo.types.own);
    assertEquals(bearingOf(repo).bearing, ["own"]);
  });
});

Deno.test("lifecycle declarations: a spread export imported after an edit is answered by its live definition", async () => {
  await withDeclarationRepo(async (repo) => {
    await openCommand(repo);
    assertEquals(bearingOf(repo).unverified, ["spread"]);
    await Deno.writeTextFile(
      join(repo.modelsDir, "spread.ts"),
      `const shared = { lifecycle: ${LIFECYCLE} };\nexport const model = { ...shared, type: "${repo.types.spread}", version: "2026.12.14.2", methods: {} };\n`,
    );
    await openCommand(repo);
    assertEquals(bearingOf(repo), {
      bearing: ["own", "spread"],
      unverified: [],
    });
  });
});
