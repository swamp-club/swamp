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
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, join, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { getLogger } from "@logtape/logtape";
import {
  inferExtensionsRoot,
  isPulledExtensionManifest,
  planWorkflowArchiveNames,
  resolveExtensionFiles,
} from "./resolve_extension_files.ts";
import { UserError } from "../domain/errors.ts";
import {
  StaleLockfileError,
  staleLockfileError,
} from "../domain/models/bundle.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../infrastructure/persistence/path_test_helpers.ts";
import type {
  ModuleGraphReader,
  SourceModuleGraph,
} from "../domain/extensions/extension_source_graph.ts";
import { regexModuleGraphReader as graphReader } from "./resolve_extension_files_test_helpers.ts";

const logger = getLogger(["test"]);

async function withTempRepo(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-resolve-ext-test-" });
  try {
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      stringifyYaml({ swampVersion: "0.1.0" }),
    );
    await Deno.mkdir(join(dir, "extensions", "models"), { recursive: true });
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// Stub RepositoryContext — only workflowRepo/definitionRepo are used,
// and only when the manifest has workflows.
const stubRepoContext = {} as unknown as RepositoryContext;

Deno.test("resolveExtensionFiles resolves valid manifest with model files", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "my_model.ts"),
      'export const name = "my_model";',
    );

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["my_model.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.manifest.name, "@test/myext");
    assertEquals(result.manifest.version, "2026.03.03.1");
    assertEquals(result.absoluteManifestPath, manifestPath);
    assertEquals(result.modelsDir, modelsDir);
    assertEquals(result.modelEntryPoints, [join(modelsDir, "my_model.ts")]);
    assertEquals(result.allModelFiles.length >= 1, true);
    assertEquals(result.workflowFiles, []);
    assertEquals(result.vaultEntryPoints, []);
    assertEquals(result.allVaultFiles, []);
    assertEquals(result.additionalFilePaths, []);
  });
});

Deno.test("resolveExtensionFiles throws UserError for missing manifest", async () => {
  await withTempRepo(async (dir) => {
    const manifestPath = join(dir, "nonexistent.yaml");

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Manifest file not found",
    );
  });
});

Deno.test("resolveExtensionFiles throws UserError for missing model file", async () => {
  await withTempRepo(async (dir) => {
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["does_not_exist.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Model file not found",
    );
  });
});

Deno.test("resolveExtensionFiles throws UserError for missing additional file", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "my_model.ts"),
      'export const name = "my_model";',
    );

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["my_model.ts"],
        additionalFiles: ["missing_readme.md"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Additional file not found",
    );
  });
});

Deno.test("resolveExtensionFiles resolves additional files when present", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "my_model.ts"),
      'export const name = "my_model";',
    );

    const readmePath = join(dir, "README.md");
    await Deno.writeTextFile(readmePath, "# My Extension");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["my_model.ts"],
        additionalFiles: ["README.md"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.additionalFilePaths, [readmePath]);
  });
});

Deno.test("resolveExtensionFiles resolves vault files from manifest", async () => {
  await withTempRepo(async (dir) => {
    const vaultsDir = join(dir, "extensions", "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });
    await Deno.writeTextFile(
      join(vaultsDir, "my_vault.ts"),
      'export const vault = { type: "@test/my-vault" };',
    );

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        vaults: ["my_vault.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.vaultEntryPoints, [join(vaultsDir, "my_vault.ts")]);
    assertEquals(result.allVaultFiles.length >= 1, true);
    assertEquals(result.vaultsDir, vaultsDir);
  });
});

Deno.test("resolveExtensionFiles throws UserError for missing vault file", async () => {
  await withTempRepo(async (dir) => {
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        vaults: ["nonexistent_vault.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Vault file not found",
    );
  });
});

Deno.test("resolveExtensionFiles returns empty vault arrays when no vaults in manifest", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "my_model.ts"),
      'export const name = "my_model";',
    );

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["my_model.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.vaultEntryPoints, []);
    assertEquals(result.allVaultFiles, []);
  });
});

Deno.test("resolveExtensionFiles rejects path traversal in models", async () => {
  await withTempRepo(async (dir) => {
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["../../other/model.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "must not contain '..'",
    );
  });
});

Deno.test("resolveExtensionFiles rejects absolute path in workflows", async () => {
  await withTempRepo(async (dir) => {
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        workflows: ["/etc/passwd"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "must not contain '..'",
    );
  });
});

Deno.test("resolveExtensionFiles preserves additionalFiles paths (absolute)", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.mkdir(join(dir, "prompts", "nested"), { recursive: true });
    await Deno.writeTextFile(join(dir, "prompts", "review.md"), "p");
    await Deno.writeTextFile(join(dir, "prompts", "nested", "deep.md"), "n");
    await Deno.writeTextFile(join(dir, "README.md"), "r");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: [
          "prompts/review.md",
          "prompts/nested/deep.md",
          "README.md",
        ],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.additionalFilePaths.length, 3);
    assertEquals(
      result.additionalFilePaths[0],
      join(dir, "prompts", "review.md"),
    );
    assertEquals(
      result.additionalFilePaths[1],
      join(dir, "prompts", "nested", "deep.md"),
    );
    assertEquals(result.additionalFilePaths[2], join(dir, "README.md"));
    assertEquals(result.manifest.additionalFiles.length, 3);
  });
});

Deno.test("resolveExtensionFiles rejects duplicate additionalFiles entries", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.mkdir(join(dir, "prompts"), { recursive: true });
    await Deno.writeTextFile(join(dir, "prompts", "review.md"), "p");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: ["prompts/review.md", "./prompts/review.md"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Duplicate additionalFiles",
    );
  });
});

Deno.test("resolveExtensionFiles rejects case-folded duplicate additionalFiles", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.mkdir(join(dir, "prompts"), { recursive: true });
    await Deno.writeTextFile(join(dir, "prompts", "review.md"), "p");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: ["prompts/review.md", "prompts/REVIEW.md"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Duplicate additionalFiles",
    );
  });
});

Deno.test("resolveExtensionFiles rejects NFC/NFD unicode collisions", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.mkdir(join(dir, "prompts"), { recursive: true });
    // "café" in NFC (1-char é) + NFD (e + combining acute)
    const nfc = "café.md".normalize("NFC");
    const nfd = "café.md".normalize("NFD");
    await Deno.writeTextFile(join(dir, "prompts", nfc), "p");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: [`prompts/${nfc}`, `prompts/${nfd}`],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Duplicate additionalFiles",
    );
  });
});

Deno.test("resolveExtensionFiles: a symlinked additionalFiles entry is listed unread for the safety gate (swamp-club#3421)", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.mkdir(join(dir, "prompts"), { recursive: true });
    const target = join(dir, "target.md");
    await Deno.writeTextFile(target, "real");
    const link = join(dir, "prompts", "review.md");
    await Deno.symlink(target, link, { type: "file" });

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: ["prompts/review.md"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.additionalFilePaths, [link]);
    assertEquals(result.symlinkedPaths.get(link), link);
  });
});

async function writeDirEntryManifest(
  dir: string,
  extra: Record<string, unknown>,
): Promise<string> {
  await Deno.writeTextFile(
    join(dir, "extensions", "models", "m.ts"),
    'export const name = "m";',
  );
  const manifestPath = join(dir, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/myext",
      version: "2026.03.03.1",
      models: ["m.ts"],
      ...extra,
    }),
  );
  return manifestPath;
}

for (
  const { field, label, base } of [
    { field: "additionalFiles", label: "Additional file", base: [] },
    { field: "binaries", label: "Binary file", base: [] },
    { field: "include", label: "Include file", base: ["extensions", "models"] },
  ]
) {
  Deno.test(`resolveExtensionFiles: rejects a directory in ${field}`, async () => {
    await withTempRepo(async (dir) => {
      const docsDir = join(dir, ...base, "docs");
      await Deno.mkdir(docsDir, { recursive: true });
      await Deno.writeTextFile(join(docsDir, "notes.md"), "# notes");
      const manifestPath = await writeDirEntryManifest(dir, {
        [field]: ["docs"],
      });

      const error = await assertRejects(
        () =>
          resolveExtensionFiles({
            repoDir: dir,
            manifestPath,
            repoContext: stubRepoContext,
            logger,
            moduleGraphReader: graphReader,
          }),
        UserError,
      );
      assertStringIncludes(error.message, `${label} is a directory: docs`);
      assertStringIncludes(error.message, "list each file under docs/");
    });
  });
}

Deno.test("resolveExtensionFiles: accepts nested files in additionalFiles and include", async () => {
  await withTempRepo(async (dir) => {
    await Deno.mkdir(join(dir, "docs"), { recursive: true });
    await Deno.writeTextFile(join(dir, "docs", "notes.md"), "# notes");
    const helpersDir = join(dir, "extensions", "models", "helpers");
    await Deno.mkdir(helpersDir, { recursive: true });
    await Deno.writeTextFile(join(helpersDir, "a.ts"), "export const a = 1;");
    const manifestPath = await writeDirEntryManifest(dir, {
      additionalFiles: ["docs/notes.md"],
      include: ["helpers/a.ts"],
    });

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(
      result.additionalFilePaths[0],
      join(dir, "docs", "notes.md"),
    );
    assertPathEquals(result.includeFilePaths[0], join(helpersDir, "a.ts"));
  });
});

Deno.test("resolveExtensionFiles accepts zero-byte additionalFiles", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );
    await Deno.writeTextFile(join(dir, "empty.md"), "");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: ["empty.md"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertEquals(result.additionalFilePaths.length, 1);
  });
});

Deno.test("resolveExtensionFiles errors clearly when additionalFile missing", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "m.ts"),
      'export const name = "m";',
    );

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/myext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        additionalFiles: ["missing.md"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "not found",
    );
  });
});

Deno.test("resolveExtensionFiles default paths.base resolves models from typedDir", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "foo.ts"),
      'export const name = "foo";',
    );
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/typeddir",
        version: "2026.04.29.1",
        models: ["foo.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.manifest.paths.base, "typedDir");
    assertEquals(result.modelsDir, modelsDir);
    assertEquals(result.modelEntryPoints, [join(modelsDir, "foo.ts")]);
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest resolves models from manifest dir", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(subdir, { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "foo.ts"),
      'export const name = "foo";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/manifestbase",
        version: "2026.04.29.1",
        paths: { base: "manifest" },
        models: ["foo.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.manifest.paths.base, "manifest");
    assertEquals(result.modelsDir, subdir);
    assertEquals(result.modelEntryPoints, [join(subdir, "foo.ts")]);
  });
});

async function stageManifestBaseExtension(dir: string): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, "foo.ts"), 'export const name = "foo";');
  const manifestPath = join(dir, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/hashroot",
      version: "2026.11.21.1",
      paths: { base: "manifest" },
      models: ["foo.ts"],
    }),
  );
  return manifestPath;
}

Deno.test("resolveExtensionFiles: a paths.base manifest extension inside the repo hashes from its manifest dir, not the repo dir", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "publish_1", "hashroot");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await stageManifestBaseExtension(ext),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(result.extensionsRoot, dir);
    assertPathEquals(result.reviewHashRoot, ext);
  });
});

Deno.test("resolveExtensionFiles: a paths.base manifest extension hashes from its manifest dir under --extensions-dir", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "publish_1", "hashroot");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await stageManifestBaseExtension(ext),
      repoContext: stubRepoContext,
      logger,
      extensionsDir: join(dir, "publish_1"),
      moduleGraphReader: graphReader,
    });
    assertPathEquals(result.extensionsRoot, join(dir, "publish_1"));
    assertPathEquals(result.reviewHashRoot, ext);
  });
});

Deno.test("resolveExtensionFiles: apps resolve from extensions/apps beside a manifest in extensions/models", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "foo.ts"),
      'export const name = "foo";',
    );
    await Deno.mkdir(join(dir, "extensions", "apps", "cost"), {
      recursive: true,
    });
    const manifestPath = join(modelsDir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/apps",
        version: "2026.11.12.1",
        models: ["foo.ts"],
        apps: ["cost"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.appsDir, join(dir, "extensions", "apps"));
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest fails clearly when entry not in manifest dir", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(subdir, { recursive: true });
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "stray.ts"),
      'export const name = "stray";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/strict",
        version: "2026.04.29.1",
        paths: { base: "manifest" },
        models: ["stray.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "stray.ts",
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest applies to vaults", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "vaults", "myvault");
    await Deno.mkdir(subdir, { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "vault.ts"),
      'export const name = "vault";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/vault",
        version: "2026.04.29.1",
        paths: { base: "manifest" },
        vaults: ["vault.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.vaultsDir, subdir);
    assertEquals(result.vaultEntryPoints, [join(subdir, "vault.ts")]);
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest applies to include", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(subdir, { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "model.ts"),
      'export const name = "model";',
    );
    await Deno.writeTextFile(
      join(subdir, "helper.ts"),
      "export const helper = true;",
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/inc",
        version: "2026.04.29.1",
        paths: { base: "manifest" },
        models: ["model.ts"],
        include: ["helper.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.includeFilePaths, [join(subdir, "helper.ts")]);
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest resolves transitive imports", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(subdir, { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "entry.ts"),
      "import { x } from './helper.ts';\nexport const value = x;",
    );
    await Deno.writeTextFile(
      join(subdir, "helper.ts"),
      "export const x = 1;",
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/imp",
        version: "2026.04.29.1",
        paths: { base: "manifest" },
        models: ["entry.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.allModelFiles.length, 2);
    assertEquals(
      result.allModelFiles.includes(join(subdir, "entry.ts")),
      true,
    );
    assertEquals(
      result.allModelFiles.includes(join(subdir, "helper.ts")),
      true,
    );
  });
});

Deno.test("resolveExtensionFiles default paths.base preserves swamp-extensions per-extension-subtree shape", async () => {
  // Reproduces the swamp-extensions layout: manifest at repo root,
  // model code under `./extensions/models/`. Bare basenames in
  // `models:` resolve via the configured modelsDir (typedDir mode).
  await withTempRepo(async (extRoot) => {
    const modelsDir = join(extRoot, "extensions", "models");
    await Deno.writeTextFile(
      join(modelsDir, "backups.ts"),
      'export const name = "backups";',
    );
    const manifestPath = join(extRoot, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@swamp/extension-shape",
        version: "2026.04.29.1",
        models: ["backups.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: extRoot,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.modelsDir, modelsDir);
    assertEquals(result.modelEntryPoints, [join(modelsDir, "backups.ts")]);
  });
});

Deno.test("isPulledExtensionManifest: returns true for absolute path under .swamp/pulled-extensions", () => {
  const repoDir = "/repo";
  const manifestPath =
    "/repo/.swamp/pulled-extensions/@bixu/wheelshop/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), true);
});

Deno.test("isPulledExtensionManifest: returns true for relative path under .swamp/pulled-extensions", () => {
  const repoDir = "/repo";
  const manifestPath = ".swamp/pulled-extensions/@bixu/wheelshop/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), true);
});

Deno.test("isPulledExtensionManifest: returns false for local extension manifest", () => {
  const repoDir = "/repo";
  const manifestPath = "extensions/models/my-model/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), false);
});

Deno.test("isPulledExtensionManifest: returns false for absolute local extension manifest", () => {
  const repoDir = "/repo";
  const manifestPath = "/repo/extensions/models/my-model/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), false);
});

Deno.test("isPulledExtensionManifest: returns false for path containing pulled-extensions outside .swamp", () => {
  const repoDir = "/repo";
  const manifestPath = "/repo/pulled-extensions/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), false);
});

Deno.test("isPulledExtensionManifest: returns true for managed config absolute path", () => {
  const repoDir = "/repo";
  const manifestPath =
    "/repo/.swamp/config/pulled-extensions/@scope/ext/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), true);
});

Deno.test("isPulledExtensionManifest: returns true for managed config relative path", () => {
  const repoDir = "/repo";
  const manifestPath =
    ".swamp/config/pulled-extensions/@scope/ext/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), true);
});

Deno.test("isPulledExtensionManifest: returns false for path containing config but not pulled-extensions", () => {
  const repoDir = "/repo";
  const manifestPath = "/repo/.swamp/config/models/manifest.yaml";
  assertEquals(isPulledExtensionManifest(repoDir, manifestPath), false);
});

Deno.test("resolveExtensionFiles: rejects .ts file with UserError", async () => {
  await withTempRepo(async (dir) => {
    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath: "extensions/models/my_model.ts",
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Expected a manifest path but got a TypeScript/JavaScript file",
    );
  });
});

Deno.test("resolveExtensionFiles: rejects .js file with UserError", async () => {
  await withTempRepo(async (dir) => {
    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath: "extensions/models/my_model.js",
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "Expected a manifest path but got a TypeScript/JavaScript file",
    );
  });
});

async function withTempRepoWithTools(
  tools: string[],
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-resolve-ext-test-" });
  try {
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      stringifyYaml({ swampVersion: "0.1.0", tools }),
    );
    await Deno.mkdir(join(dir, "extensions", "models"), { recursive: true });
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const MINIMAL_SKILL_MD = `---
name: demo-skill
description: A demo skill for testing
---

Demo skill content.
`;

async function createSkillDir(
  baseDir: string,
  skillName: string,
): Promise<void> {
  const skillDir = join(baseDir, skillName);
  await Deno.mkdir(skillDir, { recursive: true });
  await Deno.writeTextFile(
    join(skillDir, "SKILL.md"),
    MINIMAL_SKILL_MD.replace("demo-skill", skillName),
  );
}

Deno.test("resolveExtensionFiles paths.base=manifest resolves skills from manifest-relative dir", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const subdir = join(dir, "sub");
    await Deno.mkdir(subdir, { recursive: true });

    await createSkillDir(join(subdir, ".claude", "skills"), "my-skill");

    await Deno.writeTextFile(
      join(subdir, "model.ts"),
      'export const name = "model";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-manifest-base",
        version: "2026.05.28.1",
        paths: { base: "manifest" },
        models: ["model.ts"],
        skills: ["my-skill"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.skillDirs.length, 1);
    assertEquals(result.skillDirs[0].name, "my-skill");
    assertEquals(
      result.skillDirs[0].absolutePath,
      join(subdir, ".claude", "skills", "my-skill"),
    );
  });
});

Deno.test("resolveExtensionFiles default paths.base resolves skills from repo root", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    await createSkillDir(join(dir, ".claude", "skills"), "root-skill");

    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-typeddir",
        version: "2026.05.28.1",
        models: ["dummy.ts"],
        skills: ["root-skill"],
      }),
    );
    await Deno.writeTextFile(
      join(dir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.skillDirs.length, 1);
    assertEquals(result.skillDirs[0].name, "root-skill");
    assertEquals(
      result.skillDirs[0].absolutePath,
      join(dir, ".claude", "skills", "root-skill"),
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest prefers manifest-relative over repo root", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const subdir = join(dir, "sub");
    await Deno.mkdir(subdir, { recursive: true });

    await createSkillDir(join(dir, ".claude", "skills"), "shared-skill");
    await createSkillDir(join(subdir, ".claude", "skills"), "shared-skill");

    await Deno.writeTextFile(
      join(subdir, "model.ts"),
      'export const name = "model";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-precedence",
        version: "2026.05.28.1",
        paths: { base: "manifest" },
        models: ["model.ts"],
        skills: ["shared-skill"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.skillDirs.length, 1);
    assertEquals(
      result.skillDirs[0].absolutePath,
      join(subdir, ".claude", "skills", "shared-skill"),
    );
  });
});

Deno.test("resolveExtensionFiles multi-tool repo finds skill in secondary tool dir", async () => {
  await withTempRepoWithTools(["claude", "cursor"], async (dir) => {
    await createSkillDir(join(dir, ".cursor", "skills"), "cursor-skill");

    await Deno.writeTextFile(
      join(dir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-multitool",
        version: "2026.05.28.1",
        skills: ["cursor-skill"],
        models: ["dummy.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.skillDirs.length, 1);
    assertEquals(result.skillDirs[0].name, "cursor-skill");
    assertEquals(
      result.skillDirs[0].absolutePath,
      join(dir, ".cursor", "skills", "cursor-skill"),
    );
  });
});

Deno.test("resolveExtensionFiles multi-tool deduplicates shared SKILL_DIRS paths", async () => {
  await withTempRepoWithTools(["opencode", "codex"], async (dir) => {
    await createSkillDir(join(dir, ".agents", "skills"), "agent-skill");

    await Deno.writeTextFile(
      join(dir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-dedup",
        version: "2026.05.28.1",
        skills: ["agent-skill"],
        models: ["dummy.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.skillDirs.length, 1);
    assertEquals(result.skillDirs[0].name, "agent-skill");
    assertEquals(
      result.skillDirs[0].absolutePath,
      join(dir, ".agents", "skills", "agent-skill"),
    );
  });
});

const stubWorkflowRepoContext = {
  workflowRepo: { findByName: () => Promise.resolve(null) },
  definitionRepo: { findByNameGlobal: () => Promise.resolve(null) },
} as unknown as RepositoryContext;

Deno.test("resolveExtensionFiles paths.base=manifest resolves workflows from manifest dir", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "sub");
    await Deno.mkdir(join(subdir, "extensions", "workflows"), {
      recursive: true,
    });
    await Deno.mkdir(join(subdir, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );
    await Deno.writeTextFile(
      join(subdir, "extensions", "workflows", "test-wf.yaml"),
      "name: test-wf\njobs: {}",
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/wf-manifest-base",
        version: "2026.06.03.1",
        paths: { base: "manifest" },
        models: ["extensions/models/dummy.ts"],
        workflows: ["extensions/workflows/test-wf.yaml"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.length, 1);
    assertEquals(
      result.workflowFiles[0].sourcePath,
      join(subdir, "extensions", "workflows", "test-wf.yaml"),
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest prefers manifest-relative for workflows", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "sub");
    await Deno.mkdir(join(subdir, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );
    await Deno.mkdir(join(subdir, "extensions", "workflows"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(subdir, "extensions", "workflows", "shared.yaml"),
      "name: manifest-relative\njobs: {}",
    );
    await Deno.mkdir(join(dir, "extensions", "workflows"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "extensions", "workflows", "shared.yaml"),
      "name: repo-root\njobs: {}",
    );

    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/wf-priority",
        version: "2026.06.03.1",
        paths: { base: "manifest" },
        models: ["extensions/models/dummy.ts"],
        workflows: ["extensions/workflows/shared.yaml"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.length, 1);
    assertEquals(
      result.workflowFiles[0].sourcePath,
      join(subdir, "extensions", "workflows", "shared.yaml"),
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest rejects models entry starting with models/", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(join(subdir, "models"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "models", "project.ts"),
      'export const name = "project";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/nested-model",
        version: "2026.08.27.1",
        paths: { base: "manifest" },
        models: ["models/project.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "starts with 'models/'",
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest rejects vaults entry starting with vaults/", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "vaults", "myvault");
    await Deno.mkdir(join(subdir, "vaults"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "vaults", "secret.ts"),
      'export const name = "secret";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/nested-vault",
        version: "2026.08.27.1",
        paths: { base: "manifest" },
        vaults: ["vaults/secret.ts"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "starts with 'vaults/'",
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest rejects include entry starting with models/", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(join(subdir, "models"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "models", "helper.sh"),
      "#!/bin/sh\necho hello",
    );
    await Deno.writeTextFile(
      join(subdir, "entry.ts"),
      'export const name = "entry";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/nested-include",
        version: "2026.08.27.1",
        paths: { base: "manifest" },
        models: ["entry.ts"],
        include: ["models/helper.sh"],
      }),
    );

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
      "starts with 'models/'",
    );
  });
});

Deno.test("resolveExtensionFiles paths.base=manifest allows unrelated subdirectory in models entry", async () => {
  await withTempRepo(async (dir) => {
    const subdir = join(dir, "extensions", "models", "myext");
    await Deno.mkdir(join(subdir, "aws"), { recursive: true });
    await Deno.writeTextFile(
      join(subdir, "aws", "ec2.ts"),
      'export const name = "ec2";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/aws-subdir",
        version: "2026.08.27.1",
        paths: { base: "manifest" },
        models: ["aws/ec2.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.modelEntryPoints, [join(subdir, "aws", "ec2.ts")]);
  });
});

Deno.test("resolveExtensionFiles paths.base=typedDir allows models/ prefix in entry", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.mkdir(join(modelsDir, "models"), { recursive: true });
    await Deno.writeTextFile(
      join(modelsDir, "models", "project.ts"),
      'export const name = "project";',
    );
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/typeddir-nested",
        version: "2026.08.27.1",
        models: ["models/project.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.modelEntryPoints, [
      join(modelsDir, "models", "project.ts"),
    ]);
  });
});

Deno.test("resolveExtensionFiles extensionsDir overrides repo root for typed-key resolution", async () => {
  await withTempRepo(async (dir) => {
    const extSubdir = join(dir, "my-datastore-ext");
    const datastoresDir = join(extSubdir, "extensions", "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });
    await Deno.writeTextFile(
      join(datastoresDir, "my_store.ts"),
      'export const type = "my_store";',
    );

    const manifestPath = join(extSubdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/monorepo-ds",
        version: "2026.08.31.1",
        datastores: ["my_store.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      extensionsDir: extSubdir,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.datastoresDir, datastoresDir);
    assertEquals(result.datastoreEntryPoints, [
      join(datastoresDir, "my_store.ts"),
    ]);
  });
});

Deno.test("resolveExtensionFiles without extensionsDir infers the extensions root for a monorepo datastore (swamp-club#3018)", async () => {
  await withTempRepo(async (dir) => {
    const extSubdir = join(dir, "my-datastore-ext");
    const datastoresDir = join(extSubdir, "extensions", "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });
    await Deno.writeTextFile(
      join(datastoresDir, "my_store.ts"),
      'export const type = "my_store";',
    );

    const manifestPath = join(extSubdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/monorepo-ds-fail",
        version: "2026.08.31.1",
        datastores: ["my_store.ts"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertEquals(result.extensionsRoot, extSubdir);
    assertEquals(result.reviewHashRoot, extSubdir);
    assertEquals(result.datastoresDir, datastoresDir);
    assertEquals(result.datastoreEntryPoints, [
      join(datastoresDir, "my_store.ts"),
    ]);
  });
});

// push writes each workflow to extension/workflows/<archiveName>; several
// manifest entries under one directory must not collapse to a single
// <directory>.yaml, or the archive keeps only the last file

function recordingWorkflowRepoContext(asked: string[]): RepositoryContext {
  return {
    workflowRepo: {
      findByName: (name: string) => {
        asked.push(name);
        return Promise.resolve(null);
      },
    },
    definitionRepo: { findByNameGlobal: () => Promise.resolve(null) },
  } as unknown as RepositoryContext;
}

async function writeWorkflowFixture(
  dir: string,
  relPath: string,
  name: string,
): Promise<void> {
  await Deno.mkdir(dirname(join(dir, relPath)), { recursive: true });
  await Deno.writeTextFile(
    join(dir, relPath),
    `name: ${name}\njobs: {}\n`,
  );
}

async function writeWorkflowManifest(
  dir: string,
  workflows: string[],
): Promise<string> {
  await Deno.writeTextFile(
    join(dir, "extensions", "models", "noop.ts"),
    'export const model = { type: "@test/noop" };',
  );
  const manifestPath = join(dir, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/wf-names",
      version: "2026.10.05.1",
      paths: { base: "manifest" },
      models: ["extensions/models/noop.ts"],
      workflows,
    }),
  );
  return manifestPath;
}

Deno.test("resolveExtensionFiles: several workflows under one directory keep their file names (swamp-club#2613)", async () => {
  await withTempRepo(async (dir) => {
    for (const n of ["alpha", "beta", "gamma"]) {
      await writeWorkflowFixture(
        dir,
        join("workflows", `workflow-repro-${n}.yaml`),
        `@test/repro-${n}`,
      );
    }
    const manifestPath = await writeWorkflowManifest(dir, [
      "workflows/workflow-repro-alpha.yaml",
      "workflows/workflow-repro-beta.yaml",
      "workflows/workflow-repro-gamma.yaml",
    ]);
    const asked: string[] = [];

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: recordingWorkflowRepoContext(asked),
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.map((wf) => wf.archiveName), [
      "workflow-repro-alpha.yaml",
      "workflow-repro-beta.yaml",
      "workflow-repro-gamma.yaml",
    ]);
    assertEquals(
      new Set(result.workflowFiles.map((wf) => wf.archiveName)).size,
      3,
    );
    // Dependency resolution asks for each file, not for a workflow named
    // after the shared directory.
    assertEquals(asked, [
      "workflow-repro-alpha",
      "workflow-repro-beta",
      "workflow-repro-gamma",
    ]);
  });
});

Deno.test("resolveExtensionFiles: bare workflow entries keep their file names", async () => {
  await withTempRepo(async (dir) => {
    for (const n of ["alpha", "beta", "gamma"]) {
      await writeWorkflowFixture(
        dir,
        `workflow-repro-${n}.yaml`,
        `@test/repro-${n}`,
      );
    }
    const manifestPath = await writeWorkflowManifest(dir, [
      "workflow-repro-alpha.yaml",
      "workflow-repro-beta.yaml",
      "workflow-repro-gamma.yaml",
    ]);
    const asked: string[] = [];

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: recordingWorkflowRepoContext(asked),
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.map((wf) => wf.archiveName), [
      "workflow-repro-alpha.yaml",
      "workflow-repro-beta.yaml",
      "workflow-repro-gamma.yaml",
    ]);
    assertEquals(asked, [
      "workflow-repro-alpha",
      "workflow-repro-beta",
      "workflow-repro-gamma",
    ]);
  });
});

Deno.test("resolveExtensionFiles: a directory's only workflow is named after the directory", async () => {
  // The one-workflow-per-folder layout (@swamp/kubernetes): every file is
  // workflow.yaml, so the directory name is the only distinct part. These
  // names must not change, or republished archives would be renamed.
  await withTempRepo(async (dir) => {
    await writeWorkflowFixture(
      dir,
      join("namespace-debug", "workflow.yaml"),
      "@test/namespace-debug",
    );
    await writeWorkflowFixture(
      dir,
      join("cluster_health", "workflow.yaml"),
      "@test/cluster-health",
    );
    const manifestPath = await writeWorkflowManifest(dir, [
      "namespace-debug/workflow.yaml",
      "cluster_health/workflow.yaml",
    ]);
    const asked: string[] = [];

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: recordingWorkflowRepoContext(asked),
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.map((wf) => wf.archiveName), [
      "namespace-debug.yaml",
      "cluster_health.yaml",
    ]);
    assertEquals(asked, ["namespace-debug", "cluster-health"]);
  });
});

Deno.test("resolveExtensionFiles: mixed layouts name each workflow by its own rule", async () => {
  await withTempRepo(async (dir) => {
    await writeWorkflowFixture(dir, join("sub", "a.yaml"), "@test/a");
    await writeWorkflowFixture(dir, join("sub", "b.yaml"), "@test/b");
    await writeWorkflowFixture(
      dir,
      join("other", "workflow.yaml"),
      "@test/other",
    );
    await writeWorkflowFixture(dir, "root.yaml", "@test/root");
    const manifestPath = await writeWorkflowManifest(dir, [
      "sub/a.yaml",
      "sub/b.yaml",
      "other/workflow.yaml",
      "root.yaml",
    ]);

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles.map((wf) => wf.archiveName), [
      "a.yaml",
      "b.yaml",
      "other.yaml",
      "root.yaml",
    ]);
  });
});

Deno.test("resolveExtensionFiles: rejects two workflows that would share an archive name", async () => {
  await withTempRepo(async (dir) => {
    await writeWorkflowFixture(dir, "deploy.yaml", "@test/deploy-root");
    await writeWorkflowFixture(
      dir,
      join("deploy", "workflow.yaml"),
      "@test/deploy-dir",
    );
    const manifestPath = await writeWorkflowManifest(dir, [
      "deploy.yaml",
      "deploy/workflow.yaml",
    ]);

    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubWorkflowRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(err.message, "deploy.yaml");
    assertStringIncludes(err.message, "deploy/workflow.yaml");
    assertStringIncludes(err.message, "overwrite");
  });
});

Deno.test("resolveExtensionFiles: rejects a dependency-resolved workflow that would share an archive name", async () => {
  await withTempRepo(async (dir) => {
    await writeWorkflowFixture(dir, "deploy.yaml", "@test/deploy");
    // A second deploy.yaml that a workflow step references; it is not in
    // the manifest, so the dependency resolver pulls it in.
    await writeWorkflowFixture(
      dir,
      join("elsewhere", "deploy.yaml"),
      "@test/deploy-dep",
    );
    const depPath = join(dir, "elsewhere", "deploy.yaml");
    const manifestPath = await writeWorkflowManifest(dir, ["deploy.yaml"]);
    const repoContext = {
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(
            name === "deploy" ? { id: "dep-wf", jobs: [] } : null,
          ),
        getPath: () => depPath,
      },
      definitionRepo: { findByNameGlobal: () => Promise.resolve(null) },
    } as unknown as RepositoryContext;

    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(err.message, "referenced by a workflow step");
    assertStringIncludes(err.message, "deploy.yaml");
  });
});

Deno.test("resolveExtensionFiles: a model a workflow step references has its imports resolved, and a missing one is reported", async () => {
  await withTempRepo(async (dir) => {
    await writeWorkflowFixture(dir, "deploy.yaml", "@test/deploy");
    const manifestPath = await writeWorkflowManifest(dir, ["deploy.yaml"]);
    // The fixture manifest's models resolve from the repo dir, where the
    // dependency resolver looks for `<type>/model.ts`.
    const helper = join(dir, "@test", "helper", "model.ts");
    await Deno.mkdir(dirname(helper), { recursive: true });
    await Deno.writeTextFile(helper, 'import "./gone.ts";\n');
    const gone = join(dirname(helper), "gone.ts");
    const repoContext = {
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(
            name === "deploy"
              ? {
                id: "deploy-wf",
                jobs: [{
                  steps: [{
                    task: {
                      isModelMethod: () => true,
                      isWorkflow: () => false,
                      data: { type: "model_method", modelIdOrName: "helper" },
                    },
                  }],
                }],
              }
              : null,
          ),
        getPath: () => join(dir, "deploy.yaml"),
      },
      definitionRepo: {
        findByNameGlobal: (name: string) =>
          Promise.resolve(
            name === "helper"
              ? { type: { toNormalized: () => "@test/helper" } }
              : null,
          ),
      },
    } as unknown as RepositoryContext;
    const read: string[] = [];
    const reader: ModuleGraphReader = {
      read(entryPoint) {
        read.push(entryPoint);
        return Promise.resolve({
          modules: [{ path: entryPoint, kind: "code" as const }],
          edges: [],
          missing: entryPoint === helper
            ? [{ path: gone, importer: helper, reason: "Module not found" }]
            : [],
        });
      },
    };

    const resolved = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext,
      logger,
      moduleGraphReader: reader,
    });
    assertEquals(read.includes(helper), true);
    assertEquals(resolved.missingModules, [{
      path: gone,
      importer: helper,
      reason: "Module not found",
    }]);
  });
});

Deno.test("planWorkflowArchiveNames: clashes are detected case-insensitively", () => {
  const err = assertThrows(
    () =>
      planWorkflowArchiveNames([
        { ref: "sub/Deploy.yaml", realPath: "/repo/sub/Deploy.yaml" },
        { ref: "sub/deploy.yaml", realPath: "/repo/sub/deploy.yaml" },
      ]),
    UserError,
  );
  assertStringIncludes(err.message, "sub/Deploy.yaml");
  assertStringIncludes(err.message, "sub/deploy.yaml");
});

Deno.test("planWorkflowArchiveNames: directory grouping ignores ./ prefixes", () => {
  const planned = planWorkflowArchiveNames([
    { ref: "./workflows/a.yaml", realPath: "/repo/workflows/a.yaml" },
    { ref: "workflows/b.yaml", realPath: "/repo/workflows/b.yaml" },
  ]);
  assertEquals(planned.map((p) => p.archiveName), ["a.yaml", "b.yaml"]);
  assertEquals(planned.map((p) => p.lookupName), ["a", "b"]);
});

Deno.test("planWorkflowArchiveNames: the source path keeps the entry's spelling; duplicates and archive names follow the real path", () => {
  const planned = planWorkflowArchiveNames([
    {
      ref: "deploy.yaml",
      realPath: "/private/repo/workflows/deploy.yaml",
      path: "/repo/workflows/deploy.yaml",
    },
  ]);
  assertEquals(planned.map((p) => [p.sourcePath, p.archiveName]), [
    ["/repo/workflows/deploy.yaml", "deploy.yaml"],
  ]);

  const err = assertThrows(
    () =>
      planWorkflowArchiveNames([
        {
          ref: "deploy.yaml",
          realPath: "/private/repo/deploy.yaml",
          path: "/repo/deploy.yaml",
        },
        {
          ref: "./deploy.yaml",
          realPath: "/private/repo/deploy.yaml",
          path: "/private/repo/deploy.yaml",
        },
      ]),
    UserError,
  );
  assertStringIncludes(err.message, "listed twice");
});

Deno.test("planWorkflowArchiveNames: a .yml entry is looked up without its extension", () => {
  const [planned] = planWorkflowArchiveNames([
    { ref: "deploy_stack.yml", realPath: "/repo/deploy_stack.yml" },
  ]);
  assertEquals(planned.archiveName, "deploy_stack.yml");
  assertEquals(planned.lookupName, "deploy-stack");
});

Deno.test("planWorkflowArchiveNames: a file listed twice is a duplicate entry, not a clash", () => {
  const err = assertThrows(
    () =>
      planWorkflowArchiveNames([
        { ref: "deploy.yaml", realPath: "/repo/deploy.yaml" },
        { ref: "./deploy.yaml", realPath: "/repo/deploy.yaml" },
      ]),
    UserError,
  );
  assertStringIncludes(err.message, "listed twice");
  assertStringIncludes(err.message, "./deploy.yaml");
  assertStringIncludes(err.message, "deploy.yaml");
});

async function stageSubDirectoryExtension(
  root: string,
  name: string,
  options: { workflow?: boolean; skill?: boolean; model?: boolean } = {},
): Promise<string> {
  const { workflow = true, skill = true, model = true } = options;
  await Deno.mkdir(join(root, "extensions", "models"), { recursive: true });
  if (model) {
    await Deno.writeTextFile(
      join(root, "extensions", "models", "hello.ts"),
      'export const name = "hello";',
    );
  }
  if (workflow) {
    await Deno.mkdir(join(root, "extensions", "workflows", "hello-wf"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(root, "extensions", "workflows", "hello-wf", "workflow.yaml"),
      "name: hello-wf\njobs: {}",
    );
  }
  if (skill) {
    await createSkillDir(join(root, ".claude", "skills"), "hello-skill");
  }
  const manifestPath = join(root, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name,
      version: "2026.10.06.1",
      models: ["hello.ts"],
      ...(workflow ? { workflows: ["hello-wf/workflow.yaml"] } : {}),
      ...(skill ? { skills: ["hello-skill"] } : {}),
    }),
  );
  return manifestPath;
}

function assertPackagedWholeExtension(
  result: Awaited<ReturnType<typeof resolveExtensionFiles>>,
  root: string,
): void {
  assertPathEquals(result.extensionsRoot, root);
  assertEquals(result.modelEntryPoints, [
    join(root, "extensions", "models", "hello.ts"),
  ]);
  assertEquals(result.workflowFiles.length, 1);
  assertStringIncludes(
    result.workflowFiles[0].sourcePath,
    join("hello-wf", "workflow.yaml"),
  );
  assertEquals(result.skillDirs.length, 1);
  assertPathEquals(
    result.skillDirs[0].absolutePath,
    join(root, ".claude", "skills", "hello-skill"),
  );
}

Deno.test("resolveExtensionFiles: --extensions-dir covers workflows and skills as it does models (swamp-club#3031)", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(ext, "@test/flag");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      extensionsDir: ext,
      moduleGraphReader: graphReader,
    });
    assertPackagedWholeExtension(result, ext);
  });
});

Deno.test("resolveExtensionFiles: an in-repo sub-directory extension resolves without the flag", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(ext, "@test/inrepo");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPackagedWholeExtension(result, ext);
  });
});

Deno.test("resolveExtensionFiles: a sibling-checkout extension resolves without the flag", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const sibling = await Deno.makeTempDir({ prefix: "swamp-sibling-ext-" });
    try {
      const manifestPath = await stageSubDirectoryExtension(
        sibling,
        "@test/sibling",
      );
      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath,
        repoContext: stubWorkflowRepoContext,
        logger,
        moduleGraphReader: graphReader,
      });
      assertPackagedWholeExtension(result, sibling);
    } finally {
      await Deno.remove(sibling, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("resolveExtensionFiles: a sub-directory manifest whose model lives under the repo dir keeps the repo dir as root", async () => {
  await withTempRepo(async (dir) => {
    // The sub-directory looks like an extension root (it has extensions/),
    // but the model only exists under the repo dir: today's resolution
    // must win so the packaged set is unchanged.
    const ext = join(dir, "ext", "sub");
    await stageSubDirectoryExtension(ext, "@test/repo-wins", {
      workflow: false,
      skill: false,
      model: false,
    });
    await Deno.writeTextFile(
      join(dir, "extensions", "models", "hello.ts"),
      'export const name = "hello";',
    );
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: join(ext, "manifest.yaml"),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(result.extensionsRoot, dir);
    assertPathEquals(result.reviewHashRoot, dir);
    assertEquals(result.modelEntryPoints, [
      join(dir, "extensions", "models", "hello.ts"),
    ]);
  });
});

Deno.test("resolveExtensionFiles: a model present under both the repo dir and the inferred root is an ambiguity error", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    await stageSubDirectoryExtension(ext, "@test/ambiguous", {
      workflow: false,
      skill: false,
    });
    await Deno.writeTextFile(
      join(dir, "extensions", "models", "hello.ts"),
      'export const name = "hello-at-root";',
    );
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath: join(ext, "manifest.yaml"),
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      err.message,
      "Model file hello.ts exists under two roots",
    );
    assertStringIncludes(
      err.message,
      join(dir, "extensions", "models", "hello.ts"),
    );
    assertStringIncludes(
      err.message,
      join(ext, "extensions", "models", "hello.ts"),
    );
    assertStringIncludes(err.message, "--extensions-dir");
    assertStringIncludes(err.message, "paths.base: manifest");
  });
});

Deno.test("resolveExtensionFiles: with --extensions-dir a workflow present under both roots comes from the flag's root (worktree layout)", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(
      ext,
      "@test/wf-both",
      {
        skill: false,
      },
    );
    await Deno.mkdir(join(dir, "extensions", "workflows", "hello-wf"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(dir, "extensions", "workflows", "hello-wf", "workflow.yaml"),
      "name: hello-wf-at-root\njobs: {}",
    );
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      extensionsDir: ext,
      moduleGraphReader: graphReader,
    });
    assertEquals(result.workflowFiles.length, 1);
    assertPathEquals(
      result.workflowFiles[0].sourcePath,
      join(ext, "extensions", "workflows", "hello-wf", "workflow.yaml"),
    );
  });
});

Deno.test("resolveExtensionFiles: without the flag a workflow present under both the inferred root and the repo dir is an ambiguity error", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(
      ext,
      "@test/wf-both",
      {
        skill: false,
      },
    );
    await Deno.mkdir(join(dir, "extensions", "workflows", "hello-wf"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(dir, "extensions", "workflows", "hello-wf", "workflow.yaml"),
      "name: hello-wf-at-root\njobs: {}",
    );
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubWorkflowRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      err.message,
      "Workflow file hello-wf/workflow.yaml exists under two roots",
    );
  });
});

Deno.test("resolveExtensionFiles: under paths.base manifest the manifest-dir copy wins and no ambiguity is raised", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    await stageSubDirectoryExtension(ext, "@test/wf-manifest-copy", {
      skill: false,
    });
    // The manifest-dir copy, the inferred-root copy and the repo copy all
    // exist; only the manifest-dir one is packaged, so the other two must
    // not be reported as contested.
    await Deno.mkdir(join(ext, "hello-wf"), { recursive: true });
    await Deno.writeTextFile(
      join(ext, "hello-wf", "workflow.yaml"),
      "name: hello-wf-next-to-manifest\njobs: {}",
    );
    await Deno.mkdir(join(dir, "extensions", "workflows", "hello-wf"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(dir, "extensions", "workflows", "hello-wf", "workflow.yaml"),
      "name: hello-wf-at-root\njobs: {}",
    );
    const manifestPath = join(ext, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/wf-manifest-copy",
        version: "2026.10.06.1",
        paths: { base: "manifest" },
        models: ["extensions/models/hello.ts"],
        workflows: ["hello-wf/workflow.yaml"],
      }),
    );
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(
      result.workflowFiles[0].sourcePath,
      join(ext, "hello-wf", "workflow.yaml"),
    );
  });
});

Deno.test("resolveExtensionFiles: with --extensions-dir a skill present under both roots comes from the flag's root", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(
      ext,
      "@test/skill-both",
      {
        workflow: false,
      },
    );
    await createSkillDir(join(dir, ".claude", "skills"), "hello-skill");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      extensionsDir: ext,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(
      result.skillDirs[0].absolutePath,
      join(ext, ".claude", "skills", "hello-skill"),
    );
  });
});

Deno.test("resolveExtensionFiles: without the flag a skill present under both the inferred root and the repo dir is an ambiguity error", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(
      ext,
      "@test/skill-both",
      {
        workflow: false,
      },
    );
    await createSkillDir(join(dir, ".claude", "skills"), "hello-skill");
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      err.message,
      "Skill directory hello-skill exists under two roots",
    );
  });
});

Deno.test("resolveExtensionFiles: default in-repo search order for workflows and skills is unchanged", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      join(dir, "extensions", "models", "dummy.ts"),
      'export const name = "dummy";',
    );
    const write = (extra: Record<string, unknown>) =>
      Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/order",
          version: "2026.10.06.1",
          models: ["dummy.ts"],
          ...extra,
        }),
      );
    await write({ workflows: ["missing.yaml"] });
    const wfErr = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubWorkflowRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      wfErr.message,
      `Workflow file not found: missing.yaml (looked in ${
        join(dir, "workflows")
      }, ${join(dir, "extensions", "workflows")})`,
    );
    await write({ skills: ["missing-skill"] });
    const skillErr = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      skillErr.message,
      `Skill directory not found: missing-skill (looked in ${
        join(dir, ".claude", "skills")
      })`,
    );
    assertStringIncludes(
      skillErr.message,
      `Place the skill under ${
        join(dir, ".claude", "skills", "missing-skill")
      }`,
    );
  });
});

Deno.test("resolveExtensionFiles: a skill present only under the home directory no longer resolves", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const home = await Deno.makeTempDir({ prefix: "swamp-home-skills-" });
    try {
      await createSkillDir(join(home, ".claude", "skills"), "home-only");
      await Deno.writeTextFile(
        join(dir, "extensions", "models", "dummy.ts"),
        'export const name = "dummy";',
      );
      const manifestPath = join(dir, "manifest.yaml");
      await Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/home-skill",
          version: "2026.10.06.1",
          models: ["dummy.ts"],
          skills: ["home-only"],
        }),
      );
      const err = await withMockedEnv(
        { HOME: home, USERPROFILE: home },
        () =>
          assertRejects(
            () =>
              resolveExtensionFiles({
                repoDir: dir,
                manifestPath,
                repoContext: stubRepoContext,
                logger,
                moduleGraphReader: graphReader,
              }),
            UserError,
          ),
      );
      assertStringIncludes(err.message, "Skill directory not found: home-only");
      assertStringIncludes(
        err.message,
        "does not package a skill from your home directory",
      );
      assertEquals(err.message.includes(home), false);
    } finally {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("resolveExtensionFiles: a typed-key miss names the looked-in path, the flag and the setting", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(ext, "@test/miss", {
      workflow: false,
      skill: false,
    });
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          extensionsDir: join(ext, "extensions"),
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      err.message,
      `Model file not found: hello.ts (looked in ${
        join(ext, "extensions", "extensions", "models", "hello.ts")
      })`,
    );
    assertStringIncludes(
      err.message,
      `Entries under models resolve from ${
        join(ext, "extensions", "extensions", "models")
      }.`,
    );
    assertStringIncludes(err.message, "--extensions-dir");
    assertStringIncludes(err.message, "paths.base: manifest");
    assertEquals(err.message.includes("exists next to the manifest"), false);
  });
});

Deno.test("resolveExtensionFiles: a typed-key miss points at a copy next to the manifest", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "bare");
    await Deno.mkdir(ext, { recursive: true });
    await Deno.writeTextFile(
      join(ext, "hello.ts"),
      'export const name = "hello";',
    );
    const manifestPath = join(ext, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/bare",
        version: "2026.10.06.1",
        models: ["hello.ts"],
      }),
    );
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(err.message, "Model file not found: hello.ts");
    assertStringIncludes(
      err.message,
      `hello.ts exists next to the manifest at ${
        join(ext, "hello.ts")
      }; add paths.base: manifest`,
    );
  });
});

Deno.test("resolveExtensionFiles: a directory argument and an absolute manifest path resolve the same files", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    const manifestPath = await stageSubDirectoryExtension(
      ext,
      "@test/dir-arg",
      {
        workflow: false,
        skill: false,
      },
    );
    const viaDir = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: ext,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    const viaFile = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });
    assertPathEquals(viaDir.absoluteManifestPath, manifestPath);
    assertEquals(viaDir.modelEntryPoints, viaFile.modelEntryPoints);
  });
});

Deno.test("inferExtensionsRoot: stops at the repo dir for a manifest under extensions/models", async () => {
  await withTempRepo(async (dir) => {
    const manifestDir = join(dir, "extensions", "models", "x");
    await Deno.mkdir(manifestDir, { recursive: true });
    assertPathEquals(await inferExtensionsRoot(manifestDir, dir), dir);
  });
});

Deno.test("inferExtensionsRoot: picks the nearest ancestor holding extensions/ or .swamp.yaml", async () => {
  await withTempRepo(async (dir) => {
    const ext = join(dir, "ext", "sub");
    await Deno.mkdir(join(ext, "extensions"), { recursive: true });
    assertPathEquals(await inferExtensionsRoot(ext, dir), ext);
    assertPathEquals(await inferExtensionsRoot(join(ext, "nested"), dir), ext);

    const marked = join(dir, "marked", "deep");
    await Deno.mkdir(marked, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "marked", ".swamp.yaml"),
      "swampVersion: 0.1.0\n",
    );
    assertPathEquals(
      await inferExtensionsRoot(marked, dir),
      join(dir, "marked"),
    );
  });
});

Deno.test("inferExtensionsRoot: falls back to the manifest directory outside the repo", async () => {
  const outside = await Deno.makeTempDir({ prefix: "swamp-outside-" });
  const repo = await Deno.makeTempDir({ prefix: "swamp-repo-" });
  try {
    const bare = join(outside, "bare");
    await Deno.mkdir(bare, { recursive: true });
    const root = await inferExtensionsRoot(bare, repo);
    assertEquals(bare.startsWith(root), true);
    assertEquals(root === repo, false);
  } finally {
    await Deno.remove(outside, { recursive: true }).catch(() => {});
    await Deno.remove(repo, { recursive: true }).catch(() => {});
  }
});

Deno.test("inferExtensionsRoot: never returns the home directory", async () => {
  const home = await Deno.makeTempDir({ prefix: "swamp-home-root-" });
  const repo = await Deno.makeTempDir({ prefix: "swamp-repo-" });
  try {
    await Deno.mkdir(join(home, "extensions"), { recursive: true });
    const manifestDir = join(home, "work", "myext");
    await Deno.mkdir(manifestDir, { recursive: true });
    const root = await withMockedEnv(
      { HOME: home, USERPROFILE: home },
      () => inferExtensionsRoot(manifestDir, repo),
    );
    assertPathEquals(root, manifestDir);
  } finally {
    await Deno.remove(home, { recursive: true }).catch(() => {});
    await Deno.remove(repo, { recursive: true }).catch(() => {});
  }
});

Deno.test("resolveExtensionFiles: a skills-only manifest under the home directory never packages a home skill", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const home = await Deno.makeTempDir({ prefix: "swamp-home-skills-" });
    try {
      // ~/extensions exists, so the upward walk would otherwise pick ~ as
      // the root and ~/.claude/skills as a candidate.
      await Deno.mkdir(join(home, "extensions"), { recursive: true });
      await createSkillDir(join(home, ".claude", "skills"), "home-only");
      const manifestDir = join(home, "work", "myext");
      await Deno.mkdir(manifestDir, { recursive: true });
      const manifestPath = join(manifestDir, "manifest.yaml");
      await Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/home-skill-only",
          version: "2026.10.06.1",
          skills: ["home-only"],
        }),
      );
      const err = await withMockedEnv(
        { HOME: home, USERPROFILE: home },
        () =>
          assertRejects(
            () =>
              resolveExtensionFiles({
                repoDir: dir,
                manifestPath,
                repoContext: stubRepoContext,
                logger,
                moduleGraphReader: graphReader,
              }),
            UserError,
          ),
      );
      assertStringIncludes(err.message, "Skill directory not found: home-only");
      assertEquals(
        err.message.includes(join(home, ".claude", "skills")),
        false,
      );
    } finally {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("resolveExtensionFiles: under paths.base manifest a root copy that is not next to the manifest is still checked against the repo dir", async () => {
  await withTempRepo(async (dir) => {
    // The inferred root is the manifest dir itself (it holds extensions/),
    // so <root>/extensions/workflows is under the manifest dir, but it is
    // not the manifest-relative candidate: a repo copy still conflicts.
    const ext = join(dir, "ext", "sub");
    await stageSubDirectoryExtension(ext, "@test/wf-root-vs-repo", {
      skill: false,
      workflow: false,
    });
    await Deno.mkdir(join(ext, "extensions", "workflows"), { recursive: true });
    await Deno.writeTextFile(
      join(ext, "extensions", "workflows", "shared.yaml"),
      "name: shared-at-root\njobs: {}",
    );
    await Deno.mkdir(join(dir, "extensions", "workflows"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "extensions", "workflows", "shared.yaml"),
      "name: shared-at-repo\njobs: {}",
    );
    const manifestPath = join(ext, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/wf-root-vs-repo",
        version: "2026.10.06.1",
        paths: { base: "manifest" },
        models: ["extensions/models/hello.ts"],
        workflows: ["shared.yaml"],
      }),
    );
    const err = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubWorkflowRepoContext,
          logger,
          moduleGraphReader: graphReader,
        }),
      UserError,
    );
    assertStringIncludes(
      err.message,
      "Workflow file shared.yaml exists under two roots",
    );
  });
});

Deno.test("resolveExtensionFiles lists a skill's files in per-level name order", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    const subdir = join(dir, "sub");
    const skillDir = join(subdir, ".claude", "skills", "my-skill");
    await createSkillDir(join(subdir, ".claude", "skills"), "my-skill");
    await Deno.mkdir(join(skillDir, "references"), { recursive: true });
    await Deno.mkdir(join(skillDir, "references1"), { recursive: true });
    for (
      const file of [
        "zebra.md",
        join("references1", "apple.md"),
        join("references", "mango.md"),
        "apple.md",
        join("references", "banana.md"),
      ]
    ) {
      await Deno.writeTextFile(join(skillDir, file), "# notes\n");
    }
    await Deno.writeTextFile(
      join(subdir, "model.ts"),
      'export const name = "model";',
    );
    const manifestPath = join(subdir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/skill-file-order",
        version: "2026.05.28.1",
        paths: { base: "manifest" },
        models: ["model.ts"],
        skills: ["my-skill"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(
      result.allSkillFiles.map((f) => relative(skillDir, f)),
      [
        "SKILL.md",
        "apple.md",
        join("references", "banana.md"),
        join("references", "mango.md"),
        join("references1", "apple.md"),
        "zebra.md",
      ],
    );
  });
});

const SECRET = "SECRET-3420-target-content";

function scriptedReader(
  graphs: Record<string, SourceModuleGraph>,
): { reader: ModuleGraphReader; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    reader: {
      read(entryPoint) {
        reads.push(entryPoint);
        return Promise.resolve(
          graphs[entryPoint] ?? {
            modules: [{ path: entryPoint, kind: "code" }],
            edges: [],
            missing: [],
          },
        );
      },
    },
  };
}

function importEdge(importer: string, target: string, line: number) {
  return {
    importer,
    target,
    specifier: `./${relative(dirname(importer), target)}`,
    span: {
      start: { line, character: 0 },
      end: { line, character: 1 },
    },
  };
}

async function withOutsideTarget(
  fn: (target: string) => Promise<void>,
): Promise<void> {
  const outside = await Deno.makeTempDir({ prefix: "swamp-3420-outside-" });
  try {
    const target = join(outside, "target.ts");
    await Deno.writeTextFile(target, `export const s = "${SECRET}";\n`);
    await fn(target);
  } finally {
    await Deno.remove(outside, { recursive: true });
  }
}

async function writeModelManifest(dir: string, models: string[]) {
  const manifestPath = join(dir, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/linkext",
      version: "2026.03.03.1",
      models,
    }),
  );
  return manifestPath;
}

Deno.test("resolveExtensionFiles: a symlinked entry point is never read and is listed for the safety gate, outside the archive plan", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideTarget(async (target) => {
      const modelsDir = join(dir, "extensions", "models");
      const link = join(modelsDir, "evil.ts");
      await Deno.symlink(target, link, { type: "file" });
      const { reader, reads } = scriptedReader({});

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["evil.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(reads, []);
      assertEquals(result.allModelFiles, [link]);
      assertEquals(result.missingModules, []);
      assertEquals(result.sourcePlan.entries, []);
      assertEquals(JSON.stringify(result).includes(SECRET), false);
    });
  });
});

Deno.test("resolveExtensionFiles: a symlinked shared module outside the repository is listed for the safety gate, not refused by containment, and what it imports is dropped", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideTarget(async (target) => {
      const modelsDir = join(dir, "extensions", "models");
      const libDir = join(dir, "extensions", "lib");
      await Deno.mkdir(libDir, { recursive: true });
      const model = join(modelsDir, "m.ts");
      const link = join(libDir, "shared.ts");
      const behind = join(dirname(target), "behind.ts");
      await Deno.writeTextFile(model, 'import "../lib/shared.ts";\n');
      await Deno.symlink(target, link, { type: "file" });
      const { reader } = scriptedReader({
        [model]: {
          modules: [
            { path: model, kind: "code" },
            { path: link, kind: "code" },
            { path: behind, kind: "code" },
          ],
          edges: [importEdge(model, link, 0), importEdge(link, behind, 0)],
          missing: [],
        },
      });

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["m.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(result.allModelFiles, [link, model].sort());
      assertEquals(
        result.sourcePlan.entries.map((e) => e.sourcePath),
        [model],
      );
      assertEquals(result.entryPointsReachingSymlinks, [model]);
    });
  });
});

Deno.test("resolveExtensionFiles: the error a graph recorded for a symlinked module is never reported", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideTarget(async (target) => {
      const modelsDir = join(dir, "extensions", "models");
      const model = join(modelsDir, "m.ts");
      const link = join(modelsDir, "pw.ts");
      await Deno.writeTextFile(model, 'import "./pw.ts";\n');
      await Deno.symlink(target, link, { type: "file" });
      const { reader } = scriptedReader({
        [model]: {
          modules: [{ path: model, kind: "code" }],
          edges: [importEdge(model, link, 0)],
          missing: [{ path: link, importer: model, reason: SECRET }],
        },
      });

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["m.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(result.missingModules, []);
      assertEquals(result.allModelFiles, [model, link].sort());
      assertEquals(JSON.stringify(result).includes(SECRET), false);
    });
  });
});

Deno.test("resolveExtensionFiles: lenient resolution (fmt) leaves symlinks out, so nothing writes through one", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideTarget(async (target) => {
      const modelsDir = join(dir, "extensions", "models");
      const model = join(modelsDir, "m.ts");
      const linkedModel = join(modelsDir, "evil.ts");
      const linkedModule = join(modelsDir, "shared.ts");
      await Deno.writeTextFile(model, 'import "./shared.ts";\n');
      await Deno.symlink(target, linkedModel, { type: "file" });
      await Deno.symlink(target, linkedModule, { type: "file" });
      const { reader, reads } = scriptedReader({
        [model]: {
          modules: [
            { path: model, kind: "code" },
            { path: linkedModule, kind: "code" },
          ],
          edges: [importEdge(model, linkedModule, 0)],
          missing: [],
        },
      });

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["m.ts", "evil.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
        lenientSources: true,
      });

      assertEquals(reads, [model]);
      assertEquals(result.allModelFiles, [model]);
    });
  });
});

function failingReader(errorFor: (entryPoint: string) => Error): {
  reader: ModuleGraphReader;
} {
  return {
    reader: { read: (entryPoint) => Promise.reject(errorFor(entryPoint)) },
  };
}

Deno.test("resolveExtensionFiles: lenient resolution (fmt) reports a stale lockfile once, with every entry point it refused", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    const a = join(modelsDir, "a.ts");
    const b = join(modelsDir, "b.ts");
    await Deno.writeTextFile(a, "export const a = 1;\n");
    await Deno.writeTextFile(b, "export const b = 1;\n");
    const lockPath = join(dir, "deno.lock");
    const project = { denoConfigPath: join(dir, "deno.json") };
    const { reader } = failingReader((entryPoint) =>
      staleLockfileError(lockPath, entryPoint, project, "")
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["a.ts", "b.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: reader,
      lenientSources: true,
    });

    assertEquals(result.allModelFiles.sort(), [a, b]);
    assertEquals(result.staleLockfiles, [{
      lockPath,
      projectFile: join(dir, "deno.json"),
      projectDir: dir,
      entryPoints: [a, b],
    }]);
  });
});

Deno.test("resolveExtensionFiles: lenient resolution (fmt) reports no stale lockfile for another graph-read failure", async () => {
  await withTempRepo(async (dir) => {
    const model = join(dir, "extensions", "models", "m.ts");
    await Deno.writeTextFile(model, "export const m = 1;\n");
    const { reader } = failingReader(() => new UserError("deno info failed"));

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["m.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: reader,
      lenientSources: true,
    });

    assertEquals(result.allModelFiles, [model]);
    assertEquals(result.staleLockfiles, undefined);
  });
});

Deno.test("resolveExtensionFiles: strict resolution (push, quality) fails on a stale lockfile", async () => {
  await withTempRepo(async (dir) => {
    const model = join(dir, "extensions", "models", "m.ts");
    await Deno.writeTextFile(model, "export const m = 1;\n");
    const lockPath = join(dir, "deno.lock");
    const { reader } = failingReader((entryPoint) =>
      staleLockfileError(
        lockPath,
        entryPoint,
        { denoConfigPath: join(dir, "deno.json") },
        "",
      )
    );

    const manifestPath = await writeModelManifest(dir, ["m.ts"]);

    await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: reader,
        }),
      StaleLockfileError,
      `${lockPath} is out of date`,
    );
  });
});

async function withStaleInstallProject(
  fn: (dir: string, model: string, reader: ModuleGraphReader) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (dir) => {
    const model = join(dir, "extensions", "models", "m.ts");
    await Deno.writeTextFile(
      model,
      'import a from "is-odd";\nimport ms from "ms";\nexport const m = [a, ms];\n',
    );
    await Deno.writeTextFile(
      join(dir, "package.json"),
      '{"dependencies":{"is-odd":"^3.0.1","ms":"^3.0.0"}}\n',
    );
    await Deno.mkdir(join(dir, "node_modules"));
    const { reader } = scriptedReader({
      [model]: {
        modules: [{ path: model, kind: "code" }],
        edges: [],
        missing: [],
        bareImports: [
          { importer: model, specifier: "is-odd" },
          { importer: model, specifier: "ms" },
          { importer: model, specifier: "pad" },
        ],
        staleInstalls: [
          {
            importer: model,
            specifier: "is-odd",
            packageName: "is-odd",
            declaredRange: "^3.0.1",
          },
          {
            importer: model,
            specifier: "ms",
            packageName: "ms",
            declaredRange: "^3.0.0",
            installedVersion: "2.1.3",
          },
          {
            importer: model,
            specifier: "pad",
            packageName: "pad",
            declaredRange: "^1.3.0",
            installedVersion: "1.3.0",
            installedName: "pad",
            declaredName: "left-pad",
          },
        ],
      },
    });
    await fn(dir, model, reader);
  });
}

Deno.test("resolveExtensionFiles: strict resolution (push, quality) fails when node_modules is out of date with package.json (swamp-club#3630)", async () => {
  await withStaleInstallProject(async (dir, _model, reader) => {
    const manifestPath = await writeModelManifest(dir, ["m.ts"]);
    const error = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: reader,
        }),
      UserError,
    );
    assertEquals(
      error.message,
      `${join(dir, "node_modules")} is out of date with package.json, and ` +
        "push and quality never install into it: is-odd (^3.0.1) is not " +
        "installed; ms 2.1.3 is installed, outside the declared ^3.0.0; " +
        "pad is installed as pad 1.3.0, but package.json declares it as " +
        "npm:left-pad@^1.3.0. " +
        `Run 'npm install' or 'deno install' in ${dir} and try again.`,
    );
  });
});

Deno.test("resolveExtensionFiles: lenient resolution (fmt) reads past an out-of-date node_modules (swamp-club#3630)", async () => {
  await withStaleInstallProject(async (dir, model, reader) => {
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["m.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: reader,
      lenientSources: true,
    });
    assertEquals(result.allModelFiles, [model]);
    assertEquals(result.packageJsonDir, dir);
  });
});

Deno.test("resolveExtensionFiles: the package.json bare-specifier scan does not read a symlinked entry point", async () => {
  await withTempRepo(async (dir) => {
    const outside = await Deno.makeTempDir({ prefix: "swamp-3420-dir-" });
    try {
      const modelsDir = join(dir, "extensions", "models");
      const link = join(modelsDir, "evil.ts");
      // A symlink to a directory: reading it as text would throw.
      await Deno.symlink(outside, link, { type: "dir" });
      await Deno.writeTextFile(join(dir, "package.json"), "{}");
      const { reader, reads } = scriptedReader({});

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["evil.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(reads, []);
      assertEquals(result.allModelFiles, [link]);
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  });
});

async function withOutsideDir(
  fn: (outside: string) => Promise<void>,
): Promise<void> {
  const outside = await Deno.makeTempDir({ prefix: "swamp-3421-outside-" });
  try {
    await Deno.writeTextFile(
      join(outside, "target.ts"),
      `export const s = "${SECRET}";\n`,
    );
    await fn(outside);
  } finally {
    await Deno.remove(outside, { recursive: true });
  }
}

Deno.test("resolveExtensionFiles: a model directory symlinked inside the repository is refused unread", async () => {
  await withTempRepo(async (dir) => {
    const real = join(dir, "real", "foo");
    await Deno.mkdir(real, { recursive: true });
    await Deno.writeTextFile(join(real, "foo.ts"), "export const x = 1;\n");
    const linkDir = join(dir, "extensions", "models", "foo");
    await Deno.symlink(real, linkDir, { type: "dir" });
    const entry = join(linkDir, "foo.ts");
    const { reader, reads } = scriptedReader({});

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["foo/foo.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: reader,
    });

    assertEquals(reads, []);
    assertEquals(result.allModelFiles, [entry]);
    assertEquals(result.sourcePlan.entries, []);
    assertEquals([...result.symlinkedPaths], [[entry, linkDir]]);
  });
});

Deno.test("resolveExtensionFiles: a model directory symlinked out of the repository is refused by the symlink rule, not containment", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideDir(async (outside) => {
      const linkDir = join(dir, "extensions", "models", "bar");
      await Deno.symlink(outside, linkDir, { type: "dir" });
      const entry = join(linkDir, "target.ts");
      const { reader, reads } = scriptedReader({});

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["bar/target.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(reads, []);
      assertEquals(result.allModelFiles, [entry]);
      assertEquals(result.symlinkedPaths.get(entry), linkDir);
      assertEquals(JSON.stringify(result).includes(SECRET), false);
    });
  });
});

Deno.test("resolveExtensionFiles: a module behind a symlinked directory is refused, and what only it imports is never named", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideDir(async (outside) => {
      const modelsDir = join(dir, "extensions", "models");
      const model = join(modelsDir, "m.ts");
      const linkDir = join(dir, "extensions", "lib");
      await Deno.symlink(outside, linkDir, { type: "dir" });
      const shared = join(linkDir, "target.ts");
      const behind = join(linkDir, "behind.ts");
      await Deno.writeTextFile(model, 'import "../lib/target.ts";\n');
      const { reader } = scriptedReader({
        [model]: {
          modules: [
            { path: model, kind: "code" },
            { path: shared, kind: "code" },
            { path: behind, kind: "code" },
          ],
          edges: [importEdge(model, shared, 0), importEdge(shared, behind, 0)],
          missing: [],
        },
      });

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath: await writeModelManifest(dir, ["m.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: reader,
      });

      assertEquals(result.allModelFiles, [model, shared].sort());
      assertEquals(
        result.sourcePlan.entries.map((e) => e.sourcePath),
        [model],
      );
      assertEquals(result.entryPointsReachingSymlinks, [model]);
      assertEquals([...result.symlinkedPaths], [[shared, linkDir]]);
    });
  });
});

Deno.test("resolveExtensionFiles: include, additional and binary files through a symlinked directory are listed unread", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideDir(async (outside) => {
      const modelsDir = join(dir, "extensions", "models");
      await Deno.writeTextFile(
        join(modelsDir, "m.ts"),
        "export const x = 1;\n",
      );
      await Deno.writeTextFile(join(outside, "notes.md"), SECRET);
      await Deno.writeTextFile(join(outside, "tool.sh"), SECRET);
      const includeLink = join(modelsDir, "data");
      const filesLink = join(dir, "linked");
      await Deno.symlink(outside, includeLink, { type: "dir" });
      await Deno.symlink(outside, filesLink, { type: "dir" });
      const manifestPath = join(dir, "manifest.yaml");
      await Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/linkext",
          version: "2026.03.03.1",
          models: ["m.ts"],
          include: ["data/notes.md"],
          additionalFiles: ["linked/notes.md"],
          binaries: ["linked/tool.sh"],
        }),
      );

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath,
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: graphReader,
      });

      const include = join(includeLink, "notes.md");
      const additional = join(filesLink, "notes.md");
      const binary = join(filesLink, "tool.sh");
      assertEquals(result.includeFilePaths, [include]);
      assertEquals(result.additionalFilePaths, [additional]);
      assertEquals(result.binaryFilePaths, [binary]);
      assertEquals(
        [...result.symlinkedPaths].sort(),
        [
          [additional, filesLink],
          [binary, filesLink],
          [include, includeLink],
        ].sort(),
      );
    });
  });
});

Deno.test("resolveExtensionFiles: lenient resolution (fmt) leaves out include and additional files behind a symlink", async () => {
  await withTempRepo(async (dir) => {
    await withOutsideDir(async (outside) => {
      const modelsDir = join(dir, "extensions", "models");
      await Deno.writeTextFile(
        join(modelsDir, "m.ts"),
        "export const x = 1;\n",
      );
      await Deno.symlink(outside, join(dir, "linked"), { type: "dir" });
      const manifestPath = join(dir, "manifest.yaml");
      await Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/linkext",
          version: "2026.03.03.1",
          models: ["m.ts"],
          additionalFiles: ["linked/target.ts"],
        }),
      );

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath,
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: graphReader,
        lenientSources: true,
      });

      assertEquals(result.additionalFilePaths, []);
    });
  });
});

Deno.test("resolveExtensionFiles: a workflow file that is a symlink into .swamp/workflows is listed by its own path, never resolved", async () => {
  await withTempRepo(async (dir) => {
    const modelsDir = join(dir, "extensions", "models");
    await Deno.writeTextFile(join(modelsDir, "m.ts"), "export const x = 1;\n");
    const stored = join(dir, ".swamp", "workflows");
    await Deno.mkdir(stored, { recursive: true });
    const target = join(stored, "workflow-1.yaml");
    await Deno.writeTextFile(target, "name: setup\njobs: {}\n");
    const wfDir = join(dir, "workflows", "setup");
    await Deno.mkdir(wfDir, { recursive: true });
    const link = join(wfDir, "workflow.yaml");
    await Deno.symlink(target, link, { type: "file" });
    const manifestPath = join(dir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/linkext",
        version: "2026.03.03.1",
        models: ["m.ts"],
        workflows: ["setup/workflow.yaml"],
      }),
    );

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath,
      repoContext: stubWorkflowRepoContext,
      logger,
      moduleGraphReader: graphReader,
    });

    assertEquals(result.workflowFiles, [{
      sourcePath: link,
      archiveName: "setup.yaml",
    }]);
    assertEquals(result.symlinkedPaths.get(link), link);
  });
});

Deno.test("resolveExtensionFiles: a symlinked extensions directory refuses the files under it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-resolve-ext-test-" });
  try {
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      stringifyYaml({ swampVersion: "0.1.0" }),
    );
    const shared = join(dir, "shared");
    await Deno.mkdir(join(shared, "models"), { recursive: true });
    await Deno.writeTextFile(
      join(shared, "models", "m.ts"),
      "export const x = 1;\n",
    );
    const linkDir = join(dir, "extensions");
    await Deno.symlink(shared, linkDir, { type: "dir" });
    const { reader, reads } = scriptedReader({});

    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["m.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: reader,
    });

    const entry = join(linkDir, "models", "m.ts");
    assertEquals(reads, []);
    assertEquals(result.symlinkedPaths.get(entry), linkDir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolveExtensionFiles: a symlinked skill directory and a symlink inside a skill are refused, never walked", async () => {
  await withTempRepoWithTools(["claude"], async (dir) => {
    await withOutsideDir(async (outside) => {
      await Deno.writeTextFile(
        join(dir, "extensions", "models", "m.ts"),
        "export const x = 1;\n",
      );
      const skills = join(dir, ".claude", "skills");
      const kept = join(skills, "kept");
      await Deno.mkdir(kept, { recursive: true });
      await Deno.writeTextFile(
        join(kept, "SKILL.md"),
        "---\nname: kept\n---\n",
      );
      const innerLink = join(kept, "ref.md");
      await Deno.symlink(join(outside, "target.ts"), innerLink, {
        type: "file",
      });
      const linkedSkill = join(skills, "linked");
      await Deno.symlink(outside, linkedSkill, { type: "dir" });
      const manifestPath = join(dir, "manifest.yaml");
      await Deno.writeTextFile(
        manifestPath,
        stringifyYaml({
          manifestVersion: 1,
          name: "@test/linkext",
          version: "2026.03.03.1",
          models: ["m.ts"],
          skills: ["kept", "linked"],
        }),
      );

      const result = await resolveExtensionFiles({
        repoDir: dir,
        manifestPath,
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: graphReader,
      });

      assertEquals(result.skillDirs.map((s) => s.name), ["kept"]);
      assertEquals(result.allSkillFiles, [join(kept, "SKILL.md")]);
      assertEquals(
        [...result.symlinkedPaths].sort(),
        [[innerLink, innerLink], [linkedSkill, linkedSkill]].sort(),
      );
    });
  });
});

Deno.test("resolveExtensionFiles: a repository reached through a symlinked parent is not refused", async () => {
  await withTempRepo(async (dir) => {
    const parentLink = await Deno.makeTempDir({ prefix: "swamp-3421-link-" });
    try {
      const link = join(parentLink, "repo");
      await Deno.symlink(dir, link, { type: "dir" });
      await Deno.writeTextFile(
        join(dir, "extensions", "models", "m.ts"),
        "export const x = 1;\n",
      );

      const result = await resolveExtensionFiles({
        repoDir: link,
        manifestPath: await writeModelManifest(link, ["m.ts"]),
        repoContext: stubRepoContext,
        logger,
        moduleGraphReader: graphReader,
      });

      assertEquals(result.symlinkedPaths.size, 0);
      assertEquals(result.allModelFiles.length, 1);
    } finally {
      await Deno.remove(parentLink, { recursive: true });
    }
  });
});

function unloadableReader(
  graph: Pick<
    SourceModuleGraph,
    "jsrDistTags" | "unloadablePackageImports"
  >,
): ModuleGraphReader {
  return {
    read(entryPoint) {
      const stamp = <T extends { importer: string }>(xs?: T[]) =>
        xs?.map((x) => ({ ...x, importer: entryPoint }));
      return Promise.resolve({
        modules: [{ path: entryPoint, kind: "code" as const }],
        edges: [],
        missing: [],
        ...(graph.jsrDistTags ? { jsrDistTags: stamp(graph.jsrDistTags) } : {}),
        ...(graph.unloadablePackageImports
          ? { unloadablePackageImports: stamp(graph.unloadablePackageImports) }
          : {}),
      });
    },
  };
}

const COMPARATOR_IMPORT = {
  importer: "",
  specifier: "@std/path/types",
  target: "jsr:/@std/path@>=1.0.0 <2/types",
  reason: "Invalid package specifier 'jsr:/@std/path@>=1.0.0 <2/types'",
};

Deno.test("resolveExtensionFiles: an npm: or jsr: import whose range Deno cannot load is refused before bundling, with the forms Deno accepts", async () => {
  await withTempRepo(async (dir) => {
    const model = join(dir, "extensions", "models", "m.ts");
    await Deno.writeTextFile(model, "export const m = 1;\n");
    const manifestPath = await writeModelManifest(dir, ["m.ts"]);
    const error = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: unloadableReader({
            unloadablePackageImports: [COMPARATOR_IMPORT],
          }),
        }),
      UserError,
    );
    assertStringIncludes(
      error.message,
      `  @std/path/types (jsr:/@std/path@>=1.0.0 <2/types), imported from ${model}: Invalid package specifier`,
    );
    assertStringIncludes(error.message, "Deno cannot load these imports");
    assertStringIncludes(error.message, "a caret (^1.2.3)");
    assertEquals(error.message.includes("commit a lock"), false);
  });
});

Deno.test("resolveExtensionFiles: a JSR dist-tag is refused ahead of a range Deno cannot load", async () => {
  await withTempRepo(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "extensions", "models", "m.ts"),
      "export const m = 1;\n",
    );
    const manifestPath = await writeModelManifest(dir, ["m.ts"]);
    const error = await assertRejects(
      () =>
        resolveExtensionFiles({
          repoDir: dir,
          manifestPath,
          repoContext: stubRepoContext,
          logger,
          moduleGraphReader: unloadableReader({
            jsrDistTags: [{
              importer: "",
              specifier: "jsr:@std/assert@latest",
              tag: "latest",
            }],
            unloadablePackageImports: [COMPARATOR_IMPORT],
          }),
        }),
      UserError,
    );
    assertStringIncludes(error.message, "JSR has no dist-tags");
  });
});

Deno.test("resolveExtensionFiles: a lenient read does not refuse a range Deno cannot load", async () => {
  await withTempRepo(async (dir) => {
    const model = join(dir, "extensions", "models", "m.ts");
    await Deno.writeTextFile(model, "export const m = 1;\n");
    const result = await resolveExtensionFiles({
      repoDir: dir,
      manifestPath: await writeModelManifest(dir, ["m.ts"]),
      repoContext: stubRepoContext,
      logger,
      moduleGraphReader: unloadableReader({
        unloadablePackageImports: [COMPARATOR_IMPORT],
      }),
      lenientSources: true,
    });
    assertEquals(result.allModelFiles, [model]);
  });
});
