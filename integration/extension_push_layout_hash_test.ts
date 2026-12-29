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

import { assertEquals, assertNotEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { getLogger } from "@logtape/logtape";
import { resolveExtensionFiles } from "../src/cli/resolve_extension_files.ts";
import { requireInitializedRepoReadOnly } from "../src/cli/repo_context.ts";
import { computePackageCacheHash } from "../src/domain/extensions/extension_package_cache.ts";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { DenoInfoModuleGraphReader } from "../src/infrastructure/runtime/deno_info_module_graph_reader.ts";

const graphReader = new DenoInfoModuleGraphReader(Deno.execPath());

const logger = getLogger(["test"]);

async function initRepo(path: string): Promise<void> {
  const version = "20260101.120000.0";
  const events = await collect(
    repoInit(createLibSwampContext(), createRepoInitDeps(version), {
      path,
      force: false,
      version,
      tools: [],
    }),
  );
  assertEquals(events.some((event) => event.kind === "error"), false);
}

async function stageExtension(ext: string): Promise<string> {
  await Deno.mkdir(join(ext, "extensions", "models"), { recursive: true });
  await Deno.writeTextFile(
    join(ext, "extensions", "models", "hello.ts"),
    'export const name = "hello";\n',
  );
  await Deno.mkdir(join(ext, "extensions", "workflows", "hello-wf"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(ext, "extensions", "workflows", "hello-wf", "workflow.yaml"),
    "name: hello-wf\njobs: {}\n",
  );
  await Deno.writeTextFile(join(ext, "README.md"), "# hello\n");
  const manifestPath = join(ext, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/layout-hash",
      version: "2026.10.07.1",
      models: ["hello.ts"],
      workflows: ["hello-wf/workflow.yaml"],
      additionalFiles: ["README.md"],
    }),
  );
  return manifestPath;
}

async function hashFrom(
  repoDir: string,
  manifestPath: string,
  extensionsDir: string | undefined,
  rootDir: "reviewHashRoot" | "extensionsRoot" | "repoDir" = "reviewHashRoot",
): Promise<string> {
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir,
    outputMode: "log",
  });
  const resolved = await resolveExtensionFiles({
    repoDir,
    manifestPath,
    repoContext,
    logger,
    extensionsDir,
    moduleGraphReader: graphReader,
  });
  assertEquals(resolved.modelEntryPoints.length, 1);
  assertEquals(resolved.workflowFiles.length, 1);
  assertEquals(resolved.additionalFilePaths.length, 1);
  return await computePackageCacheHash({
    manifest: resolved.manifest,
    rootDir: rootDir === "reviewHashRoot"
      ? resolved.reviewHashRoot
      : rootDir === "extensionsRoot"
      ? resolved.extensionsRoot
      : repoDir,
    manifestDir: dirname(manifestPath),
    modelFilePaths: resolved.allModelFiles,
    vaultFilePaths: resolved.allVaultFiles,
    datastoreFilePaths: resolved.allDatastoreFiles,
    reportFilePaths: resolved.allReportFiles,
    webhookFilePaths: resolved.allWebhookFiles,
    auditSinkFilePaths: resolved.allAuditSinkFiles,
    eventSourceFilePaths: resolved.allEventSourceFiles,
    workflowFilePaths: resolved.workflowFiles.map((w) => w.sourcePath),
    additionalFilePaths: resolved.additionalFilePaths,
    binaryFilePaths: resolved.binaryFilePaths,
    skillFilePaths: resolved.allSkillFiles,
    includeFilePaths: resolved.includeFilePaths,
    denoConfigPath: undefined,
    packageJsonPath: undefined,
  });
}

Deno.test("extension push and quality: a sibling repo hashes an extension like the publish layout (swamp-club#3100)", async () => {
  // Real paths throughout: workflow source paths are symlink-free, and
  // macOS puts the temp dir behind the /var symlink.
  const parent = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-layout-hash-" }),
  );
  try {
    const ext = join(parent, "ext");
    const scratch = join(parent, "scratch");
    const manifestPath = await stageExtension(ext);
    await Deno.mkdir(scratch);
    await initRepo(scratch);

    const inferred = await hashFrom(scratch, manifestPath, undefined);
    const flagged = await hashFrom(scratch, manifestPath, ext);
    const repoRelative = await hashFrom(
      scratch,
      manifestPath,
      undefined,
      "repoDir",
    );

    await initRepo(ext);
    const publish = await hashFrom(ext, manifestPath, undefined);

    assertEquals(inferred, publish);
    assertEquals(flagged, publish);
    // Labelled from the sibling repo dir, the same files hash differently:
    // the hash input must be the extensions root, not the repo dir.
    assertNotEquals(repoRelative, publish);
  } finally {
    await Deno.remove(parent, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

async function stageManifestBaseExtension(ext: string): Promise<string> {
  await Deno.mkdir(join(ext, "hello-wf"), { recursive: true });
  await Deno.writeTextFile(
    join(ext, "hello.ts"),
    'export const name = "hello";\n',
  );
  await Deno.writeTextFile(
    join(ext, "hello-wf", "workflow.yaml"),
    "name: hello-wf\njobs: {}\n",
  );
  await Deno.writeTextFile(join(ext, "README.md"), "# hello\n");
  const manifestPath = join(ext, "manifest.yaml");
  await Deno.writeTextFile(
    manifestPath,
    stringifyYaml({
      manifestVersion: 1,
      name: "@test/layout-hash-manifest-base",
      version: "2026.11.21.1",
      paths: { base: "manifest" },
      models: ["hello.ts"],
      workflows: ["hello-wf/workflow.yaml"],
      additionalFiles: ["README.md"],
    }),
  );
  return manifestPath;
}

Deno.test("extension push and quality: a paths.base manifest extension hashes the same in any folder of a repo and in the publish layout", async () => {
  const parent = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-layout-hash-" }),
  );
  try {
    const repo = join(parent, "repo");
    await Deno.mkdir(repo);
    await initRepo(repo);
    const source = await stageManifestBaseExtension(
      join(repo, "publish_1", "ext"),
    );
    const worktree = await stageManifestBaseExtension(
      join(repo, ".claude", "worktrees", "ext"),
    );
    const pub = join(parent, "pub");
    const published = await stageManifestBaseExtension(pub);
    await initRepo(pub);

    const fromSource = await hashFrom(repo, source, undefined);
    const fromWorktree = await hashFrom(repo, worktree, undefined);
    const publish = await hashFrom(pub, published, undefined);

    assertEquals(fromSource, publish);
    assertEquals(fromWorktree, publish);
    // extensionsRoot labelling still varies by folder
    const previousSource = await hashFrom(
      repo,
      source,
      undefined,
      "extensionsRoot",
    );
    const previousWorktree = await hashFrom(
      repo,
      worktree,
      undefined,
      "extensionsRoot",
    );
    assertNotEquals(previousSource, fromSource);
    assertNotEquals(previousSource, previousWorktree);
  } finally {
    await Deno.remove(parent, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
