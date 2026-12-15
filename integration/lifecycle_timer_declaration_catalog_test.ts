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

import { assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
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
import { extensionMemberDoctorDeps } from "../src/libswamp/extensions/doctor.ts";
import { loadedTimerTypes } from "../src/serve/lifecycle_timer_wiring.ts";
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

const UNTIMED = `{
    states: ["draft", "done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
  }`;
const TIMED = `{
    states: ["draft", "done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
    timers: [{ in: "draft", after: "1h", run: "finish" }],
  }`;

function modelSource(type: string, extra = "", prelude = ""): string {
  return `${prelude}const { z } = globalThis.__swamp_zod;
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
  types: { timed: string; untimed: string; plain: string; wrapped: string };
}

async function openCommand(repo: Repo): Promise<void> {
  for (const type of Object.values(repo.types)) {
    modelRegistry.invalidateType(ModelType.create(type));
  }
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
  await loader.buildIndex(repo.modelsDir, { indexOnly: true });
  modelRegistry.setTypeLoader((t, entry) => loader.loadSingleType(t, entry));
}

async function withTimerRepo(fn: (repo: Repo) => Promise<void>) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_timer_declaration_" }),
  );
  const modelsDir = join(dir, "extensions", "models");
  await initializeTestRepo(dir);
  await ensureDir(modelsDir);
  await Deno.writeTextFile(join(modelsDir, "upstream_extensions.json"), "{}");
  const id = crypto.randomUUID().slice(0, 8);
  const types = {
    timed: `@test/timed-${id}`,
    untimed: `@test/untimed-${id}`,
    plain: `@test/plain-${id}`,
    wrapped: `@test/wrapped-${id}`,
  };
  await Deno.writeTextFile(
    join(modelsDir, "timed.ts"),
    modelSource(types.timed, `\n  lifecycle: ${TIMED},`),
  );
  await Deno.writeTextFile(
    join(modelsDir, "untimed.ts"),
    modelSource(types.untimed, `\n  lifecycle: ${UNTIMED},`),
  );
  await Deno.writeTextFile(
    join(modelsDir, "plain.ts"),
    modelSource(types.plain),
  );
  await Deno.writeTextFile(
    join(modelsDir, "wrapped.ts"),
    modelSource(
      types.wrapped,
      `\n  lifecycle: shared,`,
      `const shared = ${UNTIMED};\n`,
    ),
  );
  const catalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  try {
    await withMockedCommand(
      copyingBundler,
      () => fn({ dir, modelsDir, catalog, types }),
    );
  } finally {
    for (const type of Object.values(types)) {
      modelRegistry.invalidateType(ModelType.create(type));
    }
    const empty = {
      declaring: new Set<string>(),
      unverified: new Set<string>(),
      known: new Set<string>(),
    };
    modelRegistry.setCatalogTimerDeclarations(empty);
    modelRegistry.setCatalogLifecycleDeclarations(empty);
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function timerBearingOf(repo: Repo) {
  const { bearing, unverified } = modelRegistry.timerBearingTypes();
  const pick = (set: Set<string>) =>
    Object.entries(repo.types).filter(([, t]) => set.has(t)).map(([k]) => k)
      .sort();
  return { bearing: pick(bearing), unverified: pick(unverified) };
}

Deno.test("timer declarations: indexing records which types declare timers statically, a lifecycle given by name is unverified, and nothing is imported", async () => {
  await withTimerRepo(async (repo) => {
    await openCommand(repo);
    assertEquals(timerBearingOf(repo), {
      bearing: ["timed"],
      unverified: ["wrapped"],
    });
    for (const type of Object.values(repo.types)) {
      assertEquals(modelRegistry.get(type), undefined, `${type} not imported`);
    }
  });
});

Deno.test("timer declarations: the timer service loads a type it was never asked about, because the catalog says it declares timers", async () => {
  await withTimerRepo(async (repo) => {
    await openCommand(repo);
    const found = (await loadedTimerTypes(modelRegistry)).filter((t) =>
      Object.values(repo.types).includes(t)
    );
    assertEquals(found, [repo.types.timed]);
    assertEquals(modelRegistry.get(repo.types.plain), undefined);
    assertEquals(modelRegistry.get(repo.types.untimed), undefined);
  });
});

Deno.test("timer declarations: an edited source is recorded at its new fingerprint", async () => {
  await withTimerRepo(async (repo) => {
    await openCommand(repo);
    await Deno.writeTextFile(
      join(repo.modelsDir, "timed.ts"),
      modelSource(repo.types.timed, `\n  lifecycle: ${UNTIMED},`),
    );
    await openCommand(repo);
    assertEquals(timerBearingOf(repo).bearing, []);
  });
});

Deno.test("timer declarations: a type the catalog has no timer answer for is unverified, never timer-less", async () => {
  await withTimerRepo(async (repo) => {
    await openCommand(repo);
    modelRegistry.setCatalogTimerDeclarations({
      declaring: new Set(),
      unverified: new Set(),
      known: new Set(),
    });
    assertEquals(timerBearingOf(repo), {
      bearing: [],
      unverified: ["plain", "timed", "untimed", "wrapped"],
    });
  });
});

Deno.test("doctor extensions: a repo's own lazy type with an initial-state timer gets its finding, and a type without a lifecycle is not loaded", async () => {
  await withTimerRepo(async (repo) => {
    await openCommand(repo);
    const deps = extensionMemberDoctorDeps({ findByKind: () => [] });
    const ours = () =>
      deps.getLifecycleFindings!().filter((f) =>
        Object.values(repo.types).includes(f.type)
      ).map((f) => [f.type, f.kind]);
    assertEquals(ours(), []);
    await deps.loadLifecycleTypes!();
    assertEquals(ours(), [[repo.types.timed, "timer_never_armed"]]);
    assertEquals(modelRegistry.get(repo.types.plain), undefined);
  });
});
