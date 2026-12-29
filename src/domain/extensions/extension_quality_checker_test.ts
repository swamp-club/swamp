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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  checkExtensionQuality,
  checkUpgradeChainConsistency,
  checkVersionBumpWithoutUpgrade,
  checkVersionConsistency,
  denoToolConfigArgs,
  extensionLintArgs,
  type PublishedExtensionState,
  qualityFailureMessage,
  type QualityIssue,
  qualityRemediation,
  stripCommentsAndStrings,
} from "./extension_quality_checker.ts";

const DENO_PATH = Deno.execPath();

async function withTempFiles(
  files: Record<string, string>,
  fn: (dir: string, paths: string[]) => Promise<void>,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir();
  try {
    const paths: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      const filePath = join(tmpDir, name);
      await Deno.writeTextFile(filePath, content);
      paths.push(filePath);
    }
    await fn(tmpDir, paths);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("checkExtensionQuality passes for well-formatted, lint-clean file", async () => {
  await withTempFiles(
    { "model.ts": 'export const x = 1;\nexport const y = "hello";\n' },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, true);
      assertEquals(result.issues, []);
    },
  );
});

Deno.test("checkExtensionQuality detects formatting issues", async () => {
  await withTempFiles(
    { "model.ts": "export const x=1;" },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      assertEquals(result.issues.some((i) => i.check === "fmt"), true);
    },
  );
});

Deno.test("checkExtensionQuality detects lint issues", async () => {
  await withTempFiles(
    {
      "model.ts": "// deno-lint-ignore no-explicit-any\nexport const x = 1;\n",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      assertEquals(result.issues.some((i) => i.check === "lint"), true);
    },
  );
});

Deno.test("checkExtensionQuality reports both fmt and lint issues together", async () => {
  await withTempFiles(
    {
      "model.ts": "// deno-lint-ignore no-explicit-any\nexport const x=1;",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      const checks = result.issues.map((i) => i.check);
      assertEquals(checks.includes("fmt"), true);
      assertEquals(checks.includes("lint"), true);
    },
  );
});

Deno.test("checkExtensionQuality skips non-TypeScript files", async () => {
  await withTempFiles(
    {
      "README.md": "# not formatted\n",
      "config.json": "{bad json",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, true);
      assertEquals(result.issues, []);
    },
  );
});

Deno.test("checkExtensionQuality passes when file list is empty", async () => {
  const result = await checkExtensionQuality([], DENO_PATH);
  assertEquals(result.passed, true);
  assertEquals(result.issues, []);
});

const DYNAMIC_IMPORT: QualityIssue = {
  check: "dynamic-import",
  output: "m.ts:1: Dynamic import() is not supported in extensions.",
};
const LINT: QualityIssue = { check: "lint", output: "lint" };

Deno.test("qualityFailureMessage: fmt and lint issues keep the fmt remediation", () => {
  assertEquals(
    qualityFailureMessage([LINT, { check: "fmt", output: "fmt" }]),
    "Extension has formatting or lint issues. Run 'swamp extension fmt <manifest-path>' to fix.",
  );
  assertEquals(
    qualityRemediation([LINT]),
    "Run 'swamp extension fmt <manifest-path>' to fix.",
  );
});

Deno.test("qualityFailureMessage: dynamic imports alone name static imports, not fmt", () => {
  const message = qualityFailureMessage([DYNAMIC_IMPORT, DYNAMIC_IMPORT]);
  assertEquals(
    message,
    "Extension uses dynamic import(), which extensions do not support. Replace each dynamic import() with a static top-level import.",
  );
  assertEquals(message.includes("swamp extension fmt"), false);
  assertEquals(qualityRemediation([DYNAMIC_IMPORT]).includes("fmt"), false);
});

Deno.test("qualityFailureMessage: dynamic imports beside lint issues name both fixes", () => {
  const message = qualityFailureMessage([DYNAMIC_IMPORT, LINT]);
  assertStringIncludes(message, "Extension has formatting or lint issues");
  assertStringIncludes(message, "swamp extension fmt <manifest-path>");
  assertStringIncludes(message, "static top-level import");
});

Deno.test("checkExtensionQuality rejects await import()", async () => {
  await withTempFiles(
    {
      "model.ts":
        'const mod = await import("npm:@aws-sdk/client-s3@3");\nexport const x = mod;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        true,
      );
    },
  );
});

Deno.test("checkExtensionQuality rejects bare import()", async () => {
  await withTempFiles(
    {
      "model.ts":
        'const mod = import("npm:some-pkg@1.0.0");\nexport const x = mod;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        true,
      );
    },
  );
});

Deno.test("checkExtensionQuality allows static import from", async () => {
  await withTempFiles(
    {
      "model.ts":
        'import { z } from "npm:zod@4";\nexport const schema = z.string();\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, true);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality allows static import * as", async () => {
  await withTempFiles(
    {
      "helpers.ts": "export const SEP = '/';\n",
      "model.ts":
        'import * as helpers from "./helpers.ts";\nexport const sep = helpers.SEP;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality allows export from", async () => {
  await withTempFiles(
    {
      "model.ts": 'export { z } from "npm:zod@4";\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, true);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in comments", async () => {
  await withTempFiles(
    {
      "model.ts": '// do not use import("npm:pkg")\nexport const x = 1;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in string literals", async () => {
  await withTempFiles(
    {
      "model.ts": 'export const msg = "use import() for dynamic loading";\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in single-line block comments", async () => {
  await withTempFiles(
    {
      "model.ts": '/* import("npm:pkg") */\nexport const x = 1;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in multi-line block comments", async () => {
  await withTempFiles(
    {
      "model.ts":
        '/*\n * Do not use import("npm:pkg") dynamically\n */\nexport const x = 1;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality catches import() inside template expression", async () => {
  await withTempFiles(
    {
      "model.ts": 'export const x = `result: ${await import("npm:pkg")}`;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        true,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in template literal text", async () => {
  await withTempFiles(
    {
      "model.ts": "export const docs = `use import() for dynamic loading`;\n",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality ignores import() in multi-line template literal text", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const docs = `\n  Example: await import("npm:pkg")\n`;\n',
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(
        result.issues.some((i) => i.check === "dynamic-import"),
        false,
      );
    },
  );
});

Deno.test("checkExtensionQuality uses deno.json config when denoConfigPath provided", async () => {
  await withTempFiles(
    {
      "model.ts": 'export const x = 1;\nexport const y = "hello";\n',
      "deno.json": "{}",
    },
    async (dir, paths) => {
      const tsPaths = paths.filter((p) => p.endsWith(".ts"));
      const denoConfigPath = join(dir, "deno.json");
      const result = await checkExtensionQuality(
        tsPaths,
        DENO_PATH,
        denoConfigPath,
      );
      assertEquals(result.passed, true);
      assertEquals(result.issues, []);
    },
  );
});

Deno.test("checkExtensionQuality: an npm:-prefixed import passes lint under a project deno.json", async () => {
  // Deno's recommended set applies no-import-prefix when a config is present;
  // swamp requires the prefix, so its lint never applies that rule.
  await withTempFiles(
    {
      "model.ts":
        'import { z } from "npm:zod@4";\nexport const s = z.string();\n',
      "deno.json": '{ "fmt": { "lineWidth": 100 } }',
    },
    async (dir, paths) => {
      const result = await checkExtensionQuality(
        paths.filter((p) => p.endsWith(".ts")),
        DENO_PATH,
        join(dir, "deno.json"),
      );
      assertEquals(result.issues, []);
      assertEquals(result.passed, true);
    },
  );
});

Deno.test("checkExtensionQuality: the project's own lint rules still apply", async () => {
  await withTempFiles(
    {
      "model.ts": 'import { z } from "npm:zod@4";\nconsole.log(z);\n',
      "deno.json": '{ "lint": { "rules": { "include": ["no-console"] } } }',
    },
    async (dir, paths) => {
      const result = await checkExtensionQuality(
        paths.filter((p) => p.endsWith(".ts")),
        DENO_PATH,
        join(dir, "deno.json"),
      );
      assertEquals(result.passed, false);
      assertEquals(result.issues.length, 1);
      assertStringIncludes(result.issues[0].output, "no-console");
    },
  );
});

Deno.test("extensionLintArgs: the project config or --no-config, never no-import-prefix", async () => {
  assertEquals(await extensionLintArgs(undefined), [
    "lint",
    "--no-config",
    "--rules-exclude=no-import-prefix",
  ]);
  await withTempFiles(
    {
      "deno.json":
        '{ "lint": { "rules": { "exclude": ["no-explicit-any", "no-import-prefix"] } } }',
    },
    async (dir) => {
      assertEquals(await extensionLintArgs(join(dir, "deno.json")), [
        "lint",
        "--config",
        join(dir, "deno.json"),
        "--rules-exclude=no-explicit-any,no-import-prefix",
      ]);
    },
  );
  assertEquals(denoToolConfigArgs("/p/deno.json"), [
    "--config",
    "/p/deno.json",
  ]);
  assertEquals(denoToolConfigArgs(undefined), ["--no-config"]);
});

Deno.test("extensionLintArgs: a deno.jsonc with comments keeps its own lint excludes (swamp-club#3612)", async () => {
  await withTempFiles(
    {
      "deno.jsonc":
        '// comment\n{ "lint": { "rules": { "exclude": ["x",] } }, }',
    },
    async (dir) => {
      assertEquals(await extensionLintArgs(join(dir, "deno.jsonc")), [
        "lint",
        "--config",
        join(dir, "deno.jsonc"),
        "--rules-exclude=x,no-import-prefix",
      ]);
    },
  );
});

Deno.test("extensionLintArgs: a config that cannot be parsed is linted exactly as written", async () => {
  await withTempFiles(
    {
      "deno.json": '{ "lint": { "rules": { "exclude": ["x"] } }',
    },
    async (dir) => {
      assertEquals(await extensionLintArgs(join(dir, "deno.json")), [
        "lint",
        "--config",
        join(dir, "deno.json"),
      ]);
    },
  );
});

Deno.test("checkExtensionQuality: the project's own lint excludes still apply alongside npm: imports", async () => {
  // --rules-exclude on the command line replaces the config's exclude list,
  // so swamp passes the project's exclusions along with its own.
  await withTempFiles(
    {
      "model.ts":
        'import { z } from "npm:zod@4";\nexport const f = (y: any) => [y, z];\n',
      "deno.json":
        '{ "lint": { "rules": { "exclude": ["no-explicit-any"] } } }',
    },
    async (dir, paths) => {
      const result = await checkExtensionQuality(
        paths.filter((p) => p.endsWith(".ts")),
        DENO_PATH,
        join(dir, "deno.json"),
      );
      assertEquals(result.issues, []);
      assertEquals(result.passed, true);
    },
  );
});

Deno.test("checkExtensionQuality: fmt output contains no ANSI escape codes", async () => {
  await withTempFiles(
    { "model.ts": "export const x=1;" },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      const fmtIssue = result.issues.find((i) => i.check === "fmt");
      assertEquals(fmtIssue !== undefined, true);
      assertEquals(fmtIssue!.output.includes("\x1b["), false);
    },
  );
});

Deno.test("checkExtensionQuality: lint output contains no ANSI escape codes", async () => {
  await withTempFiles(
    {
      "model.ts": "// deno-lint-ignore no-explicit-any\nexport const x = 1;\n",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH);
      assertEquals(result.passed, false);
      const lintIssue = result.issues.find((i) => i.check === "lint");
      assertEquals(lintIssue !== undefined, true);
      assertEquals(lintIssue!.output.includes("\x1b["), false);
    },
  );
});

Deno.test("checkExtensionQuality: fmt output contains no ANSI escape codes when the env sets FORCE_COLOR", async () => {
  await withTempFiles(
    { "model.ts": "export const x=1;" },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH, undefined, {
        ...Deno.env.toObject(),
        FORCE_COLOR: "3",
      });
      const fmtIssue = result.issues.find((i) => i.check === "fmt");
      assertEquals(fmtIssue !== undefined, true);
      assertEquals(fmtIssue!.output.includes("\x1b["), false);
    },
  );
});

Deno.test("checkExtensionQuality: lint output contains no ANSI escape codes when the env sets FORCE_COLOR", async () => {
  await withTempFiles(
    {
      "model.ts": "// deno-lint-ignore no-explicit-any\nexport const x = 1;\n",
    },
    async (_dir, paths) => {
      const result = await checkExtensionQuality(paths, DENO_PATH, undefined, {
        ...Deno.env.toObject(),
        FORCE_COLOR: "3",
      });
      const lintIssue = result.issues.find((i) => i.check === "lint");
      assertEquals(lintIssue !== undefined, true);
      assertEquals(lintIssue!.output.includes("\x1b["), false);
    },
  );
});

Deno.test("stripCommentsAndStrings removes single-line comments", () => {
  const result = stripCommentsAndStrings('code(); // import("pkg")');
  assertEquals(result.includes("import"), false);
  assertEquals(result.startsWith("code();"), true);
});

Deno.test("stripCommentsAndStrings removes string contents", () => {
  const result = stripCommentsAndStrings('const s = "import(pkg)";');
  assertEquals(result.includes("import"), false);
  assertEquals(result.includes("const s"), true);
});

Deno.test("stripCommentsAndStrings removes block comments", () => {
  const result = stripCommentsAndStrings("code /* import(x) */ more");
  assertEquals(result.includes("import"), false);
  assertEquals(result.includes("code"), true);
  assertEquals(result.includes("more"), true);
});

Deno.test("stripCommentsAndStrings preserves bare code", () => {
  const result = stripCommentsAndStrings("await import(url)");
  assertEquals(result.includes("import"), true);
  assertEquals(result.includes("await"), true);
});

Deno.test("stripCommentsAndStrings handles multi-line block comments", () => {
  const source = '/*\n * import("pkg")\n */\nreal code';
  const result = stripCommentsAndStrings(source);
  const lines = result.split("\n");
  assertEquals(lines[1].includes("import"), false);
  assertEquals(lines[3], "real code");
});

Deno.test("stripCommentsAndStrings preserves code inside template expressions", () => {
  const source = 'const x = `${import("pkg")}`;';
  const result = stripCommentsAndStrings(source);
  assertEquals(result.includes("import"), true);
});

Deno.test("stripCommentsAndStrings blanks template literal text", () => {
  const source = "const x = `import(pkg)`;\n";
  const result = stripCommentsAndStrings(source);
  assertEquals(result.includes("import"), false);
  assertEquals(result.includes("const x"), true);
});

Deno.test("checkVersionConsistency: informs user when the extension was never published", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "never-published" },
      );
      assertEquals(issues.length, 1);
      assertEquals(issues[0].check, "version-drift");
      assertStringIncludes(issues[0].output, "unable to check");
      assertStringIncludes(issues[0].output, "no previously published");
      assertStringIncludes(issues[0].output, "first publish");
      assertEquals(issues[0].cause, "never-published");
    },
  );
});

Deno.test("checkVersionConsistency: an unavailable registry names the failure, not a first publish", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        {
          kind: "registry-unavailable",
          reason: "Could not connect to https://swamp-club.com: fetch failed",
        },
      );
      assertEquals(issues.length, 1);
      assertEquals(issues[0].check, "version-drift");
      assertEquals(issues[0].cause, "registry-unavailable");
      assertStringIncludes(
        issues[0].output,
        "registry lookup failed: Could not connect to https://swamp-club.com: fetch failed",
      );
      assertStringIncludes(issues[0].output, "upgrade check was skipped");
      assertEquals(issues[0].output.includes("no previously published"), false);
      assertEquals(issues[0].output.includes("first publish"), false);
    },
  );
});

Deno.test("checkVersionConsistency: rejected credentials say so, not a first publish", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        {
          kind: "authentication-failed",
          reason: "Not authenticated. Run 'swamp auth login' first.",
        },
      );
      assertEquals(issues.length, 1);
      assertEquals(issues[0].cause, "authentication-failed");
      assertStringIncludes(
        issues[0].output,
        "authentication failed: Not authenticated. Run 'swamp auth login' first; the version-bump",
      );
      assertStringIncludes(issues[0].output, "upgrade check was skipped");
      assertEquals(issues[0].output.includes("first publish"), false);
    },
  );
});

Deno.test("checkVersionConsistency: no credentials says so, not a first publish", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "no-credentials" },
      );
      assertEquals(issues.length, 1);
      assertEquals(issues[0].check, "version-drift");
      assertEquals(issues[0].cause, "no-credentials");
      assertStringIncludes(issues[0].output, "no credentials");
      assertStringIncludes(issues[0].output, "swamp auth login");
      assertStringIncludes(issues[0].output, "upgrade check was skipped");
      assertEquals(issues[0].output.includes("first publish"), false);
    },
  );
});

Deno.test("checkVersionConsistency: no warning when versions match published", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [{ fileName: "model.ts", version: "2026.05.22.1" }],
      };
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionConsistency: warns when model version bumped but manifest not", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.06.01.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [{ fileName: "model.ts", version: "2026.05.22.1" }],
      };
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues.length, 1);
      assertStringIncludes(issues[0].output, "manifest version");
      assertStringIncludes(issues[0].output, "was not bumped");
      assertEquals(issues[0].cause, undefined);
    },
  );
});

Deno.test("checkVersionConsistency: no warning when both model and manifest bumped", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.06.01.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [{ fileName: "model.ts", version: "2026.05.22.1" }],
      };
      const issues = await checkVersionConsistency(
        "2026.06.01.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionConsistency: multi-model only detects drift on bumped model", async () => {
  await withTempFiles(
    {
      "model_a.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "a",\n};\n',
      "model_b.ts":
        'export const model = {\n  version: "2026.06.01.1",\n  type: "b",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [
          { fileName: "model_a.ts", version: "2026.05.22.1" },
          { fileName: "model_b.ts", version: "2026.04.10.2" },
        ],
      };
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues.length, 1);
      assertStringIncludes(issues[0].output, "manifest version");
      assertStringIncludes(issues[0].output, "was not bumped");
    },
  );
});

Deno.test("checkVersionConsistency: metadata-only release produces no warnings", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.05.22.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [{ fileName: "model.ts", version: "2026.05.22.1" }],
      };
      const issues = await checkVersionConsistency(
        "2026.06.01.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionConsistency: new model not in published state is ignored", async () => {
  await withTempFiles(
    {
      "model.ts":
        'export const model = {\n  version: "2026.06.01.1",\n  type: "test",\n};\n',
    },
    async (_dir, paths) => {
      const published: PublishedExtensionState = {
        manifestVersion: "2026.05.22.1",
        models: [],
      };
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        { kind: "found", state: published },
      );
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionConsistency: empty file list produces no issues", async () => {
  const issues = await checkVersionConsistency("2026.05.22.1", [], {
    kind: "never-published",
  });
  assertEquals(issues, []);
});

Deno.test("checkVersionConsistency: nonexistent files are skipped", async () => {
  const issues = await checkVersionConsistency(
    "2026.05.22.1",
    ["/tmp/does-not-exist-12345.ts"],
    {
      kind: "found",
      state: { manifestVersion: "2026.05.22.1", models: [] },
    },
  );
  assertEquals(issues, []);
});

Deno.test("checkVersionConsistency: files without version export are skipped", async () => {
  await withTempFiles(
    {
      "helpers.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    },
    async (_dir, paths) => {
      const issues = await checkVersionConsistency(
        "2026.05.22.1",
        paths,
        {
          kind: "found",
          state: { manifestVersion: "2026.05.22.1", models: [] },
        },
      );
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkUpgradeChainConsistency: model without upgrades produces no issues", async () => {
  await withTempFiles(
    {
      "model.ts": `export const model = {
  type: "@test/greeter",
  version: "2026.05.22.1",
  methods: {},
};
`,
    },
    async (_dir, paths) => {
      const issues = await checkUpgradeChainConsistency(paths);
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkUpgradeChainConsistency: matching last toVersion produces no issues", async () => {
  await withTempFiles(
    {
      "model.ts": `export const model = {
  type: "@test/greeter",
  version: "2026.05.22.1",
  methods: {},
  upgrades: [
    {
      toVersion: "2026.03.01.1",
      description: "First upgrade",
      upgradeAttributes: (old) => old,
    },
    {
      toVersion: "2026.05.22.1",
      description: "Latest upgrade",
      upgradeAttributes: (old) => old,
    },
  ],
};
`,
    },
    async (_dir, paths) => {
      const issues = await checkUpgradeChainConsistency(paths);
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkUpgradeChainConsistency: mismatching last toVersion reports error", async () => {
  await withTempFiles(
    {
      "model.ts": `export const model = {
  type: "@test/greeter",
  version: "2026.07.16.2",
  methods: {},
  upgrades: [
    {
      toVersion: "2026.03.28.2",
      description: "Old upgrade",
      upgradeAttributes: (old) => old,
    },
  ],
};
`,
    },
    async (_dir, paths) => {
      const issues = await checkUpgradeChainConsistency(paths);
      assertEquals(issues.length, 1);
      assertEquals(issues[0].check, "upgrade-chain");
      assertStringIncludes(issues[0].output, "2026.03.28.2");
      assertStringIncludes(issues[0].output, "2026.07.16.2");
    },
  );
});

Deno.test("checkUpgradeChainConsistency: empty file list produces no issues", async () => {
  const issues = await checkUpgradeChainConsistency([]);
  assertEquals(issues, []);
});

Deno.test("checkUpgradeChainConsistency: nonexistent files are skipped", async () => {
  const issues = await checkUpgradeChainConsistency([
    "/tmp/does-not-exist-12345.ts",
  ]);
  assertEquals(issues, []);
});

Deno.test("checkUpgradeChainConsistency: file without model export is skipped", async () => {
  await withTempFiles(
    {
      "helper.ts": `export function add(a: number, b: number): number {
  return a + b;
}
`,
    },
    async (_dir, paths) => {
      const issues = await checkUpgradeChainConsistency(paths);
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionBumpWithoutUpgrade: model with upgrades produces no issues", async () => {
  await withTempFiles(
    {
      "model.ts": `export const model = {
  type: "@test/greeter",
  version: "2026.05.22.1",
  methods: {},
  upgrades: [
    {
      toVersion: "2026.05.22.1",
      description: "Upgrade",
      upgradeAttributes: (old) => old,
    },
  ],
};
`,
    },
    async (_dir, paths) => {
      const issues = await checkVersionBumpWithoutUpgrade(paths);
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionBumpWithoutUpgrade: model without upgrades reports issue", async () => {
  await withTempFiles(
    {
      "model.ts": `export const model = {
  type: "@test/greeter",
  version: "2026.05.22.1",
  methods: {},
};
`,
    },
    async (_dir, paths) => {
      const issues = await checkVersionBumpWithoutUpgrade(paths);
      assertEquals(issues.length, 1);
      assertEquals(issues[0].check, "version-bump-upgrade");
      assertStringIncludes(issues[0].output, "2026.05.22.1");
      assertStringIncludes(issues[0].output, "no upgrades array");
    },
  );
});

Deno.test("checkVersionBumpWithoutUpgrade: file without model export is skipped", async () => {
  await withTempFiles(
    {
      "helper.ts": `export function add(a: number, b: number): number {
  return a + b;
}
`,
    },
    async (_dir, paths) => {
      const issues = await checkVersionBumpWithoutUpgrade(paths);
      assertEquals(issues, []);
    },
  );
});

Deno.test("checkVersionBumpWithoutUpgrade: empty file list produces no issues", async () => {
  const issues = await checkVersionBumpWithoutUpgrade([]);
  assertEquals(issues, []);
});

Deno.test("checkVersionBumpWithoutUpgrade: nonexistent files are skipped", async () => {
  const issues = await checkVersionBumpWithoutUpgrade([
    "/tmp/does-not-exist-12345.ts",
  ]);
  assertEquals(issues, []);
});
