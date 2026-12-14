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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { ensureDir } from "@std/fs";
import { z } from "zod";
import { join } from "@std/path";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import {
  getExtensionMemberCollisions,
  modelKindAdapter,
  removeAttachedExtensionsForType,
} from "../src/domain/extensions/model_kind_adapter.ts";
import {
  isInvalidLifecycle,
  resolveLifecycle,
} from "../src/domain/models/lifecycle.ts";
import { readLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { createResourceWriter } from "../src/domain/models/data_writer.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createModelGetDeps, modelGet } from "../src/libswamp/models/get.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createTypeDescribeDeps,
  typeDescribe,
} from "../src/libswamp/types/describe.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../src/infrastructure/logging/extension_load_warnings.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

const BUNDLE_FAILS = "// this source does not bundle";

// sources import nothing, so a copy stands in for the loader's bundle
const copyingBundler = async (_cmd: string, args: string[]) => {
  const source = await Deno.readTextFile(args[args.length - 1]);
  if (source.includes(BUNDLE_FAILS)) {
    return { stdout: "", stderr: "error: unexpected token", code: 1 };
  }
  const out = args[args.indexOf("-o") + 1];
  await Deno.writeTextFile(out, source);
  return { stdout: "", stderr: "", code: 0 };
};

const CHANGE_LIFECYCLE = `{
    states: ["draft", "in_review", "approved"],
    initial: "draft",
    final: ["approved"],
    transitions: {
      submit: { from: ["draft"], to: "in_review" },
      approve: { from: ["in_review"], to: "approved" },
    },
  }`;

function typeSource(type: string, ownLifecycle?: string): string {
  return `const { z } = globalThis.__swamp_zod;
export const model = {
  type: "${type}",
  version: "2026.12.12.1",
  globalArguments: z.object({}),
  resources: {},
  methods: {
    submit: { description: "Submit", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
    approve: { description: "Approve", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
    show: { description: "Show", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
  },${ownLifecycle === undefined ? "" : `\n  lifecycle: ${ownLifecycle},`}
};
`;
}

/** an extension that attaches only a lifecycle, with no methods */
function attachSource(type: string, lifecycle = CHANGE_LIFECYCLE): string {
  return `export const extension = {
  type: "${type}",
  lifecycle: ${lifecycle},
};
`;
}

function methodsAddOnSource(type: string): string {
  return `const { z } = globalThis.__swamp_zod;
export const extension = {
  type: "${type}",
  methods: [{
    extra: {
      description: "Extra",
      arguments: z.object({ lifecycle: z.string().optional() }),
      execute: async () => ({ dataHandles: [] }),
    },
  }],
};
`;
}

interface Repo {
  dir: string;
  modelsDir: string;
  type: ModelType;
  catalog: ExtensionCatalogStore;
  lockfilePath: string;
  /** pulled extension trees indexed beside modelsDir */
  pulledDirs: string[];
  runningSwampVersion?: string;
}

/** a fresh command: the loader re-reads the catalog and the type loads again */
async function openCommand(
  repo: Repo,
  options: { rescan?: boolean } = {},
): Promise<void> {
  modelRegistry.invalidateType(repo.type);
  removeAttachedExtensionsForType(repo.type.normalized);
  const loader = new ExtensionLoader(
    stubDenoRuntime,
    modelKindAdapter,
    repo.dir,
    undefined,
    new ExtensionRepository({
      catalog: repo.catalog,
      lockfileRepository: await LockfileRepository.create(repo.lockfilePath),
      repoRoot: repo.dir,
    }),
    undefined,
    undefined,
    repo.runningSwampVersion,
  );
  if (options.rescan === false) {
    loader.registerFromCatalog();
  } else {
    await loader.buildIndex(repo.modelsDir, {
      indexOnly: true,
      additionalDirs: repo.pulledDirs,
    });
  }
  modelRegistry.setTypeLoader((t, entry) => loader.loadSingleType(t, entry));
  modelRegistry.setExtensionAttacher((t) =>
    loader.attachPendingExtensionsForType(t)
  );
}

async function withAttachRepo(
  files: (type: string) => Record<string, string>,
  fn: (repo: Repo) => Promise<void>,
  options: {
    env?: Record<string, string | undefined>;
    pulled?: (type: string) => Record<string, string>;
    minSwampVersion?: string;
    runningSwampVersion?: string;
  } = {},
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_attach_" }),
  );
  const modelsDir = join(dir, "extensions", "models");
  await initializeTestRepo(dir);
  await ensureDir(modelsDir);
  const lockfilePath = join(modelsDir, "upstream_extensions.json");
  await Deno.writeTextFile(lockfilePath, "{}");
  const type = ModelType.create(
    `@test/attach-${crypto.randomUUID().slice(0, 8)}`,
  );
  for (const [name, source] of Object.entries(files(type.normalized))) {
    await Deno.writeTextFile(join(modelsDir, name), source);
  }
  const pulledDirs: string[] = [];
  if (options.pulled) {
    const extDir = join(dir, ".swamp", "pulled-extensions", "@test", "ext");
    const pulledModels = join(extDir, "models");
    await ensureDir(pulledModels);
    const sources = options.pulled(type.normalized);
    await Deno.writeTextFile(
      join(extDir, "manifest.yaml"),
      [
        "manifestVersion: 1",
        'name: "@test/ext"',
        'version: "2026.12.11.1"',
        ...(options.minSwampVersion
          ? [`minSwampVersion: "${options.minSwampVersion}"`]
          : []),
        "models:",
        ...Object.keys(sources).map((name) => `  - ${name}`),
        "",
      ].join("\n"),
    );
    for (const [name, source] of Object.entries(sources)) {
      await Deno.writeTextFile(join(pulledModels, name), source);
    }
    pulledDirs.push(pulledModels);
  }
  const catalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  const repo: Repo = {
    dir,
    modelsDir,
    type,
    catalog,
    lockfilePath,
    pulledDirs,
    runningSwampVersion: options.runningSwampVersion,
  };
  resetExtensionLoadWarnings();
  try {
    await withMockedEnv(
      options.env ?? {},
      () =>
        withMockedCommand(copyingBundler, async () => {
          await openCommand(repo);
          await withRepoContext(dir, (ctx) =>
            ctx.definitionRepo.save(
              type,
              Definition.create({ name: "thing", type: type.normalized }),
            ));
          await fn(repo);
        }),
    );
  } finally {
    modelRegistry.setExtensionAttacher(null);
    modelRegistry.setExpectedLifecycleAttachers([]);
    modelRegistry.invalidateType(type);
    removeAttachedExtensionsForType(type.normalized);
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function withRepoContext<T>(
  dir: string,
  fn: (repo: RepositoryContext) => Promise<T>,
): Promise<T> {
  const repo = createRepositoryContext({ repoDir: dir });
  try {
    return await fn(repo);
  } finally {
    repo.catalogStore.close();
  }
}

/** the error code a run of the method ends with, or undefined when it ran */
async function run(repo: Repo, method: string): Promise<
  { code?: string; message: string } | undefined
> {
  return await withRepoContext(repo.dir, async (ctx) => {
    const deps = await createModelMethodRunDeps(repo.dir, ctx, {});
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "thing",
        methodName: method,
        inputs: {},
        lastEvaluated: false,
      }),
    );
    const error = events.find((e) => e.kind === "error");
    if (error?.kind !== "error") return undefined;
    // a run wraps the gate's refusal; its code is on the cause
    const cause = error.error.cause as { code?: string } | undefined;
    return {
      code: cause?.code ?? error.error.code,
      message: error.error.message,
    };
  });
}

async function record(repo: Repo) {
  return await withRepoContext(repo.dir, async (ctx) => {
    const found = await ctx.definitionRepo.findByNameGlobal("thing");
    const read = await readLifecycleRecord({
      repo: ctx.unifiedDataRepo,
      type: repo.type,
      modelId: found!.definition.id,
    });
    return read.kind === "read" ? read.value : undefined;
  });
}

async function lifecycleOf(repo: Repo) {
  const def = await modelRegistry.getOrLoad(repo.type);
  assert(def, "the target type loads");
  return resolveLifecycle(def);
}

const OWNER = "extensions/models/attach.ts";

Deno.test("lifecycle attach: a lifecycle-only extension gates its target, records itself as owner, and shows in behavior get and type describe", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
  }), async (repo) => {
    assertEquals((await run(repo, "approve"))?.code, "wrong_state");
    assertEquals(await run(repo, "submit"), undefined);
    const stored = await record(repo);
    assertEquals([stored?.state, stored?.lifecycleOwner], [
      "in_review",
      OWNER,
    ]);
    assertEquals(await run(repo, "show"), undefined);

    const got = await withRepoContext(repo.dir, async (ctx) => {
      const events = await collect(
        modelGet(
          createLibSwampContext(),
          await createModelGetDeps(ctx.definitionRepo, {
            dataRepo: ctx.unifiedDataRepo,
          }),
          "thing",
        ),
      );
      const done = events.find((e) => e.kind === "completed");
      return done?.kind === "completed" ? done.data : undefined;
    });
    assertEquals(got?.lifecycle?.state, "in_review");

    const described = await collect(
      typeDescribe(
        createLibSwampContext(),
        createTypeDescribeDeps(),
        repo.type,
      ),
    );
    const done = described.find((e) => e.kind === "completed");
    const graph = done?.kind === "completed" ? done.data.lifecycle : undefined;
    assert(graph && !("error" in graph), JSON.stringify(graph));
    assertEquals([graph.owner, graph.initial], [OWNER, "draft"]);
  });
});

Deno.test("lifecycle attach: a type's own lifecycle wins over an attached one, with a load warning naming both", async () => {
  const own = `{
    states: ["open", "closed"],
    initial: "open",
    final: ["closed"],
    transitions: { approve: { from: ["open"], to: "closed" } },
  }`;
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type, own),
    "attach.ts": attachSource(type),
  }), async (repo) => {
    const resolved = await lifecycleOf(repo);
    assert(resolved && !isInvalidLifecycle(resolved));
    assertEquals(resolved.owner, repo.type.normalized);
    assertEquals(await run(repo, "approve"), undefined);
    const warning = getExtensionLoadWarnings().find((w) =>
      w.error.includes("declares its own lifecycle")
    );
    assert(warning, "a warning names the ignored attachment");
    assertStringIncludes(warning.error, repo.type.normalized);
    assertStringIncludes(warning.error, OWNER);
  });
});

Deno.test("lifecycle attach: two extensions attaching lifecycles to one type refuse its mutating methods naming both, and are reported as a collision", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
    "attach_two.ts": attachSource(type),
  }), async (repo) => {
    const refused = await run(repo, "submit");
    assertEquals(refused?.code, "lifecycle_invalid");
    assertStringIncludes(refused!.message, OWNER);
    assertStringIncludes(refused!.message, "extensions/models/attach_two.ts");
    assertEquals(await run(repo, "show"), undefined);
    assertEquals(await record(repo), undefined);

    const set = await withRepoContext(repo.dir, async (ctx) => {
      const found = await ctx.definitionRepo.findByNameGlobal("thing");
      return await collect(
        modelLifecycleSet(
          createLibSwampContext(),
          createModelLifecycleSetDeps(ctx.definitionRepo, ctx.unifiedDataRepo),
          {
            modelType: repo.type,
            modelId: found!.definition.id,
            state: "in_review",
          },
        ),
      );
    });
    const setError = set.find((e) => e.kind === "error");
    assertEquals(
      setError?.kind === "error" ? setError.error.code : undefined,
      "lifecycle_invalid",
    );
    assertEquals(await record(repo), undefined);

    const got = await withRepoContext(repo.dir, async (ctx) => {
      const events = await collect(
        modelGet(
          createLibSwampContext(),
          await createModelGetDeps(ctx.definitionRepo, {
            dataRepo: ctx.unifiedDataRepo,
          }),
          "thing",
        ),
      );
      const done = events.find((e) => e.kind === "completed");
      return done?.kind === "completed" ? done.data : undefined;
    });
    assertEquals(got?.lifecycle?.state, null);
    assertStringIncludes(got?.lifecycle?.error ?? "", "attach_two.ts");
    const described = await collect(
      typeDescribe(
        createLibSwampContext(),
        createTypeDescribeDeps(),
        repo.type,
      ),
    );
    const done = described.find((e) => e.kind === "completed");
    const graph = done?.kind === "completed" ? done.data.lifecycle : undefined;
    assert(graph && "error" in graph, JSON.stringify(graph));
    assertEquals(graph.owners, [OWNER, "extensions/models/attach_two.ts"]);

    const collision = getExtensionMemberCollisions().find((c) =>
      c.type === repo.type.normalized && c.memberKind === "lifecycle"
    );
    assertEquals(collision?.losers.length, 2);
  });
});

for (const value of [undefined, "0", "1"]) {
  Deno.test(`lifecycle attach: the former experimental variable no longer matters (${value ?? "unset"}): an attached lifecycle gates its target`, async () => {
    await withAttachRepo((type) => ({
      "thing.ts": typeSource(type),
      "attach.ts": attachSource(type),
    }), async (repo) => {
      assertEquals((await run(repo, "approve"))?.code, "wrong_state");
      assertEquals(await run(repo, "submit"), undefined);
      assertEquals((await record(repo))?.state, "in_review");
    }, { env: { SWAMP_EXPERIMENTAL_LIFECYCLES: value } });
  });
}

Deno.test("lifecycle attach: an invalid attached lifecycle refuses the target's mutating methods listing its issues", async () => {
  const invalid = `{
    states: ["draft", "done"],
    initial: "missing",
    final: ["done"],
    transitions: { submit: { from: ["draft"], to: "done" } },
  }`;
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type, invalid),
  }), async (repo) => {
    const refused = await run(repo, "submit");
    assertEquals(refused?.code, "lifecycle_invalid");
    assertStringIncludes(refused!.message, "missing");
  });
});

Deno.test("lifecycle attach: an attaching extension the catalog indexed that fails to load leaves its target refused, not ungated", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": `throw new Error("broken at import");\n` + attachSource(type),
  }), async (repo) => {
    const refused = await run(repo, "submit");
    assertEquals(refused?.code, "lifecycle_invalid");
    assertStringIncludes(refused!.message, "failed to load");
    assertEquals(await record(repo), undefined);
  });
});

Deno.test("lifecycle attach: an attaching extension whose source failed to build keeps its target refused on every later command, even with no type on its row", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
  }), async (repo) => {
    assertEquals(await run(repo, "submit"), undefined);
    await Deno.writeTextFile(
      join(repo.modelsDir, "attach.ts"),
      `${BUNDLE_FAILS}\n${attachSource(repo.type.normalized)}`,
    );
    await openCommand(repo);
    // the row a failed build leaves, as the source failure recorder writes it:
    // no type, so only the source can say what it attaches to
    const row = repo.catalog.findByKind("extension")[0];
    repo.catalog.upsert({
      ...row,
      type_normalized: "",
      extends_type: "",
      state: "BundleBuildFailed",
      last_error: "error: unexpected token",
    });
    for (let command = 0; command < 2; command++) {
      // a warm command whose catalog is fresh registers it without a rescan
      await openCommand(repo, { rescan: false });
      assertEquals(
        repo.catalog.findByKind("extension")[0]?.state,
        "BundleBuildFailed",
      );
      const refused = await run(repo, "approve");
      assertEquals(refused?.code, "lifecycle_invalid");
      assertStringIncludes(refused!.message, "failed to load");
    }
    assertEquals((await record(repo))?.state, "in_review");
  });
});

Deno.test("lifecycle attach: a failed methods-only add-on that mentions lifecycle in a comment, a string or an argument does not refuse its target", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "extra.ts": `// lifecycle: later\n${methodsAddOnSource(type)}`.replace(
      `description: "Extra"`,
      `description: "lifecycle: none"`,
    ),
  }), async (repo) => {
    assertEquals(
      modelKindAdapter.attachesLifecycle!(
        await Deno.readTextFile(join(repo.modelsDir, "extra.ts")),
      ),
      false,
    );
    const row = repo.catalog.findByKind("extension")[0];
    repo.catalog.upsert({
      ...row,
      type_normalized: "",
      extends_type: "",
      state: "BundleBuildFailed",
      last_error: "error: unexpected token",
    });
    await openCommand(repo, { rescan: false });
    assertEquals(await lifecycleOf(repo), undefined);
    assertEquals(await run(repo, "submit"), undefined);
  });
});

Deno.test("lifecycle attach: detaching ungates the target and keeps its record; the same owner resumes, another owner gives lifecycle_changed until lifecycle set", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
  }), async (repo) => {
    assertEquals(await run(repo, "submit"), undefined);

    const attach = await Deno.readTextFile(join(repo.modelsDir, "attach.ts"));
    await Deno.remove(join(repo.modelsDir, "attach.ts"));
    await openCommand(repo);
    assertEquals(await lifecycleOf(repo), undefined);
    assertEquals((await record(repo))?.state, "in_review");

    await Deno.writeTextFile(join(repo.modelsDir, "attach.ts"), attach);
    await openCommand(repo);
    assertEquals((await run(repo, "submit"))?.code, "wrong_state");

    await Deno.rename(
      join(repo.modelsDir, "attach.ts"),
      join(repo.modelsDir, "attach_renamed.ts"),
    );
    await openCommand(repo);
    assertEquals((await run(repo, "approve"))?.code, "lifecycle_changed");

    const set = await withRepoContext(repo.dir, async (ctx) => {
      const found = await ctx.definitionRepo.findByNameGlobal("thing");
      return await collect(
        modelLifecycleSet(
          createLibSwampContext(),
          createModelLifecycleSetDeps(ctx.definitionRepo, ctx.unifiedDataRepo),
          {
            modelType: repo.type,
            modelId: found!.definition.id,
            state: "in_review",
          },
        ),
      );
    });
    assertEquals(set.filter((e) => e.kind === "error"), []);
    assertEquals(await run(repo, "approve"), undefined);
    assertEquals(
      (await record(repo))?.lifecycleOwner,
      "extensions/models/attach_renamed.ts",
    );
  });
});

Deno.test("lifecycle attach: a type with only a methods add-on has no lifecycle and its runs read no lifecycle record, even when an argument is named lifecycle", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "extra.ts": methodsAddOnSource(type),
  }), async (repo) => {
    assertEquals(await lifecycleOf(repo), undefined);
    const reads: string[] = [];
    await withRepoContext(repo.dir, async (ctx) => {
      const data = ctx.unifiedDataRepo;
      const getContent = data.getContent.bind(data);
      data.getContent = (type, modelId, name, version) => {
        reads.push(name);
        return getContent(type, modelId, name, version);
      };
      const deps = await createModelMethodRunDeps(repo.dir, ctx, {});
      for (const method of ["submit", "extra"]) {
        const events = await collect(
          modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: "thing",
            methodName: method,
            inputs: {},
            lastEvaluated: false,
          }),
        );
        assertEquals(events.filter((e) => e.kind === "error"), []);
      }
    });
    assertEquals(reads.filter((name) => name.startsWith("_lifecycle")), []);
  });
});

Deno.test("lifecycle attach: a pulled attaching extension refused for its minSwampVersion leaves its target refused, not ungated", async () => {
  await withAttachRepo(
    (type) => ({ "thing.ts": typeSource(type) }),
    async (repo) => {
      const refused = await run(repo, "submit");
      assertEquals(refused?.code, "lifecycle_invalid");
      assertStringIncludes(refused!.message, "failed to load");
      assertEquals(await record(repo), undefined);
    },
    {
      pulled: (type) => ({ "attach.ts": attachSource(type) }),
      minSwampVersion: "20261211.120000.0",
      runningSwampVersion: "20261210.000000.0-sha.abc12345",
    },
  );
});

Deno.test("lifecycle attach catalog: a source an older binary re-indexed moves only its fingerprint, so the flag is re-read from source, and a second pass writes nothing", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": `export const extension = { type: "${type}" };\n`,
  }), async (repo) => {
    const before = repo.catalog.findByKind("extension")[0];
    assertEquals(
      repo.catalog.lifecycleAttachmentFlags("extension").get(
        before.source_path,
      ),
      { attaches: false, fingerprint: before.source_fingerprint },
    );
    // the file gains a lifecycle under an older binary, whose upsert moves the
    // fingerprint and never names the flag columns
    await Deno.writeTextFile(
      join(repo.modelsDir, "attach.ts"),
      attachSource(repo.type.normalized),
    );
    repo.catalog.upsert({ ...before, source_fingerprint: "older-binary" });
    assertEquals(
      repo.catalog.lifecycleAttachmentFlags("extension").get(
        before.source_path,
      ),
      { attaches: false, fingerprint: before.source_fingerprint },
    );

    const writes: string[] = [];
    const set = repo.catalog.setLifecycleAttachmentFlag.bind(repo.catalog);
    repo.catalog.setLifecycleAttachmentFlag = (path, attaches, fp) => {
      writes.push(path);
      set(path, attaches, fp);
    };
    await openCommand(repo);
    const row = repo.catalog.findByKind("extension")[0];
    assertEquals(
      repo.catalog.lifecycleAttachmentFlags("extension").get(row.source_path),
      { attaches: true, fingerprint: row.source_fingerprint },
    );
    assertEquals(writes, [row.source_path]);
    assertEquals((await run(repo, "approve"))?.code, "wrong_state");

    writes.length = 0;
    await openCommand(repo);
    assertEquals(writes, []);
  });
});

Deno.test("lifecycle attach catalog: an interrupted pass leaves every row it reached consistent and the next open completes the rest", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
    "extra.ts": methodsAddOnSource(type),
  }), async (repo) => {
    const rows = repo.catalog.findByKind("extension");
    // as a catalog from before the columns: nothing has been read yet
    for (const row of rows) {
      repo.catalog.setLifecycleAttachmentFlag(row.source_path, false, "");
    }
    const set = repo.catalog.setLifecycleAttachmentFlag.bind(repo.catalog);
    let left = 1;
    repo.catalog.setLifecycleAttachmentFlag = (path, attaches, fp) => {
      if (left-- <= 0) throw new Error("interrupted");
      set(path, attaches, fp);
    };
    await openCommand(repo).catch(() => {});
    repo.catalog.setLifecycleAttachmentFlag = set;

    await openCommand(repo);
    const flags = repo.catalog.lifecycleAttachmentFlags("extension");
    for (const row of repo.catalog.findByKind("extension")) {
      assertEquals(flags.get(row.source_path), {
        attaches: modelKindAdapter.attachesLifecycle!(
          await Deno.readTextFile(row.source_path),
        ),
        fingerprint: row.source_fingerprint,
      });
    }
    assertEquals((await run(repo, "approve"))?.code, "wrong_state");
  });
});

Deno.test("lifecycle attach catalog: a flag write that fails, as on a busy catalog, still gates the target and is retried on the next open", async () => {
  await withAttachRepo((type) => ({
    "thing.ts": typeSource(type),
    "attach.ts": attachSource(type),
  }), async (repo) => {
    const row = repo.catalog.findByKind("extension")[0];
    repo.catalog.setLifecycleAttachmentFlag(row.source_path, false, "");
    const set = repo.catalog.setLifecycleAttachmentFlag.bind(repo.catalog);
    repo.catalog.setLifecycleAttachmentFlag = () => {
      throw new Error("database is locked");
    };
    await openCommand(repo);
    assertEquals((await run(repo, "approve"))?.code, "wrong_state");
    assertEquals(
      repo.catalog.lifecycleAttachmentFlags("extension").get(row.source_path)
        ?.fingerprint,
      "",
    );

    repo.catalog.setLifecycleAttachmentFlag = set;
    await openCommand(repo);
    assertEquals(
      repo.catalog.lifecycleAttachmentFlags("extension").get(row.source_path),
      {
        attaches: true,
        fingerprint: repo.catalog.findByKind("extension")[0].source_fingerprint,
      },
    );
  });
});

Deno.test("lifecycle attach catalog: an older binary's insert, naming only the columns it knows, still works and the new columns take their defaults", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_lifecycle_catalog_" });
  const dbPath = join(dir, "catalog.db");
  const catalog = new ExtensionCatalogStore(dbPath);
  try {
    catalog.upsert({
      source_path: join(dir, "a.ts"),
      type_normalized: "@test/a",
      kind: "extension",
      bundle_path: "",
      version: "",
      description: "",
      extends_type: "@test/a",
      source_mtime: "",
      source_fingerprint: "fp",
    });
    const [row] = catalog.findByKind("extension");
    assertEquals(
      Object.keys(row).sort(),
      [
        "bundle_path",
        "description",
        "extends_type",
        "extension_name",
        "extension_version",
        "kind",
        "last_error",
        "source_fingerprint",
        "source_mtime",
        "source_path",
        "state",
        "type_normalized",
        "version",
      ],
    );
    assertEquals(
      catalog.lifecycleAttachmentFlags("extension").get(row.source_path),
      { attaches: false, fingerprint: "" },
    );
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

for (const attachers of [["attach.ts"], ["attach.ts", "attach_two.ts"]]) {
  Deno.test(`lifecycle attach: a method cannot write _lifecycle or _lifecycle_intent on a type ${attachers.length === 1 ? "with an attached lifecycle" : "whose attached lifecycles are refused"}`, async () => {
    await withAttachRepo((type) => ({
      "thing.ts": typeSource(type),
      ...Object.fromEntries(
        attachers.map((file) => [file, attachSource(type)]),
      ),
    }), async (repo) => {
      await modelRegistry.getOrLoad(repo.type);
      await withRepoContext(repo.dir, async (ctx) => {
        const found = await ctx.definitionRepo.findByNameGlobal("thing");
        const { writeResource } = createResourceWriter(
          ctx.unifiedDataRepo,
          repo.type,
          found!.definition.id,
          {
            item: {
              schema: z.object({}).passthrough(),
              lifetime: "infinite",
              garbageCollection: 10,
            },
          },
        );
        for (const name of ["_lifecycle", "_lifecycle_intent"]) {
          const error = await assertRejects(() =>
            writeResource("item", name, { state: "approved" })
          );
          assertStringIncludes(
            (error as Error).message,
            "reserved for the lifecycle",
          );
        }
      });
      assertEquals(await record(repo), undefined);
    });
  });
}
