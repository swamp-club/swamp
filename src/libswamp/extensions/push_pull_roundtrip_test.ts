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
import { join } from "@std/path";
import { createLibSwampContext } from "../context.ts";
import { kindDirectorySourcePlan } from "./push_test_helpers.ts";
import {
  extensionPushPrepare,
  type ExtensionPushPrepareDeps,
  type ExtensionPushPrepareInput,
} from "./push.ts";
import {
  type ExtensionManifest,
  parseExtensionManifest,
} from "../../domain/extensions/extension_manifest.ts";
import { resolveExtensionFile } from "../../domain/extensions/extension_file_resolver.ts";
import { emptyArchiveIndex } from "./extension_tree_index_test_helpers.ts";

function makeManifest(
  overrides?: Partial<ExtensionManifest>,
): ExtensionManifest {
  return {
    manifestVersion: 1,
    name: "@testuser/roundtrip",
    version: "2026.04.22.1",
    description: "Round-trip fixture",
    repository: undefined,
    paths: { base: "typedDir" },
    workflows: [],
    models: ["echo.ts"],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    auditSinks: [],
    eventSources: [],
    skills: [],
    apps: [],
    include: [],
    additionalFiles: [],
    binaries: [],
    platforms: [],
    labels: [],
    releaseNotes: undefined,
    dependencies: [],
    ...overrides,
  };
}

function makePrepareDeps(
  overrides?: Partial<ExtensionPushPrepareDeps>,
): ExtensionPushPrepareDeps {
  return {
    loadCredentials: () =>
      Promise.resolve({
        serverUrl: "https://test.swamp-club.com",
        apiKey: "swamp_test",
        username: "testuser",
      }),
    fetchCollectives: () =>
      Promise.resolve({ collectives: ["testuser"], entitlements: undefined }),
    extractContentMetadata: () =>
      Promise.resolve({
        models: [],
        extensions: [],
        workflows: [],
        vaults: [],
        datastores: [],
        reports: [],
        webhooks: [],
        auditSinks: [],
        eventSources: [],
        skills: [],
      }),
    analyzeExtensionSafety: () => Promise.resolve({ errors: [], warnings: [] }),
    checkExtensionQuality: () => Promise.resolve({ passed: true, issues: [] }),
    extractDependencySpecifiers: () => Promise.resolve([]),
    checkDependencyTrust: () =>
      Promise.resolve({ errors: [], warnings: [], audited: [], passed: true }),
    checkReviewRules: () =>
      Promise.resolve({ errors: [], warnings: [], passed: true }),
    indexArchive: emptyArchiveIndex,
    bundleEntryPoint: () => Promise.resolve("/* bundled */"),
    ensureDenoPath: () => Promise.resolve("/usr/bin/deno"),
    getDenoEnv: () => Deno.env.toObject(),
    findPublishedVersion: () => Promise.resolve(null),
    getLatestVersionDetail: () => Promise.resolve(null),
    ...overrides,
  };
}

async function untarArchiveTo(
  archive: Uint8Array,
  destDir: string,
): Promise<void> {
  const tarPath = join(destDir, "archive.tar.gz");
  await Deno.writeFile(tarPath, archive);
  const cmd = new Deno.Command("tar", {
    args: ["-xzf", tarPath, "-C", destDir],
  });
  const out = await cmd.output();
  if (!out.success) {
    throw new Error(
      `tar -xzf failed: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  await Deno.remove(tarPath);
}

Deno.test(
  "round-trip: nested additionalFiles survive push → extract with paths preserved",
  async () => {
    const src = await Deno.makeTempDir({ prefix: "rt-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-dst-" });
    try {
      const modelsDir = join(src, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      await Deno.writeTextFile(
        join(modelsDir, "echo.ts"),
        'export const model = { type: "@t/e", version: "1.0.0" };',
      );
      await Deno.mkdir(join(src, "prompts", "nested"), { recursive: true });
      await Deno.writeTextFile(
        join(src, "prompts", "review.md"),
        "# PROMPT prompt",
      );
      await Deno.writeTextFile(
        join(src, "prompts", "nested", "deep.md"),
        "# DEEP deep",
      );
      await Deno.mkdir(join(src, "templates"), { recursive: true });
      await Deno.writeTextFile(
        join(src, "templates", "review.md"),
        "# TEMPLATE template",
      );
      await Deno.writeTextFile(join(src, "README.md"), "# README");

      const manifest = makeManifest({
        additionalFiles: [
          "prompts/review.md",
          "prompts/nested/deep.md",
          "templates/review.md",
          "README.md",
        ],
      });
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir,
        allModelFiles: [join(modelsDir, "echo.ts")],
        modelEntryPoints: [join(modelsDir, "echo.ts")],
        vaultsDir: join(src, "vaults"),
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: join(src, "datastores"),
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: join(src, "reports"),
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: join(src, "webhooks"),
        auditSinksDir: join(src, "auditSinks"),
        eventSourcesDir: join(src, "eventSources"),
        appsDir: src,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [
          join(src, "prompts", "review.md"),
          join(src, "prompts", "nested", "deep.md"),
          join(src, "templates", "review.md"),
          join(src, "README.md"),
        ],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);

      const extFilesDir = join(dst, "extension", "files");
      const stat = async (p: string) => await Deno.stat(p);
      await stat(join(extFilesDir, "prompts", "review.md"));
      await stat(join(extFilesDir, "prompts", "nested", "deep.md"));
      await stat(join(extFilesDir, "templates", "review.md"));
      await stat(join(extFilesDir, "README.md"));

      const promptContent = await Deno.readTextFile(
        join(extFilesDir, "prompts", "review.md"),
      );
      const templateContent = await Deno.readTextFile(
        join(extFilesDir, "templates", "review.md"),
      );
      assertEquals(promptContent.split("\n")[0], "# PROMPT prompt");
      assertEquals(templateContent.split("\n")[0], "# TEMPLATE template");

      const resolved = resolveExtensionFile(
        extFilesDir,
        "prompts/nested/deep.md",
      );
      assertEquals(
        resolved,
        join(extFilesDir, "prompts", "nested", "deep.md"),
      );
    } finally {
      await Deno.remove(src, { recursive: true });
      await Deno.remove(dst, { recursive: true });
    }
  },
);

Deno.test(
  "round-trip: paths.base=manifest aligns archive layout, manifest entries, and scorer entrypoint discovery",
  async () => {
    const { parse: parseYaml } = await import("@std/yaml");
    const { collectEntrypoints, findManifestRoot } = await import(
      "../../domain/extensions/extension_rubric_scorer.ts"
    );
    const src = await Deno.makeTempDir({ prefix: "rt-pb-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-pb-dst-" });
    try {
      // the manifest sits beside its source with no extensions/models
      // indirection; paths.base=manifest makes this shape work
      const extDir = join(src, "extensions", "models", "scorer-aligned");
      await Deno.mkdir(extDir, { recursive: true });
      await Deno.writeTextFile(
        join(extDir, "echo.ts"),
        'export const model = { type: "@t/aligned", version: "1.0.0" };',
      );
      await Deno.writeTextFile(join(extDir, "README.md"), "# README");

      const manifest = makeManifest({
        paths: { base: "manifest" },
        models: ["echo.ts"],
        additionalFiles: ["README.md"],
      });

      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        // paths.base=manifest sets these to the manifest dir; the fixture
        // mirrors that contract directly
        modelsDir: extDir,
        allModelFiles: [join(extDir, "echo.ts")],
        modelEntryPoints: [join(extDir, "echo.ts")],
        vaultsDir: extDir,
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: extDir,
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: extDir,
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: extDir,
        auditSinksDir: extDir,
        eventSourcesDir: extDir,
        appsDir: extDir,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [join(extDir, "README.md")],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);

      const extRoot = await findManifestRoot(dst);
      await Deno.stat(join(extRoot, "models", "echo.ts"));
      await Deno.stat(join(extRoot, "files", "README.md"));

      const onWire = parseYaml(
        await Deno.readTextFile(join(extRoot, "manifest.yaml")),
      ) as Record<string, unknown>;
      assertEquals(onWire.paths, { base: "manifest" });
      assertEquals(onWire.models, ["echo.ts"]);
      assertEquals(onWire.additionalFiles, ["README.md"]);

      const entrypoints = collectEntrypoints(extRoot, extRoot, manifest);
      assertEquals(entrypoints, ["models/echo.ts"]);
      for (const ep of entrypoints) {
        await Deno.stat(join(extRoot, ...ep.split("/")));
      }
    } finally {
      await Deno.remove(src, { recursive: true });
      await Deno.remove(dst, { recursive: true });
    }
  },
);

Deno.test(
  "round-trip: paths.base=manifest bundles skills from manifest-relative dir",
  async () => {
    const src = await Deno.makeTempDir({ prefix: "rt-skill-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-skill-dst-" });
    try {
      const extDir = join(src, "sub");
      await Deno.mkdir(extDir, { recursive: true });
      await Deno.writeTextFile(
        join(extDir, "echo.ts"),
        'export const model = { type: "@t/skill-rt", version: "1.0.0" };',
      );

      const skillDir = join(extDir, ".claude", "skills", "my-skill");
      await Deno.mkdir(skillDir, { recursive: true });
      await Deno.writeTextFile(
        join(skillDir, "SKILL.md"),
        "---\nname: my-skill\ndescription: test skill\n---\n\nSkill body.\n",
      );
      const refDir = join(skillDir, "references");
      await Deno.mkdir(refDir, { recursive: true });
      await Deno.writeTextFile(join(refDir, "detail.md"), "# Detail");

      const manifest = makeManifest({
        paths: { base: "manifest" },
        models: ["echo.ts"],
        skills: ["my-skill"],
      });

      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir: extDir,
        allModelFiles: [join(extDir, "echo.ts")],
        modelEntryPoints: [join(extDir, "echo.ts")],
        vaultsDir: extDir,
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: extDir,
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: extDir,
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: extDir,
        auditSinksDir: extDir,
        eventSourcesDir: extDir,
        appsDir: extDir,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [{ name: "my-skill", absolutePath: skillDir }],
        allSkillFiles: [
          join(skillDir, "SKILL.md"),
          join(refDir, "detail.md"),
        ],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);

      const archiveSkillDir = join(dst, "extension", "skills", "my-skill");
      await Deno.stat(join(archiveSkillDir, "SKILL.md"));
      await Deno.stat(join(archiveSkillDir, "references", "detail.md"));

      const skillContent = await Deno.readTextFile(
        join(archiveSkillDir, "SKILL.md"),
      );
      assertEquals(skillContent.includes("name: my-skill"), true);

      const refContent = await Deno.readTextFile(
        join(archiveSkillDir, "references", "detail.md"),
      );
      assertEquals(refContent, "# Detail");
    } finally {
      await Deno.remove(src, { recursive: true }).catch(() => {});
      await Deno.remove(dst, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test(
  "round-trip: binaries field survives push → extract in archive manifest",
  async () => {
    const { parse: parseYaml } = await import("@std/yaml");
    const src = await Deno.makeTempDir({ prefix: "rt-bin-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-bin-dst-" });
    try {
      const modelsDir = join(src, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      await Deno.writeTextFile(
        join(modelsDir, "echo.ts"),
        'export const model = { type: "@t/e", version: "1.0.0" };',
      );
      await Deno.mkdir(join(src, "bin"), { recursive: true });
      await Deno.writeTextFile(join(src, "bin", "helper"), "#!/bin/sh\nexit 0");

      const manifest = makeManifest({
        binaries: ["bin/helper"],
        additionalFiles: [],
      });
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir,
        allModelFiles: [join(modelsDir, "echo.ts")],
        modelEntryPoints: [join(modelsDir, "echo.ts")],
        vaultsDir: join(src, "vaults"),
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: join(src, "datastores"),
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: join(src, "reports"),
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: join(src, "webhooks"),
        auditSinksDir: join(src, "auditSinks"),
        eventSourcesDir: join(src, "eventSources"),
        appsDir: src,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [join(src, "bin", "helper")],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);

      const onWire = parseYaml(
        await Deno.readTextFile(join(dst, "extension", "manifest.yaml")),
      ) as Record<string, unknown>;
      assertEquals(onWire.binaries, ["bin/helper"]);

      await Deno.stat(join(dst, "extension", "files", "bin", "helper"));
    } finally {
      await Deno.remove(src, { recursive: true });
      await Deno.remove(dst, { recursive: true });
    }
  },
);

Deno.test(
  "round-trip: paths.base=manifest bundles workflows from manifest-relative dir",
  async () => {
    const { parse: parseYaml } = await import("@std/yaml");
    const src = await Deno.makeTempDir({ prefix: "rt-wf-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-wf-dst-" });
    try {
      const extDir = join(src, "sub");
      await Deno.mkdir(extDir, { recursive: true });
      await Deno.writeTextFile(
        join(extDir, "echo.ts"),
        'export const model = { type: "@t/wf-rt", version: "1.0.0" };',
      );

      await Deno.mkdir(join(extDir, "extensions", "workflows"), {
        recursive: true,
      });
      const wfPath = join(extDir, "extensions", "workflows", "deploy.yaml");
      await Deno.writeTextFile(
        wfPath,
        [
          `id: ${crypto.randomUUID()}`,
          "name: deploy",
          "jobs:",
          "  - name: main",
          "    steps:",
          "      - name: echo",
          "        task:",
          "          type: model_method",
          "          modelIdOrName: echo",
          "          methodName: run",
          "",
        ].join("\n"),
      );

      const wfRealPath = await Deno.realPath(wfPath);

      const manifest = makeManifest({
        paths: { base: "manifest" },
        models: ["echo.ts"],
        workflows: ["extensions/workflows/deploy.yaml"],
      });

      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir: extDir,
        allModelFiles: [join(extDir, "echo.ts")],
        modelEntryPoints: [join(extDir, "echo.ts")],
        vaultsDir: extDir,
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: extDir,
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: extDir,
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: extDir,
        auditSinksDir: extDir,
        eventSourcesDir: extDir,
        appsDir: extDir,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [{ sourcePath: wfRealPath, archiveName: "deploy.yaml" }],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);

      await Deno.stat(join(dst, "extension", "workflows", "deploy.yaml"));

      const onWire = parseYaml(
        await Deno.readTextFile(join(dst, "extension", "manifest.yaml")),
      ) as Record<string, unknown>;
      assertEquals(
        onWire.workflows,
        ["extensions/workflows/deploy.yaml"],
      );
    } finally {
      await Deno.remove(src, { recursive: true }).catch(() => {});
      await Deno.remove(dst, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test(
  "round-trip: paths.base=manifest nested model entry doubles archive path, and the scorer reads it there (issue 1855, swamp-club#3781)",
  async () => {
    const { collectEntrypoints, findManifestRoot } = await import(
      "../../domain/extensions/extension_rubric_scorer.ts"
    );
    const src = await Deno.makeTempDir({ prefix: "rt-1855-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-1855-dst-" });
    try {
      const extDir = join(src, "extensions", "myext");
      await Deno.mkdir(join(extDir, "models"), { recursive: true });
      await Deno.writeTextFile(
        join(extDir, "models", "project.ts"),
        'export const model = { type: "@t/nested", version: "1.0.0" };',
      );
      await Deno.writeTextFile(join(extDir, "README.md"), "# README");

      const manifest = makeManifest({
        paths: { base: "manifest" },
        models: ["models/project.ts"],
        additionalFiles: ["README.md"],
      });

      // modelsDir = manifestDir (paths.base=manifest), so the archive
      // will place the file at models/models/project.ts (doubled).
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest,
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir: extDir,
        allModelFiles: [join(extDir, "models", "project.ts")],
        modelEntryPoints: [join(extDir, "models", "project.ts")],
        vaultsDir: extDir,
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: extDir,
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: extDir,
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: extDir,
        auditSinksDir: extDir,
        eventSourcesDir: extDir,
        appsDir: extDir,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [join(extDir, "README.md")],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const input: ExtensionPushPrepareInput = {
        ...base,
        sourcePlan: kindDirectorySourcePlan(base),
      };

      const ctx = createLibSwampContext();
      const prepared = await extensionPushPrepare(
        ctx,
        makePrepareDeps(),
        input,
      );

      await untarArchiveTo(prepared.archiveBytes, dst);
      const extRoot = await findManifestRoot(dst);

      await Deno.stat(join(extRoot, "models", "models", "project.ts"));

      // the scorer prefixes every entry with its kind directory, as the
      // registry does, so it analyses the file where the archive put it
      const entrypoints = collectEntrypoints(extRoot, extRoot, manifest);
      assertEquals(entrypoints, ["models/models/project.ts"]);
      await Deno.stat(join(extRoot, ...entrypoints[0].split("/")));
    } finally {
      await Deno.remove(src, { recursive: true }).catch(() => {});
      await Deno.remove(dst, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test(
  "round-trip: an app ships its descriptor and build, never its sources",
  async () => {
    const src = await Deno.makeTempDir({ prefix: "rt-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-dst-" });
    try {
      const modelsDir = join(src, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      await Deno.writeTextFile(
        join(modelsDir, "echo.ts"),
        'export const model = { type: "@t/e", version: "1.0.0" };',
      );
      const app = join(src, "apps", "cost");
      await Deno.mkdir(join(app, "dist", "assets"), { recursive: true });
      await Deno.mkdir(join(app, "src"), { recursive: true });
      await Deno.writeTextFile(
        join(app, "app.yaml"),
        'name: "@testuser/cost"\ntitle: Cost\nbridge: 1\nplatform: "1.4"\n' +
          'methods:\n  - behavior: cost-report\n    type: "@testuser/cost-report"\n    methods: [refresh]\n',
      );
      await Deno.writeTextFile(join(app, "dist", "index.html"), "<html>");
      await Deno.writeTextFile(join(app, "dist", "assets", "main.js"), "1");
      await Deno.writeTextFile(join(app, "src", "App.tsx"), "secret");
      await Deno.writeTextFile(
        join(app, "package.json"),
        '{ "dependencies": { "react": "^19.2.5", "ms": "^2.1.3" }, "devDependencies": { "vite": "^6.4.6" } }',
      );
      await Deno.writeTextFile(
        join(app, "bun.lock"),
        '{ "lockfileVersion": 2, "packages": { "react": ["react@19.2.5", "", {}, "sha512-x"], "ms": ["ms@2.1.3", "", {}, "sha512-y"], "vite": ["vite@6.4.6", "", {}, "sha512-z"], }, }',
      );
      const audits: { names: string[]; limit?: number }[] = [];

      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest: makeManifest({ apps: ["apps/cost"] }),
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir,
        allModelFiles: [join(modelsDir, "echo.ts")],
        modelEntryPoints: [join(modelsDir, "echo.ts")],
        vaultsDir: join(src, "vaults"),
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: join(src, "datastores"),
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: join(src, "reports"),
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: join(src, "webhooks"),
        auditSinksDir: join(src, "auditSinks"),
        eventSourcesDir: join(src, "eventSources"),
        appsDir: src,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const prepared = await extensionPushPrepare(
        createLibSwampContext(),
        makePrepareDeps({
          checkDependencyTrust: (specifiers, _project, limit) => {
            audits.push({ names: specifiers.map((spec) => spec.name), limit });
            return Promise.resolve({
              errors: [],
              warnings: [],
              audited: [],
              passed: true,
            });
          },
        }),
        { ...base, sourcePlan: kindDirectorySourcePlan(base) },
      );
      await untarArchiveTo(prepared.archiveBytes, dst);

      const shipped = join(dst, "extension", "apps", "cost");
      await Deno.stat(join(shipped, "app.yaml"));
      await Deno.stat(join(shipped, "dist", "index.html"));
      await Deno.stat(join(shipped, "dist", "assets", "main.js"));
      await Deno.stat(join(shipped, "package.json"));
      await Deno.stat(join(shipped, "bun.lock"));
      let sourcesShipped = true;
      await Deno.stat(join(shipped, "src")).catch(() => {
        sourcesShipped = false;
      });
      // react is the platform's and vite only builds, so ms alone is looked up
      assertEquals(audits, [{
        names: ["ms"],
        limit: 1,
      }]);
      assertEquals(prepared.resolvedData.appDependencies, [{
        folder: "cost",
        shippedAudited: 1,
        buildOnly: 2,
      }]);
      assertEquals(sourcesShipped, false);
      assertEquals(prepared.contentMetadata?.apps, [{
        folder: "cost",
        name: "@testuser/cost",
        title: "Cost",
        capabilities: [],
        run: [],
        methods: [{
          behavior: "cost-report",
          type: "@testuser/cost-report",
          methods: ["refresh"],
        }],
        platform: "1.4",
      }]);
    } finally {
      await Deno.remove(src, { recursive: true });
      await Deno.remove(dst, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPushPrepare: in collect mode an unbuilt app is a gate failure, not a crash",
  async () => {
    const src = await Deno.makeTempDir({ prefix: "rt-src-" });
    try {
      const modelsDir = join(src, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      await Deno.writeTextFile(
        join(modelsDir, "echo.ts"),
        'export const model = { type: "@t/e", version: "1.0.0" };',
      );
      const app = join(src, "apps", "cost");
      await Deno.mkdir(app, { recursive: true });
      await Deno.writeTextFile(
        join(app, "app.yaml"),
        'name: "@testuser/cost"\ntitle: Cost\nbridge: 1\n',
      );
      await Deno.writeTextFile(join(app, "package.json"), "{}");
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest: makeManifest({ apps: ["apps/cost"] }),
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir,
        allModelFiles: [join(modelsDir, "echo.ts")],
        modelEntryPoints: [join(modelsDir, "echo.ts")],
        vaultsDir: join(src, "vaults"),
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: join(src, "datastores"),
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: join(src, "reports"),
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: join(src, "webhooks"),
        auditSinksDir: join(src, "auditSinks"),
        eventSourcesDir: join(src, "eventSources"),
        appsDir: src,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
        localGates: "collect",
      };
      const prepared = await extensionPushPrepare(
        createLibSwampContext(),
        makePrepareDeps(),
        { ...base, sourcePlan: kindDirectorySourcePlan(base) },
      );
      assertEquals(
        prepared.gateFailures.filter((failure) => failure.gate === "apps")
          .length,
        1,
      );
    } finally {
      await Deno.remove(src, { recursive: true });
    }
  },
);

Deno.test(
  "round-trip: a manifest's shares reach the pushed manifest.yaml unchanged",
  async () => {
    const src = await Deno.makeTempDir({ prefix: "rt-src-" });
    const dst = await Deno.makeTempDir({ prefix: "rt-dst-" });
    try {
      const modelsDir = join(src, "extensions", "models");
      await Deno.mkdir(modelsDir, { recursive: true });
      await Deno.writeTextFile(
        join(modelsDir, "echo.ts"),
        'export const model = { type: "@t/e", version: "1.0.0" };',
      );
      const shares = [{
        name: "sbom",
        collect: {
          type: "@testuser/roundtrip",
          method: "collect",
          resource: "sbom",
        },
        maxBytes: 4096,
      }];
      const base: Omit<ExtensionPushPrepareInput, "sourcePlan"> = {
        manifest: makeManifest({ shares }),
        bareImports: [],
        graphDependencies: { packageVersions: {}, unaudited: [] },
        repoDir: src,
        manifestDir: src,
        modelsDir,
        allModelFiles: [join(modelsDir, "echo.ts")],
        modelEntryPoints: [join(modelsDir, "echo.ts")],
        vaultsDir: join(src, "vaults"),
        allVaultFiles: [],
        vaultEntryPoints: [],
        datastoresDir: join(src, "datastores"),
        allDatastoreFiles: [],
        datastoreEntryPoints: [],
        reportsDir: join(src, "reports"),
        allReportFiles: [],
        reportEntryPoints: [],
        webhooksDir: join(src, "webhooks"),
        auditSinksDir: join(src, "auditSinks"),
        eventSourcesDir: join(src, "eventSources"),
        appsDir: src,
        allWebhookFiles: [],
        allAuditSinkFiles: [],
        allEventSourceFiles: [],
        webhookEntryPoints: [],
        auditSinkEntryPoints: [],
        eventSourceEntryPoints: [],
        workflowFiles: [],
        skillDirs: [],
        allSkillFiles: [],
        includeFilePaths: [],
        additionalFilePaths: [],
        binaryFilePaths: [],
        dryRun: true,
        registryChecks: "skip",
      };
      const prepared = await extensionPushPrepare(
        createLibSwampContext(),
        makePrepareDeps(),
        { ...base, sourcePlan: kindDirectorySourcePlan(base) },
      );
      await untarArchiveTo(prepared.archiveBytes, dst);
      const pushed = parseExtensionManifest(
        await Deno.readTextFile(join(dst, "extension", "manifest.yaml")),
      );
      assertEquals(pushed.shares, shares);
    } finally {
      await Deno.remove(src, { recursive: true });
      await Deno.remove(dst, { recursive: true });
    }
  },
);
