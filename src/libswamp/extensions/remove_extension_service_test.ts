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

import { stubInstallExtension } from "./install_test_helpers.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join, relative } from "@std/path";
import { ensureDir } from "@std/fs";
import { RemoveExtensionService } from "./remove_extension_service.ts";
import { InstallExtensionService } from "./install_extension_service.ts";
import type { InstallContext, InstallResult } from "./pull.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { FaultingStubRepository } from "../../infrastructure/persistence/test_helpers/faulting_stub_repository.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { canonicalLockfilePath } from "../../infrastructure/persistence/upstream_extensions.ts";
import { pulledExtensionsLock } from "../../infrastructure/persistence/pulled_extensions_lock.ts";
import {
  bundleNamespace,
  extensionInstallRoots,
  resolvePulledExtensionsRoot,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { ExtensionInstallTransaction } from "../../infrastructure/persistence/extension_install_transaction.ts";
import {
  crashAware,
  SimulatedInstallCrash,
} from "../../infrastructure/persistence/test_helpers/install_crash.ts";
import { STAGING_DIR_NAME } from "../../domain/extensions/install_journal.ts";
import { UserError } from "../../domain/errors.ts";
import type { DenoRuntime } from "../../domain/runtime/deno_runtime.ts";

import "../../domain/models/models.ts";

const testDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

async function withFixtureRepo(
  fn: (args: {
    repoDir: string;
    repository: ExtensionRepository;
    catalog: ExtensionCatalogStore;
    lockfileRepository: LockfileRepository;
  }) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_resvc_test_" });
  await ensureDir(join(repoDir, ".swamp"));
  const dbPath = join(repoDir, ".swamp", "_extension_catalog.db");
  const lockfilePath = join(
    repoDir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  await ensureDir(join(repoDir, "extensions", "models"));
  await Deno.writeTextFile(lockfilePath, "{}");

  const catalog = new ExtensionCatalogStore(dbPath);
  const lockfileRepository = await LockfileRepository.create(lockfilePath);
  const repository = new ExtensionRepository({
    catalog,
    lockfileRepository,
    repoRoot: repoDir,
  });

  try {
    await fn({ repoDir, repository, catalog, lockfileRepository });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

async function stageModel(
  repoDir: string,
  extName: string,
  fileName: string,
  modelCode: string,
): Promise<string> {
  const modelsDir = join(
    swampPath(repoDir, "pulled-extensions"),
    extName,
    "models",
  );
  await ensureDir(modelsDir);
  const path = join(modelsDir, fileName);
  await Deno.writeTextFile(path, modelCode);
  return path;
}

function makeStubInstallResult(
  extName: string,
  version: string,
  files: string[],
): InstallResult {
  return {
    name: extName,
    version,
    description: undefined,
    extractedFiles: files,
    integrityStatus: "verified",
    repository: undefined,
    platforms: [],
    safetyWarnings: [],
    binaries: [],
    conflicts: [],
    missingSourceFiles: [],
    hasSkills: false,
    hasSkillScripts: false,
    skillFiles: [],
    dependencies: [],
    dependencyResults: [],
    extendsTypes: [],
    pruned: [],
    shadowedTypes: [],
    createdPaths: files,
  };
}

function makeInstallContext(
  repoDir: string,
  lockfileRepository: LockfileRepository,
): InstallContext {
  return {
    getExtension: () => Promise.reject(new Error("stub")),
    downloadArchive: () => Promise.reject(new Error("stub")),
    getChecksum: () => Promise.resolve(null),
    lockfileRepository,
    skillsDirs: [join(repoDir, ".claude", "skills")],
    repoDir,
    force: false,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
  };
}

const MINIMAL_MODEL_CODE = (typeId: string) => `
import { z } from "npm:zod@4";

export const model = {
  type: "${typeId}",
  version: "2026.05.05.1",
  globalArguments: z.object({}),
  resources: {
    "data": {
      description: "x",
      schema: z.object({}),
      lifetime: "infinite",
      garbageCollection: 1,
    },
  },
  methods: {
    noop: {
      description: "noop",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  },
};
`;

Deno.test(
  "swamp-club#201: rm via service prunes catalog rows (lifecycle-layer reproducer)",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/issue201-${ts}`;
        const typeId = `@test/issue201-model-${ts}`;
        await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(typeId),
        );

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/model.ts`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extName, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        assertEquals(
          repository.loadByName(extName).length,
          1,
          "Pre-rm: catalog must have a row for the extension",
        );
        assertEquals(
          lockfileRepository.getEntry(extName)?.version,
          "1.0.0",
          "Pre-rm: lockfile must have the entry",
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        const result = await removeSvc.execute(extName);

        assertEquals(
          repository.loadByName(extName).length,
          0,
          "swamp-club#201: catalog must be empty for this extension after rm",
        );
        assertEquals(
          lockfileRepository.getEntry(extName),
          null,
          "Post-rm: lockfile entry must be gone",
        );
        assertEquals(result.name, extName);
        assertEquals(result.version, "1.0.0");
        assertEquals(
          result.filesDeleted >= 1,
          true,
          "Post-rm: tracked files were deleted",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: double-rm yields a clean UserError on the second call",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/double-rm-${ts}`;
        const typeId = `@test/double-rm-model-${ts}`;
        await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(typeId),
        );

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/model.ts`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extName, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });

        await removeSvc.execute(extName);

        await assertRejects(
          () => removeSvc.execute(extName),
          UserError,
          "is not installed",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: rm of never-installed extension throws UserError",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });

        await assertRejects(
          () => removeSvc.execute("@test/never-installed"),
          UserError,
          "is not installed",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: rm of one extension does not touch others",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extA = `@test/preserve-a-${ts}`;
        const extB = `@test/preserve-b-${ts}`;
        const typeA = `@test/preserve-type-a-${ts}`;
        const typeB = `@test/preserve-type-b-${ts}`;

        await stageModel(repoDir, extA, "a.ts", MINIMAL_MODEL_CODE(typeA));
        await stageModel(repoDir, extB, "b.ts", MINIMAL_MODEL_CODE(typeB));

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            const fileName = ref.name === extA ? "a.ts" : "b.ts";
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/${fileName}`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/${fileName}`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extA, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );
        await installSvc.execute(
          { name: extB, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );
        assertEquals(repository.loadByName(extA).length, 1);
        assertEquals(repository.loadByName(extB).length, 1);

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extA);

        assertEquals(repository.loadByName(extA).length, 0);
        assertEquals(lockfileRepository.getEntry(extA), null);
        assertEquals(repository.loadByName(extB).length, 1);
        assertEquals(lockfileRepository.getEntry(extB)?.version, "1.0.0");
      },
    );
  },
);

// order is catalog tombstone-save, lockfile remove, FS delete; a fault in the
// first rolls back and leaves the extension installed, so a retry is a clean
// re-rm

Deno.test(
  "RemoveExtensionService.execute: catalog saveAll fault leaves install state unchanged and retry succeeds",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, catalog, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/crash-rm-${ts}`;
        const typeId = `@test/crash-rm-model-${ts}`;
        await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(typeId),
        );

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
            return makeStubInstallResult(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
          }),
        });
        await installSvc.execute(
          { name: extName, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        const preFaultRows = catalog.findAll().length;
        assertEquals(repository.loadByName(extName).length, 1);
        assertEquals(lockfileRepository.getEntry(extName)?.version, "1.0.0");

        const faultingRepo = new FaultingStubRepository({
          catalog,
          lockfileRepository,
          repoRoot: repoDir,
        });
        faultingRepo.injectSaveAllFault(
          new Error("simulated SQLite I/O fault during rm"),
        );

        const removeSvc = new RemoveExtensionService({
          repository: faultingRepo,
          lockfileRepository,
          repoDir,
        });

        const thrown = await assertRejects(
          () => removeSvc.execute(extName),
          UserError,
          "Remove failed",
        );
        if (!(thrown.message.includes(extName))) {
          throw new Error(
            `expected message to name extension ${extName}, got: ${thrown.message}`,
          );
        }
        if (!(thrown.message.includes("Retry"))) {
          throw new Error(
            `expected message to suggest retry, got: ${thrown.message}`,
          );
        }
        if (
          !(thrown.message.includes("simulated SQLite I/O fault during rm"))
        ) {
          throw new Error(
            `expected message to include underlying fault, got: ${thrown.message}`,
          );
        }
        assertEquals(catalog.findAll().length, preFaultRows);
        assertEquals(repository.loadByName(extName).length, 1);
        assertEquals(lockfileRepository.getEntry(extName)?.version, "1.0.0");

        await removeSvc.execute(extName);
        assertEquals(repository.loadByName(extName).length, 0);
        assertEquals(lockfileRepository.getEntry(extName), null);
      },
    );
  },
);

// tests hardcode the scaffold names rather than importing
// PER_EXTENSION_SCAFFOLD_DIRS, so a silent shrinkage of that constant shows up
// as a regression

async function stageScaffoldDirs(extRoot: string): Promise<void> {
  for (
    const kind of [
      "models",
      "workflows",
      "vaults",
      "datastores",
      "reports",
      "webhooks",
      "files",
    ]
  ) {
    await ensureDir(join(extRoot, kind));
  }
}

Deno.test(
  "swamp-club#383: rm prunes empty per-extension scaffold dirs (canonical)",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/scaffold-${ts}`;
        const typeId = `@test/scaffold-model-${ts}`;
        await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(typeId),
        );
        const extRoot = join(
          swampPath(repoDir, "pulled-extensions"),
          extName,
        );
        await stageScaffoldDirs(extRoot);

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/model.ts`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extName, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extName);

        await assertRejects(
          () => Deno.stat(extRoot),
          Deno.errors.NotFound,
          undefined,
          "Post-rm: per-extension subtree must be removed",
        );
        const scopeDir = join(
          swampPath(repoDir, "pulled-extensions"),
          "@test",
        );
        await assertRejects(
          () => Deno.stat(scopeDir),
          Deno.errors.NotFound,
          undefined,
          "Post-rm: empty scope dir must be removed",
        );
      },
    );
  },
);

Deno.test(
  "swamp-club#383: rm preserves sibling extension under the same @scope",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extA = `@test/sibling-a-${ts}`;
        const extB = `@test/sibling-b-${ts}`;
        const typeA = `@test/sibling-type-a-${ts}`;
        const typeB = `@test/sibling-type-b-${ts}`;
        await stageModel(repoDir, extA, "a.ts", MINIMAL_MODEL_CODE(typeA));
        await stageModel(repoDir, extB, "b.ts", MINIMAL_MODEL_CODE(typeB));
        const extRootA = join(
          swampPath(repoDir, "pulled-extensions"),
          extA,
        );
        const extRootB = join(
          swampPath(repoDir, "pulled-extensions"),
          extB,
        );
        await stageScaffoldDirs(extRootA);
        await stageScaffoldDirs(extRootB);

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            const fileName = ref.name === extA ? "a.ts" : "b.ts";
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/${fileName}`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/${fileName}`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extA, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );
        await installSvc.execute(
          { name: extB, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extA);

        await assertRejects(
          () => Deno.stat(extRootA),
          Deno.errors.NotFound,
          undefined,
          "Post-rm: extA subtree must be removed",
        );
        const bStat = await Deno.stat(extRootB);
        assertEquals(
          bStat.isDirectory,
          true,
          "Post-rm: extB subtree must be preserved",
        );
        const bModelStat = await Deno.stat(
          join(extRootB, "models", "b.ts"),
        );
        assertEquals(
          bModelStat.isFile,
          true,
          "Post-rm: extB tracked file must be preserved",
        );
        const scopeStat = await Deno.stat(
          join(swampPath(repoDir, "pulled-extensions"), "@test"),
        );
        assertEquals(
          scopeStat.isDirectory,
          true,
          "Post-rm: shared @scope dir must be preserved",
        );
      },
    );
  },
);

Deno.test(
  "swamp-club#383: rm prunes scaffold dirs for flat (non-scoped) extension names",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `flat-scaffold-${ts}`;
        const typeId = `flat-scaffold-model-${ts}`;
        await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(typeId),
        );
        const extRoot = join(
          swampPath(repoDir, "pulled-extensions"),
          extName,
        );
        await stageScaffoldDirs(extRoot);

        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "1.0.0",
              [`.swamp/pulled-extensions/${ref.name}/models/model.ts`],
            );
            return makeStubInstallResult(ref.name, "1.0.0", [
              `.swamp/pulled-extensions/${ref.name}/models/model.ts`,
            ]);
          }),
        });
        await installSvc.execute(
          { name: extName, version: "1.0.0" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extName);

        await assertRejects(
          () => Deno.stat(extRoot),
          Deno.errors.NotFound,
          undefined,
          "Post-rm: flat-name subtree must be removed",
        );
      },
    );
  },
);

// tests hardcode the (sourceKind, bundleKind) pairs rather than importing them,
// so a silent change to the mapping shows up as a regression

const BUNDLE_MAPPINGS: ReadonlyArray<[string, string]> = [
  ["models", "bundles"],
  ["vaults", "vault-bundles"],
  ["datastores", "datastore-bundles"],
  ["reports", "report-bundles"],
  ["webhooks", "webhook-bundles"],
];

async function stageBundleNamespaceDirs(
  repoDir: string,
  extName: string,
): Promise<void> {
  const extensionRoot = join(
    swampPath(repoDir, "pulled-extensions"),
    extName,
  );
  for (const [sourceKind, bundleKind] of BUNDLE_MAPPINGS) {
    const hash = bundleNamespace(
      join(extensionRoot, sourceKind),
      repoDir,
    );
    await ensureDir(join(swampPath(repoDir, bundleKind), hash));
  }
}

Deno.test(
  "swamp-club#392: rm prunes empty bundle namespace dirs",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/bundle-ns-${ts}`;
        const trackedFile =
          `.swamp/pulled-extensions/${extName}/models/model.ts`;
        const extRoot = join(
          swampPath(repoDir, "pulled-extensions"),
          extName,
        );
        await ensureDir(join(extRoot, "models"));
        await Deno.writeTextFile(
          join(extRoot, "models", "model.ts"),
          "// stub",
        );
        await stageScaffoldDirs(extRoot);
        await stageBundleNamespaceDirs(repoDir, extName);
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          trackedFile,
        ]);

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extName);

        for (const [sourceKind, bundleKind] of BUNDLE_MAPPINGS) {
          const hash = bundleNamespace(
            join(extRoot, sourceKind),
            repoDir,
          );
          const bundleDir = join(swampPath(repoDir, bundleKind), hash);
          await assertRejects(
            () => Deno.stat(bundleDir),
            Deno.errors.NotFound,
            undefined,
            `Post-rm: ${bundleKind}/${hash} must be removed`,
          );
        }
      },
    );
  },
);

Deno.test(
  "swamp-club#392: rm preserves sibling extension bundle namespace dirs",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extA = `@test/bundle-sib-a-${ts}`;
        const extB = `@test/bundle-sib-b-${ts}`;
        const extRootA = join(
          swampPath(repoDir, "pulled-extensions"),
          extA,
        );
        const extRootB = join(
          swampPath(repoDir, "pulled-extensions"),
          extB,
        );
        for (const [ext, root] of [[extA, extRootA], [extB, extRootB]]) {
          await ensureDir(join(root, "models"));
          await Deno.writeTextFile(
            join(root, "models", "model.ts"),
            "// stub",
          );
          await stageScaffoldDirs(root);
          await stageBundleNamespaceDirs(repoDir, ext);
          await lockfileRepository.writeEntry(ext, "1.0.0", [
            `.swamp/pulled-extensions/${ext}/models/model.ts`,
          ]);
        }

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extA);

        for (const [sourceKind, bundleKind] of BUNDLE_MAPPINGS) {
          const hashA = bundleNamespace(
            join(extRootA, sourceKind),
            repoDir,
          );
          await assertRejects(
            () => Deno.stat(join(swampPath(repoDir, bundleKind), hashA)),
            Deno.errors.NotFound,
            undefined,
            `Post-rm: extA ${bundleKind}/${hashA} must be removed`,
          );
        }

        for (const [sourceKind, bundleKind] of BUNDLE_MAPPINGS) {
          const hashB = bundleNamespace(
            join(extRootB, sourceKind),
            repoDir,
          );
          const stat = await Deno.stat(
            join(swampPath(repoDir, bundleKind), hashB),
          );
          assertEquals(
            stat.isDirectory,
            true,
            `Post-rm: extB ${bundleKind}/${hashB} must be preserved`,
          );
        }
      },
    );
  },
);

Deno.test(
  "swamp-club#392: rm prunes bundle namespace dir after tracked bundle file deleted",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const ts = Date.now();
        const extName = `@test/bundle-pop-${ts}`;
        const extRoot = join(
          swampPath(repoDir, "pulled-extensions"),
          extName,
        );
        await ensureDir(join(extRoot, "models"));
        await Deno.writeTextFile(
          join(extRoot, "models", "model.ts"),
          "// stub",
        );
        await stageScaffoldDirs(extRoot);
        await stageBundleNamespaceDirs(repoDir, extName);

        const bundlesHash = bundleNamespace(
          join(extRoot, "models"),
          repoDir,
        );
        const bundleFile = join(
          swampPath(repoDir, "bundles"),
          bundlesHash,
          "compiled.js",
        );
        await Deno.writeTextFile(bundleFile, "// compiled");
        const bundleFileRel = `.swamp/bundles/${bundlesHash}/compiled.js`;

        await lockfileRepository.writeEntry(extName, "1.0.0", [
          `.swamp/pulled-extensions/${extName}/models/model.ts`,
          bundleFileRel,
        ]);

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await removeSvc.execute(extName);

        await assertRejects(
          () =>
            Deno.stat(
              join(swampPath(repoDir, "bundles"), bundlesHash),
            ),
          Deno.errors.NotFound,
          undefined,
          "Post-rm: bundles/<hash>/ must be pruned after tracked file deleted",
        );

        for (
          const [sourceKind, bundleKind] of BUNDLE_MAPPINGS.filter(
            ([_, bk]) => bk !== "bundles",
          )
        ) {
          const hash = bundleNamespace(
            join(extRoot, sourceKind),
            repoDir,
          );
          await assertRejects(
            () => Deno.stat(join(swampPath(repoDir, bundleKind), hash)),
            Deno.errors.NotFound,
            undefined,
            `Post-rm: ${bundleKind}/${hash} must be removed`,
          );
        }
      },
    );
  },
);

Deno.test(
  "swamp-club#574: rm succeeds when unrelated extension has stale cross-mount rows",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, catalog, lockfileRepository }) => {
        const ts = Date.now();
        const targetExt = `@test/target-${ts}`;
        const targetType = `@test/target-model-${ts}`;
        const staleExt = `@test/stale-${ts}`;
        const staleType = `@test/stale-datastore-${ts}`;

        const targetPath = await stageModel(
          repoDir,
          targetExt,
          "model.ts",
          MINIMAL_MODEL_CODE(targetType),
        );
        const relTargetPath = relative(repoDir, targetPath);
        const installSvc = new InstallExtensionService({
          denoRuntime: testDenoRuntime,
          repository,
          installExtensionFn: stubInstallExtension(async (ref, ctx) => {
            await ctx.lockfileRepository.writeEntry(
              ref.name,
              "2026.01.01.1",
              [relTargetPath],
            );
            return makeStubInstallResult(ref.name, "2026.01.01.1", [
              relTargetPath,
            ]);
          }),
        });
        await installSvc.execute(
          { name: targetExt, version: "2026.01.01.1" },
          makeInstallContext(repoDir, lockfileRepository),
        );

        // a stale container-session row points at /workspace/..., absent on
        // this host; the host row for the same extension forms an I-Repo-1
        // violation pair with it
        const hostSourcePath = join(
          repoDir,
          ".swamp",
          "pulled-extensions",
          staleExt,
          "datastores",
          "ds.ts",
        );
        await ensureDir(
          join(repoDir, ".swamp", "pulled-extensions", staleExt, "datastores"),
        );
        await Deno.writeTextFile(hostSourcePath, "// host source");
        catalog.upsert({
          source_path: hostSourcePath,
          type_normalized: staleType,
          kind: "datastore",
          bundle_path: join(repoDir, ".swamp", "datastore-bundles", "ds.js"),
          version: "2026.01.01.1",
          description: "",
          extends_type: "",
          source_mtime: "",
          extension_name: staleExt,
          extension_version: "2026.01.01.1",
        });
        catalog.upsert({
          source_path: "/workspace/.swamp/pulled-extensions/" + staleExt +
            "/datastores/ds.ts",
          type_normalized: staleType,
          kind: "datastore",
          bundle_path: "/workspace/.swamp/datastore-bundles/ds.js",
          version: "2026.01.01.1",
          description: "",
          extends_type: "",
          source_mtime: "",
          extension_name: staleExt,
          extension_version: "2025.12.01.1",
        });

        const rmSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        const result = await rmSvc.execute(targetExt);
        assertEquals(result.filesDeleted > 0 || result.filesSkipped > 0, true);

        const remaining = catalog.findAll();
        const stalePaths = remaining.filter((r) =>
          r.source_path.startsWith("/workspace")
        );
        assertEquals(stalePaths.length, 0);
      },
    );
  },
);

async function installStubExtension(
  repoDir: string,
  repository: ExtensionRepository,
  lockfileRepository: LockfileRepository,
  extName: string,
  files: string[],
): Promise<void> {
  const installSvc = new InstallExtensionService({
    denoRuntime: testDenoRuntime,
    repository,
    installExtensionFn: stubInstallExtension(async (ref, ctx) => {
      await ctx.lockfileRepository.writeEntry(ref.name, "1.0.0", files);
      return makeStubInstallResult(ref.name, "1.0.0", files);
    }),
  });
  await installSvc.execute(
    { name: extName, version: "1.0.0" },
    makeInstallContext(repoDir, lockfileRepository),
  );
}

Deno.test(
  "RemoveExtensionService.execute: a tracked path outside the repo fails with nothing removed",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const extName = `@test/outside-${id}`;
        const modelPath = await stageModel(
          repoDir,
          extName,
          "model.ts",
          MINIMAL_MODEL_CODE(`@test/outside-model-${id}`),
        );
        const modelRel = `.swamp/pulled-extensions/${extName}/models/model.ts`;
        await installStubExtension(
          repoDir,
          repository,
          lockfileRepository,
          extName,
          [modelRel, "../outside.txt", "/etc/outside.txt"],
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        });
        await assertRejects(
          () => removeSvc.execute(extName),
          UserError,
          "lists 2 path(s) outside the repository",
        );

        assertEquals(repository.loadByName(extName).length, 1);
        const onDisk = await LockfileRepository.create(
          lockfileRepository.lockfilePath,
        );
        assertEquals(onDisk.getEntry(extName)?.version, "1.0.0");
        assertEquals((await Deno.stat(modelPath)).isFile, true);

        await assertRejects(
          () => removeSvc.execute(extName),
          UserError,
          "Nothing was removed",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: a file it cannot delete is reported and the rm completes",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const extName = `@test/locked-${id}`;
        const lockedPath = await stageModel(
          repoDir,
          extName,
          "a.ts",
          MINIMAL_MODEL_CODE(`@test/locked-a-${id}`),
        );
        const freePath = await stageModel(
          repoDir,
          extName,
          "b.ts",
          MINIMAL_MODEL_CODE(`@test/locked-b-${id}`),
        );
        const lockedRel = `.swamp/pulled-extensions/${extName}/models/a.ts`;
        const freeRel = `.swamp/pulled-extensions/${extName}/models/b.ts`;
        await installStubExtension(
          repoDir,
          repository,
          lockfileRepository,
          extName,
          [lockedRel, freeRel],
        );

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
          removePath: (path, options) =>
            path === lockedPath
              ? Promise.reject(new Deno.errors.PermissionDenied("locked"))
              : Deno.remove(path, options),
        });
        const result = await removeSvc.execute(extName);

        assertEquals(result.failedFiles, [
          { path: lockedRel, reason: "PermissionDenied" },
        ]);
        assertEquals(result.filesDeleted, 1);
        assertEquals((await Deno.stat(lockedPath)).isFile, true);
        await assertRejects(() => Deno.stat(freePath), Deno.errors.NotFound);
        assertEquals(repository.loadByName(extName).length, 0);
        assertEquals(lockfileRepository.getEntry(extName), null);
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: failedFiles lists tracked files and bundle namespace dirs in the lockfile's form",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/locked-ns-${crypto.randomUUID()}`;
        const extRoot = join(swampPath(repoDir, "pulled-extensions"), extName);
        const trackedFile =
          `.swamp/pulled-extensions/${extName}/models/model.ts`;
        await ensureDir(join(extRoot, "models"));
        await Deno.writeTextFile(
          join(extRoot, "models", "model.ts"),
          "// stub",
        );
        await stageBundleNamespaceDirs(repoDir, extName);
        await lockfileRepository.writeEntry(extName, "1.0.0", [trackedFile]);
        const lockedNamespace = join(
          swampPath(repoDir, "bundles"),
          bundleNamespace(join(extRoot, "models"), repoDir),
        );
        const locked = new Set([join(repoDir, trackedFile), lockedNamespace]);

        const removeSvc = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
          removePath: (path, options) =>
            locked.has(path)
              ? Promise.reject(new Deno.errors.PermissionDenied("locked"))
              : Deno.remove(path, options),
        });
        const result = await removeSvc.execute(extName);

        assertEquals(result.failedFiles, [
          { path: trackedFile, reason: "PermissionDenied" },
          {
            path: canonicalLockfilePath(relative(repoDir, lockedNamespace)),
            reason: "PermissionDenied",
          },
        ]);
        for (const failed of result.failedFiles) {
          assertEquals(failed.path.includes("\\"), false, failed.path);
        }
      },
    );
  },
);

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test(
  "RemoveExtensionService.execute: rm of a merged skill deletes only its files",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/merged-${crypto.randomUUID()}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "notes.md"), "mine");
        await Deno.writeTextFile(join(skillDir, "SKILL.md"), "ext");
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          relative(repoDir, join(skillDir, "SKILL.md")),
        ]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        assertEquals(result.filesDeleted, 1);
        assertEquals(result.retainedFiles, []);
        assertEquals(await exists(join(skillDir, "SKILL.md")), false);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "notes.md")),
          "mine",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: a skill dir another extension claims is retained and reported",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const owner = `@test/owner-${id}`;
        const other = `@test/other-${id}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "SKILL.md"), "owner");
        await Deno.writeTextFile(join(skillDir, "other.md"), "other");
        const root = relative(repoDir, skillDir);
        await lockfileRepository.writeEntry(owner, "1.0.0", [root]);
        await lockfileRepository.writeEntry(other, "1.0.0", [
          relative(repoDir, join(skillDir, "other.md")),
        ]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(owner);

        assertEquals(result.retainedFiles, [{
          path: canonicalLockfilePath(root),
          claimedBy: [other],
        }]);
        assertEquals(result.filesDeleted, 0);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "other.md")),
          "other",
        );
        assertEquals(lockfileRepository.getEntry(owner), null);
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: a file merged into a skill dir another extension claims is retained and reported",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const owner = `@test/owner-${id}`;
        const merger = `@test/merger-${id}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "SKILL.md"), "merged");
        const skillMd = relative(repoDir, join(skillDir, "SKILL.md"));
        await lockfileRepository.writeEntry(owner, "1.0.0", [
          relative(repoDir, skillDir),
        ]);
        await lockfileRepository.writeEntry(merger, "1.0.0", [skillMd]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(merger);

        assertEquals(result.retainedFiles, [{
          path: canonicalLockfilePath(skillMd),
          claimedBy: [owner],
        }]);
        assertEquals(result.filesDeleted, 0);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "SKILL.md")),
          "merged",
        );
        assertEquals(lockfileRepository.getEntry(merger), null);
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: a claim differing only in case and separators still retains the dir",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const owner = `@test/owner-${id}`;
        const other = `@test/other-${id}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "other.md"), "other");
        await lockfileRepository.writeEntry(owner, "1.0.0", [
          relative(repoDir, skillDir),
        ]);
        await lockfileRepository.writeEntry(other, "1.0.0", [
          ".claude\\Skills\\FOO\\other.md",
        ]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(owner);

        assertEquals(result.retainedFiles.length, 1);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "other.md")),
          "other",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: an unclaimed skill dir is deleted recursively",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/solo-${crypto.randomUUID()}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(join(skillDir, "scripts"));
        await Deno.writeTextFile(join(skillDir, "scripts", "run.sh"), "x");
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          relative(repoDir, skillDir),
        ]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        assertEquals(result.filesDeleted, 1);
        assertEquals(await exists(skillDir), false);
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: a symlinked tracked dir is unlinked, its target left intact",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/link-${crypto.randomUUID()}`;
        const target = join(repoDir, "user-data");
        await ensureDir(target);
        await Deno.writeTextFile(join(target, "keep.md"), "keep");
        await ensureDir(join(repoDir, ".claude", "skills"));
        const link = join(repoDir, ".claude", "skills", "foo");
        await Deno.symlink(target, link, { type: "dir" });
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          relative(repoDir, link),
        ]);

        await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        assertEquals(await exists(link), false);
        assertEquals(await Deno.readTextFile(join(target, "keep.md")), "keep");
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: reads claims from the lockfile on disk, not a stale snapshot",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const owner = `@test/owner-${id}`;
        const other = `@test/other-${id}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "SKILL.md"), "owner");
        await Deno.writeTextFile(join(skillDir, "other.md"), "other");
        const root = relative(repoDir, skillDir);
        await lockfileRepository.writeEntry(owner, "1.0.0", [root]);
        // Another process installs `other` after rm's deps were built,
        // so the rm's snapshot does not know about its claim.
        await (await LockfileRepository.create(lockfileRepository.lockfilePath))
          .writeEntry(other, "1.0.0", [
            relative(repoDir, join(skillDir, "other.md")),
          ]);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(owner);

        assertEquals(result.retainedFiles, [{
          path: canonicalLockfilePath(root),
          claimedBy: [other],
        }]);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "other.md")),
          "other",
        );
        assertEquals(lockfileRepository.getEntry(other)?.version, "1.0.0");
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: waits for a held lock and sees what the holder wrote",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const id = crypto.randomUUID();
        const owner = `@test/owner-${id}`;
        const other = `@test/other-${id}`;
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        await Deno.writeTextFile(join(skillDir, "SKILL.md"), "owner");
        const root = relative(repoDir, skillDir);
        await lockfileRepository.writeEntry(owner, "1.0.0", [root]);

        // Another install holds the lock and is about to record a claim
        // on the same skill dir.
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const holder = pulledExtensionsLock.withLock(repoDir, async () => {
          entered.resolve();
          await release.promise;
        });
        await entered.promise;

        const removal = new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(owner);
        await (await LockfileRepository.create(lockfileRepository.lockfilePath))
          .writeEntry(other, "1.0.0", [root]);
        release.resolve();
        await holder;

        const result = await removal;
        assertEquals(result.retainedFiles, [{
          path: canonicalLockfilePath(root),
          claimedBy: [other],
        }]);
        assertEquals(
          await Deno.readTextFile(join(skillDir, "SKILL.md")),
          "owner",
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: rolls back an interrupted install before removing",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/rm-recover-${crypto.randomUUID().slice(0, 8)}`;
        const v1Model = await stageModel(repoDir, extName, "a.ts", "// v1");
        const relModel = relative(repoDir, v1Model);
        await lockfileRepository.writeEntry(extName, "1.0.0", [relModel], {
          checksum: "sum-v1",
        });

        const roots = extensionInstallRoots(repoDir, extName);
        let renames = 0;
        const tx = await ExtensionInstallTransaction.begin({
          repoDir,
          pulledRoot: resolvePulledExtensionsRoot(repoDir),
          extensionName: extName,
          lockfilePath: lockfileRepository.lockfilePath,
          newChecksum: "sum-v2",
          newManifestDigest: "digest-v2",
          roots: [{
            role: "extension",
            live: roots.extensionRoot,
            hasNew: true,
          }],
          nestedRoots: [],
          ops: crashAware({
            rename: async (from, to) => {
              if (++renames === 2) throw new SimulatedInstallCrash("rename 2");
              await Deno.rename(from, to);
            },
          }),
        });
        await Deno.writeTextFile(tx.stagedManifestPath, "v2");
        await assertRejects(() => tx.swap(), SimulatedInstallCrash);
        await tx.settle(
          new SimulatedInstallCrash("died"),
          () => Promise.resolve(null),
        );
        await assertRejects(() => Deno.stat(v1Model), Deno.errors.NotFound);

        const result = await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        assertEquals(result.filesDeleted, 1);
        await assertRejects(() => Deno.stat(v1Model), Deno.errors.NotFound);
        assertEquals(lockfileRepository.getEntry(extName), null);
        const staging = join(
          resolvePulledExtensionsRoot(repoDir),
          STAGING_DIR_NAME,
        );
        await assertRejects(() => Deno.lstat(staging), Deno.errors.NotFound);
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: refuses while recovery has to leave that extension's journal",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/rm-blocked-${crypto.randomUUID().slice(0, 8)}`;
        const model = await stageModel(repoDir, extName, "a.ts", "// v1");
        await lockfileRepository.writeEntry(
          extName,
          "1.0.0",
          [relative(repoDir, model)],
          { checksum: "sum-v1" },
        );
        const roots = extensionInstallRoots(repoDir, extName);
        const tx = await ExtensionInstallTransaction.begin({
          repoDir,
          pulledRoot: resolvePulledExtensionsRoot(repoDir),
          extensionName: extName,
          lockfilePath: lockfileRepository.lockfilePath,
          newChecksum: "sum-v2",
          newManifestDigest: "digest-v2",
          roots: [{
            role: "extension",
            live: roots.extensionRoot,
            hasNew: true,
          }],
          nestedRoots: [],
          ops: crashAware(),
        });
        await tx.settle(
          new SimulatedInstallCrash("died"),
          () => Promise.resolve(null),
        );
        // A symlinked staging dir: recovery must leave the journal.
        const stagingDir = join(
          resolvePulledExtensionsRoot(repoDir),
          STAGING_DIR_NAME,
          tx.journal.stagingId,
        );
        const outside = join(repoDir, "outside");
        await ensureDir(outside);
        await Deno.remove(join(stagingDir, "new"), { recursive: true });
        await Deno.symlink(outside, join(stagingDir, "new"), { type: "dir" });

        const error = await assertRejects(
          () =>
            new RemoveExtensionService({
              repository,
              lockfileRepository,
              repoDir,
            }).execute(extName),
          UserError,
        );
        assertEquals(error.message.includes(STAGING_DIR_NAME), true);
        assertEquals(lockfileRepository.getEntry(extName) !== null, true);
        assertEquals(await Deno.readTextFile(model), "// v1");
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: deletes the extension's bundle namespaces, which the lockfile does not list (swamp-club#3569)",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/untracked-bundle-${crypto.randomUUID()}`;
        const extRoot = join(swampPath(repoDir, "pulled-extensions"), extName);
        await ensureDir(join(extRoot, "models"));
        await Deno.writeTextFile(join(extRoot, "models", "model.ts"), "// x");
        const namespaceDir = join(
          swampPath(repoDir, "vault-bundles"),
          bundleNamespace(join(extRoot, "vaults"), repoDir),
        );
        await ensureDir(join(namespaceDir, "nested"));
        await Deno.writeTextFile(join(namespaceDir, "nested", "v.js"), "// v");
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          `.swamp/pulled-extensions/${extName}/models/model.ts`,
        ]);

        await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        await assertRejects(
          () => Deno.stat(namespaceDir),
          Deno.errors.NotFound,
        );
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: refuses a backslash path that leads outside the repo (swamp-club#3569)",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/backslash-outside-${crypto.randomUUID()}`;
        const outside = join(repoDir, "..", `outside-${crypto.randomUUID()}`);
        await Deno.writeTextFile(outside, "keep");
        try {
          await Deno.writeTextFile(
            lockfileRepository.lockfilePath,
            JSON.stringify({
              [extName]: {
                version: "1.0.0",
                pulledAt: "2026-01-01T00:00:00.000Z",
                files: [`..\\${relative(join(repoDir, ".."), outside)}`],
              },
            }),
          );
          await lockfileRepository.refresh();

          await assertRejects(
            () =>
              new RemoveExtensionService({
                repository,
                lockfileRepository,
                repoDir,
              }).execute(extName),
            UserError,
            "lists 1 path(s) outside the repository",
          );
          assertEquals(await Deno.readTextFile(outside), "keep");
        } finally {
          await Deno.remove(outside);
        }
      },
    );
  },
);

async function withOutsideDir(fn: (outside: string) => Promise<void>) {
  const outside = await Deno.makeTempDir({ prefix: "swamp_resvc_outside_" });
  try {
    await fn(outside);
  } finally {
    await Deno.remove(outside, { recursive: true }).catch(() => {});
  }
}

Deno.test(
  "RemoveExtensionService.execute: refuses tracked files under a skill dir that links outside the repo, changing nothing",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        await withOutsideDir(async (outside) => {
          const extName = `@test/escape-${crypto.randomUUID()}`;
          await ensureDir(join(outside, "scripts"));
          await Deno.writeTextFile(join(outside, "SKILL.md"), "mine");
          await Deno.writeTextFile(join(outside, "scripts", "x.sh"), "mine");
          await ensureDir(join(repoDir, ".claude", "skills"));
          const link = join(repoDir, ".claude", "skills", "ext");
          await Deno.symlink(outside, link, { type: "dir" });
          await lockfileRepository.writeEntry(extName, "1.0.0", [
            relative(repoDir, join(link, "SKILL.md")),
            relative(repoDir, join(link, "scripts", "x.sh")),
          ]);

          const error = await assertRejects(
            () =>
              new RemoveExtensionService({
                repository,
                lockfileRepository,
                repoDir,
              }).execute(extName),
            UserError,
          );

          assertStringIncludes(error.message, ".claude/skills/ext resolves");
          assertStringIncludes(error.message, "Nothing was removed");
          assertEquals(
            await Deno.readTextFile(join(outside, "SKILL.md")),
            "mine",
          );
          assertEquals(
            await Deno.readTextFile(join(outside, "scripts", "x.sh")),
            "mine",
          );
          assertEquals((await Deno.lstat(link)).isSymlink, true);
          assertEquals(lockfileRepository.getEntry(extName)?.version, "1.0.0");
        });
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: refuses tracked files under a skills root that links outside the repo",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        await withOutsideDir(async (outside) => {
          const extName = `@test/escape-${crypto.randomUUID()}`;
          await ensureDir(join(outside, "ext"));
          await Deno.writeTextFile(join(outside, "ext", "SKILL.md"), "mine");
          await ensureDir(join(repoDir, ".claude"));
          const link = join(repoDir, ".claude", "skills");
          await Deno.symlink(outside, link, { type: "dir" });
          await lockfileRepository.writeEntry(extName, "1.0.0", [
            relative(repoDir, join(link, "ext")),
          ]);

          await assertRejects(
            () =>
              new RemoveExtensionService({
                repository,
                lockfileRepository,
                repoDir,
              }).execute(extName),
            UserError,
            ".claude/skills resolves",
          );
          assertEquals(
            await Deno.readTextFile(join(outside, "ext", "SKILL.md")),
            "mine",
          );
          assertEquals(lockfileRepository.getEntry(extName)?.version, "1.0.0");
        });
      },
    );
  },
);

Deno.test(
  "RemoveExtensionService.execute: prune leaves an in-repo symlinked skill dir whose target it emptied",
  async () => {
    await withFixtureRepo(
      async ({ repoDir, repository, lockfileRepository }) => {
        const extName = `@test/inrepo-${crypto.randomUUID()}`;
        const target = join(repoDir, "shared", "foo");
        await ensureDir(target);
        await Deno.writeTextFile(join(target, "SKILL.md"), "ext");
        await ensureDir(join(repoDir, ".claude", "skills"));
        const link = join(repoDir, ".claude", "skills", "foo");
        await Deno.symlink(target, link, { type: "dir" });
        await lockfileRepository.writeEntry(extName, "1.0.0", [
          relative(repoDir, join(link, "SKILL.md")),
        ]);

        await new RemoveExtensionService({
          repository,
          lockfileRepository,
          repoDir,
        }).execute(extName);

        assertEquals(await exists(join(target, "SKILL.md")), false);
        assertEquals((await Deno.lstat(link)).isSymlink, true);
      },
    );
  },
);

Deno.test("RemoveExtensionService.execute: deletes the extension's files where this checkout keeps them when the entry records the other pulled root", async () => {
  await withFixtureRepo(
    async ({ repoDir, repository, lockfileRepository }) => {
      const extName = `@test/relocated-${crypto.randomUUID().slice(0, 8)}`;
      await stageModel(
        repoDir,
        extName,
        "model.ts",
        MINIMAL_MODEL_CODE(`${extName}/m`),
      );
      const live = join(repoDir, ".swamp", "pulled-extensions", extName);
      await Deno.stat(join(live, "models", "model.ts"));
      await lockfileRepository.writeEntry(extName, "1.0.0", [
        `.swamp/config/pulled-extensions/${extName}/models/model.ts`,
      ]);

      const result = await new RemoveExtensionService({
        repository,
        lockfileRepository,
        repoDir,
      }).execute(extName);

      assertEquals([result.filesDeleted, result.filesSkipped], [1, 0]);
      await assertRejects(() => Deno.stat(live), Deno.errors.NotFound);
    },
  );
});

Deno.test("RemoveExtensionService.execute: refuses a recorded path that leaves the repo, though it would land inside under the other pulled root", async () => {
  await withFixtureRepo(
    async ({ repoDir, repository, lockfileRepository }) => {
      const extName = `@test/escape-${crypto.randomUUID().slice(0, 8)}`;
      const kept = join(repoDir, "kept");
      await Deno.mkdir(kept);
      await lockfileRepository.writeEntry(extName, "1.0.0", [
        ".swamp/pulled-extensions/@x/../../../../kept",
      ]);

      await assertRejects(
        () =>
          new RemoveExtensionService({
            repository,
            lockfileRepository,
            repoDir,
            pulledExtensionsRoot: join(
              repoDir,
              ".swamp",
              "config",
              "pulled-extensions",
            ),
          }).execute(extName),
        UserError,
        "Nothing was removed",
      );
      await Deno.stat(kept);
    },
  );
});
