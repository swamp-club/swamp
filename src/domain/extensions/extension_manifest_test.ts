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

import { assertEquals, assertThrows } from "@std/assert";
import { assertStringIncludes } from "@std/assert/string-includes";
import {
  extensionDependencyName,
  isSafeRelativePath,
  MAX_LABELS,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_LIST_ENTRIES,
  MAX_REPORTED_MANIFEST_ISSUES,
  parseExtensionManifest,
  resolvePublishVisibility,
} from "./extension_manifest.ts";

Deno.test("parseExtensionManifest: visibility is optional and accepts public or private", () => {
  const base = {
    manifestVersion: 1,
    name: "@myuser/private-ext",
    version: "2026.09.16.1",
    models: ["model.ts"],
  };
  assertEquals(
    parseExtensionManifest(JSON.stringify(base)).visibility,
    undefined,
  );
  for (const visibility of ["public", "private"] as const) {
    assertEquals(
      parseExtensionManifest(JSON.stringify({ ...base, visibility }))
        .visibility,
      visibility,
    );
  }
  for (const visibility of ["internal", "", "PRIVATE", null, true, 0, {}, []]) {
    assertThrows(
      () => parseExtensionManifest(JSON.stringify({ ...base, visibility })),
      Error,
      "visibility",
    );
  }
});

Deno.test("parseExtensionManifest: license is optional, trimmed, and not checked against SPDX", () => {
  const base = {
    manifestVersion: 1,
    name: "@myuser/licensed-ext",
    version: "2026.10.12.1",
    models: ["model.ts"],
  };
  assertEquals(
    parseExtensionManifest(JSON.stringify(base)).license,
    undefined,
  );
  assertEquals(
    parseExtensionManifest(JSON.stringify({ ...base, license: " MIT " }))
      .license,
    "MIT",
  );
  // Reading a manifest never depends on the vendored SPDX lists; the
  // license gate in quality and push judges the expression.
  assertEquals(
    parseExtensionManifest(
      JSON.stringify({ ...base, license: "Some-Future-License-9.0" }),
    ).license,
    "Some-Future-License-9.0",
  );
  for (const license of ["", "   ", 7, true, [], {}]) {
    assertThrows(
      () => parseExtensionManifest(JSON.stringify({ ...base, license })),
      Error,
      "license",
    );
  }
});

Deno.test("resolvePublishVisibility: CLI then manifest then registry default", () => {
  assertEquals(resolvePublishVisibility(undefined), undefined);
  assertEquals(resolvePublishVisibility("private"), "private");
  assertEquals(resolvePublishVisibility(undefined, "private"), "private");
  assertEquals(resolvePublishVisibility("private", "private"), "private");
  assertEquals(resolvePublishVisibility("public"), "public");
  assertEquals(resolvePublishVisibility(undefined, "public"), "public");
  assertEquals(resolvePublishVisibility("private", "public"), "public");
  assertEquals(resolvePublishVisibility("public", "private"), "private");
  assertEquals(resolvePublishVisibility("public", "public"), "public");
  for (const invalid of ["internal", "", "PRIVATE", null, true, 0, {}, []]) {
    assertThrows(
      () => resolvePublishVisibility(undefined, invalid),
      Error,
      "visibility",
    );
    assertThrows(
      () => resolvePublishVisibility("private", invalid),
      Error,
      "visibility",
    );
    assertThrows(() => resolvePublishVisibility(invalid), Error, "visibility");
  }
});

Deno.test("parseExtensionManifest parses valid manifest with models", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
description: "My extension"
models:
  - deploy_model.ts
dependencies:
  - "@other/dep"
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.manifestVersion, 1);
  assertEquals(manifest.name, "@myuser/myext");
  assertEquals(manifest.version, "2026.02.26.1");
  assertEquals(manifest.description, "My extension");
  assertEquals(manifest.models, ["deploy_model.ts"]);
  assertEquals(manifest.workflows, []);
  assertEquals(manifest.additionalFiles, []);
  assertEquals(manifest.dependencies, ["@other/dep"]);
});

Deno.test("parseExtensionManifest parses valid manifest with workflows", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
workflows:
  - deploy.yaml
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.workflows, ["deploy.yaml"]);
  assertEquals(manifest.models, []);
});

Deno.test("parseExtensionManifest parses valid manifest with additionalFiles", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
additionalFiles:
  - README.md
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.additionalFiles, ["README.md"]);
});

Deno.test("parseExtensionManifest parses valid manifest with binaries", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
binaries:
  - bin/mudroom
  - bin/helper.sh
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.binaries, ["bin/mudroom", "bin/helper.sh"]);
});

Deno.test("parseExtensionManifest defaults binaries to empty array", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.binaries, []);
});

Deno.test("parseExtensionManifest rejects missing manifestVersion", () => {
  const yaml = `
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "missing 'manifestVersion'",
  );
});

Deno.test("parseExtensionManifest rejects unsupported manifestVersion", () => {
  const yaml = `
manifestVersion: 99
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "Unsupported manifest version: 99",
  );
});

Deno.test("parseExtensionManifest rejects unscoped name", () => {
  const yaml = `
manifestVersion: 1
name: "myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "must be scoped",
  );
});

Deno.test("parseExtensionManifest accepts reserved collective @swamp", () => {
  const yaml = `
manifestVersion: 1
name: "@swamp/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.name, "@swamp/myext");
});

Deno.test("parseExtensionManifest accepts reserved collective @si", () => {
  const yaml = `
manifestVersion: 1
name: "@si/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.name, "@si/myext");
});

Deno.test("parseExtensionManifest accepts multi-segment name", () => {
  const yaml = `
manifestVersion: 1
name: "@swamp/aws/ec2"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.name, "@swamp/aws/ec2");
});

Deno.test("parseExtensionManifest accepts deeply nested multi-segment name", () => {
  const yaml = `
manifestVersion: 1
name: "@swamp/aws/accessanalyzer/analyzer"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.name, "@swamp/aws/accessanalyzer/analyzer");
});

Deno.test("parseExtensionManifest rejects invalid CalVer version", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "1.0.0"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "CalVer",
  );
});

Deno.test("parseExtensionManifest parses valid manifest with vaults", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
vaults:
  - custom_vault.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.vaults, ["custom_vault.ts"]);
  assertEquals(manifest.models, []);
  assertEquals(manifest.workflows, []);
});

Deno.test("parseExtensionManifest rejects no models, workflows, vaults, datastores, or skills", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "at least one behavior, workflow, vault, datastore, report, webhook, audit sink, event source, skill, or app",
  );
});

Deno.test("parseExtensionManifest accepts a manifest with only event sources, and rejects unsafe paths in it", () => {
  const manifest = (path: string) =>
    parseExtensionManifest(`
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
eventSources:
  - ${path}
`);
  assertEquals(manifest("kafka.ts").eventSources, ["kafka.ts"]);
  assertThrows(() => manifest("../kafka.ts"));
});

Deno.test("parseExtensionManifest accepts webhook-only manifest", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
webhooks:
  - telegram.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.webhooks, ["telegram.ts"]);
  assertEquals(manifest.models, []);
});

Deno.test("parseExtensionManifest rejects unsafe webhook paths", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
webhooks:
  - ../escape.ts
`;
  assertThrows(() => parseExtensionManifest(yaml));
});

Deno.test("parseExtensionManifest rejects dependencies without slash", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
dependencies:
  - "nodep"
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "must include a slash",
  );
});

Deno.test("parseExtensionManifest rejects non-object YAML", () => {
  const yaml = `"just a string"`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "must be a YAML object",
  );
});

Deno.test("parseExtensionManifest parses valid manifest with platforms", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
platforms:
  - darwin-aarch64
  - linux-x86_64
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.platforms, ["darwin-aarch64", "linux-x86_64"]);
});

Deno.test("parseExtensionManifest parses valid manifest with labels", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
labels:
  - aws
  - kubernetes
  - security
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.labels, ["aws", "kubernetes", "security"]);
});

Deno.test("parseExtensionManifest: refuses a manifest over MAX_MANIFEST_BYTES before parsing it", () => {
  // Not YAML at all, so the refusal can only come from the size check.
  const yaml = `manifestVersion: 1\n${"{".repeat(MAX_MANIFEST_BYTES)}`;
  assertThrows(
    () => parseExtensionManifest(yaml),
    Error,
    "Extension manifest is larger than 1 MiB.",
  );
});

Deno.test("parseExtensionManifest: counts multi-byte characters toward MAX_MANIFEST_BYTES", () => {
  const description = "é".repeat(MAX_MANIFEST_BYTES / 2);
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
description: "${description}"
models:
  - foo.ts
`;
  assertThrows(
    () => parseExtensionManifest(yaml),
    Error,
    "larger than",
  );
});

Deno.test("parseExtensionManifest: refuses a list over MAX_MANIFEST_LIST_ENTRIES with one issue", () => {
  const entries = Array.from(
    { length: MAX_MANIFEST_LIST_ENTRIES + 1 },
    () => "  - ../escape.ts",
  );
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
${entries.join("\n")}
`;
  const error = assertThrows(() => parseExtensionManifest(yaml), Error);
  assertEquals(
    error.message,
    `Invalid extension manifest:\n  - models: Too many models (max ${MAX_MANIFEST_LIST_ENTRIES})`,
  );
});

Deno.test("parseExtensionManifest: accepts a list of exactly MAX_MANIFEST_LIST_ENTRIES", () => {
  const entries = Array.from(
    { length: MAX_MANIFEST_LIST_ENTRIES },
    (_, i) => `  - models/m${i}.ts`,
  );
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
${entries.join("\n")}
`;
  assertEquals(
    parseExtensionManifest(yaml).models.length,
    MAX_MANIFEST_LIST_ENTRIES,
  );
});

Deno.test("parseExtensionManifest: lists at most MAX_REPORTED_MANIFEST_ISSUES issues, then a count", () => {
  const entries = Array.from({ length: 50 }, () => "  - ../escape.ts");
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
${entries.join("\n")}
`;
  const error = assertThrows(() => parseExtensionManifest(yaml), Error);
  const lines = error.message.split("\n").slice(1);
  assertEquals(lines.length, MAX_REPORTED_MANIFEST_ISSUES + 1);
  assertEquals(
    lines.at(-1),
    `  - and ${50 - MAX_REPORTED_MANIFEST_ISSUES} more`,
  );
});

Deno.test("parseExtensionManifest accepts manifest with exactly MAX_LABELS labels", () => {
  const labels = Array.from({ length: MAX_LABELS }, (_, i) => `label-${i}`);
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
labels:
${labels.map((l) => `  - ${l}`).join("\n")}
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.labels.length, MAX_LABELS);
});

Deno.test("parseExtensionManifest rejects manifest with more than MAX_LABELS labels", () => {
  const labels = Array.from({ length: MAX_LABELS + 1 }, (_, i) => `label-${i}`);
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
labels:
${labels.map((l) => `  - ${l}`).join("\n")}
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(String(error), "Too many labels");
});

Deno.test("parseExtensionManifest parses valid manifest with repository", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
description: "My extension"
repository: "https://github.com/myuser/swamp-myext"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(
    manifest.repository,
    "https://github.com/myuser/swamp-myext",
  );
});

Deno.test("parseExtensionManifest rejects invalid repository URL", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
repository: "not-a-url"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "Invalid");
});

Deno.test("parseExtensionManifest parses valid manifest with releaseNotes", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
releaseNotes: "Fixed a critical bug in the deploy step"
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(
    manifest.releaseNotes,
    "Fixed a critical bug in the deploy step",
  );
});

Deno.test("parseExtensionManifest defaults optional fields", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.description, undefined);
  assertEquals(manifest.repository, undefined);
  assertEquals(manifest.releaseNotes, undefined);
  assertEquals(manifest.workflows, []);
  assertEquals(manifest.vaults, []);
  assertEquals(manifest.additionalFiles, []);
  assertEquals(manifest.platforms, []);
  assertEquals(manifest.labels, []);
  assertEquals(manifest.dependencies, []);
});

Deno.test("isSafeRelativePath: accepts simple filename", () => {
  assertEquals(isSafeRelativePath("foo.ts"), true);
});

Deno.test("isSafeRelativePath: accepts nested relative path", () => {
  assertEquals(isSafeRelativePath("aws/ec2/instance.ts"), true);
});

Deno.test("isSafeRelativePath: rejects path with .. component", () => {
  assertEquals(isSafeRelativePath("../foo.ts"), false);
});

Deno.test("isSafeRelativePath: rejects path with multiple .. components", () => {
  assertEquals(isSafeRelativePath("../../workflows/foo.yaml"), false);
});

Deno.test("isSafeRelativePath: rejects path with .. in middle", () => {
  assertEquals(isSafeRelativePath("foo/../bar.ts"), false);
});

Deno.test("isSafeRelativePath: rejects absolute path", () => {
  assertEquals(isSafeRelativePath("/etc/passwd"), false);
});

Deno.test("isSafeRelativePath: rejects backslash path traversal", () => {
  assertEquals(isSafeRelativePath("..\\foo.ts"), false);
});

Deno.test("parseExtensionManifest rejects path traversal in models", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - ../../other/model.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "must not contain '..'");
});

Deno.test("parseExtensionManifest rejects path traversal in workflows", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
workflows:
  - ../../workflows/deploy.yaml
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "must not contain '..'");
});

Deno.test("parseExtensionManifest rejects absolute path in models", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - /etc/passwd
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "must not contain '..'");
});

Deno.test("parseExtensionManifest rejects path traversal in additionalFiles", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
additionalFiles:
  - ../../../secrets.txt
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "must not contain '..'");
});

Deno.test("parseExtensionManifest rejects path traversal in include", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
include:
  - ../helpers.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "must not contain '..'");
});

Deno.test("parseExtensionManifest accepts valid nested paths in models", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - aws/ec2/instance.ts
  - deploy_model.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.models, ["aws/ec2/instance.ts", "deploy_model.ts"]);
});

Deno.test("parseExtensionManifest defaults paths.base to typedDir", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.paths.base, "typedDir");
});

Deno.test("parseExtensionManifest accepts paths.base = manifest", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
paths:
  base: manifest
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.paths.base, "manifest");
});

Deno.test("parseExtensionManifest accepts paths.base = typedDir explicitly", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
paths:
  base: typedDir
models:
  - foo.ts
`;
  const manifest = parseExtensionManifest(yaml);
  assertEquals(manifest.paths.base, "typedDir");
});

Deno.test("parseExtensionManifest rejects unknown paths.base value", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
paths:
  base: manifestDir
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "paths.base");
});

Deno.test("parseExtensionManifest rejects unknown key inside paths", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
paths:
  base: manifest
  extra: nope
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes((error as Error).message, "paths");
});

Deno.test("parseExtensionManifest: rejects repository URL with control characters", () => {
  const yaml = `
manifestVersion: 1
name: "@myuser/myext"
version: "2026.02.26.1"
repository: "https://github.com/f\tveronezzi/repo"
models:
  - foo.ts
`;
  const error = assertThrows(() => parseExtensionManifest(yaml));
  assertStringIncludes(
    (error as Error).message,
    "control characters",
  );
});

Deno.test("extensionDependencyName: drops a pinned version", () => {
  assertEquals(
    extensionDependencyName("@swamp/typesafe-ai@2026.10.13.1"),
    "@swamp/typesafe-ai",
  );
  assertEquals(
    extensionDependencyName("@other/aws/ec2@2026.01.01.1"),
    "@other/aws/ec2",
  );
});

Deno.test("extensionDependencyName: returns a bare name unchanged", () => {
  assertEquals(
    extensionDependencyName("@swamp/typesafe-ai"),
    "@swamp/typesafe-ai",
  );
});

Deno.test("parseExtensionManifest: minSwampVersion is optional (missing, null, empty or blank) and accepts a release version", () => {
  const base = {
    manifestVersion: 1,
    name: "@myuser/min-ext",
    version: "2026.12.11.1",
    models: ["model.ts"],
  };
  const without = parseExtensionManifest(JSON.stringify(base));
  assertEquals("minSwampVersion" in without, false);
  for (const minSwampVersion of [null, "", "  "]) {
    assertEquals(
      parseExtensionManifest(JSON.stringify({ ...base, minSwampVersion })),
      without,
      JSON.stringify(minSwampVersion),
    );
  }
  assertEquals(
    parseExtensionManifest(
      'manifestVersion: 1\nname: "@myuser/min-ext"\nversion: "2026.12.11.1"\nminSwampVersion: 20261211.120000.0\nmodels:\n  - model.ts\n',
    ).minSwampVersion,
    "20261211.120000.0",
  );
  for (
    const minSwampVersion of [
      "20261211.120000.0-sha.abc12345",
      "2026.12.11.1",
      "latest",
      20261211,
      true,
      [],
    ]
  ) {
    assertThrows(
      () =>
        parseExtensionManifest(JSON.stringify({ ...base, minSwampVersion })),
      Error,
      "minSwampVersion",
    );
  }
});

Deno.test("parseExtensionManifest: shares are optional and parsed with their collect method and cap", () => {
  const base = {
    manifestVersion: 1,
    name: "@swamp/instance-sbom",
    version: "2026.12.18.1",
    models: ["sbom.ts"],
  };
  assertEquals(parseExtensionManifest(JSON.stringify(base)).shares, undefined);
  const collect = {
    type: "@swamp/instance-sbom",
    method: "collect",
    resource: "sbom",
  };
  const parsed = parseExtensionManifest(JSON.stringify({
    ...base,
    shares: [
      { name: "sbom", collect },
      {
        name: "lite",
        collect: { ...collect, resource: "lite" },
        maxBytes: 1024,
      },
    ],
  }));
  assertEquals(parsed.shares, [
    { name: "sbom", collect },
    { name: "lite", collect: { ...collect, resource: "lite" }, maxBytes: 1024 },
  ]);
});

Deno.test("parseExtensionManifest: refuses a share with a bad name, collect field, cap or a duplicate", () => {
  const base = {
    manifestVersion: 1,
    name: "@swamp/instance-sbom",
    version: "2026.12.18.1",
    models: ["sbom.ts"],
  };
  const collect = {
    type: "@swamp/instance-sbom",
    method: "collect",
    resource: "sbom",
  };
  const refused = [
    [{ name: "SBOM", collect }],
    [{ name: "sbom", collect: { ...collect, type: " " } }],
    [{ name: "sbom", collect: { ...collect, method: "../x" } }],
    [{ name: "sbom", collect: { ...collect, method: "" } }],
    [{ name: "sbom", collect: { ...collect, resource: "a/b" } }],
    [{ name: "sbom", collect: { type: collect.type, method: "collect" } }],
    [{ name: "sbom", collect, maxBytes: 0 }],
    [{ name: "sbom", collect, maxBytes: 32 * 1024 * 1024 + 1 }],
    [{ name: "sbom", collect }, { name: "sbom", collect }],
    [{ name: "sbom" }],
    [{
      name: "sbom",
      data: { type: "@swamp/instance-sbom", dataName: "sbom" },
    }],
    [{ name: "sbom", collect: { ...collect, type: "@acme/other" } }],
    [{ name: "sbom", collect: { ...collect, type: "swamp/server-token" } }],
  ];
  for (const shares of refused) {
    assertThrows(
      () => parseExtensionManifest(JSON.stringify({ ...base, shares })),
      Error,
      "shares",
    );
  }
});
