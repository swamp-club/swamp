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
  ConflictError,
  dependencyConflictConfirmer,
  detectConflicts,
  type InstallContext,
  type InstallResult,
  LockfileRepository,
  parseExtensionRef,
  pullExtension,
} from "./extension_pull.ts";
import { ExtensionReplacement } from "../../domain/extensions/extension_replacement.ts";
import {
  getSwampLogger,
  initializeLogging,
} from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import type { UpstreamExtensionEntry } from "../../infrastructure/persistence/upstream_extensions.ts";
import { UserError } from "../../domain/errors.ts";
import { createMissingLookup } from "../../libswamp/extensions/pull.ts";
import { join } from "@std/path";

await initializeLogging({});

Deno.test("parseExtensionRef parses name without version", () => {
  const ref = parseExtensionRef("@myorg/my-ext");
  assertEquals(ref.name, "@myorg/my-ext");
  assertEquals(ref.version, null);
});

Deno.test("parseExtensionRef parses name with version", () => {
  const ref = parseExtensionRef("@myorg/my-ext@2026.02.26.1");
  assertEquals(ref.name, "@myorg/my-ext");
  assertEquals(ref.version, "2026.02.26.1");
});

Deno.test("parseExtensionRef throws on name without @ prefix", () => {
  const error = assertThrows(
    () => parseExtensionRef("invalid-name"),
    UserError,
  );
  assertStringIncludes(error.message, "must start with");
});

Deno.test("parseExtensionRef throws on empty version after @", () => {
  const error = assertThrows(
    () => parseExtensionRef("@myorg/my-ext@"),
    UserError,
  );
  assertStringIncludes(error.message, "Version cannot be empty");
});

Deno.test("LockfileRepository.writeEntry persists files array", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    const files = [
      "extensions/models/foo/bar.yaml",
      "extensions/models/foo/baz.ts",
    ];
    const repo = await LockfileRepository.create(lockfilePath);
    await repo.writeEntry("@test/ext", "1.0.0", files);

    const content = await Deno.readTextFile(lockfilePath);
    const data = JSON.parse(content) as Record<string, UpstreamExtensionEntry>;

    assertEquals(data["@test/ext"].version, "1.0.0");
    assertEquals(data["@test/ext"].files, files);
    assertEquals(typeof data["@test/ext"].pulledAt, "string");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("LockfileRepository.writeEntry preserves existing entries", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    const repoFirst = await LockfileRepository.create(lockfilePath);
    await repoFirst.writeEntry("@test/first", "1.0.0", ["a.yaml"]);
    // Sibling instance simulates a second process; re-reads disk under
    // lock so the merged write picks up the prior entry.
    const repoSecond = await LockfileRepository.create(lockfilePath);
    await repoSecond.writeEntry("@test/second", "2.0.0", ["b.yaml"]);

    const content = await Deno.readTextFile(lockfilePath);
    const data = JSON.parse(content) as Record<string, UpstreamExtensionEntry>;

    assertEquals(data["@test/first"].version, "1.0.0");
    assertEquals(data["@test/first"].files, ["a.yaml"]);
    assertEquals(data["@test/second"].version, "2.0.0");
    assertEquals(data["@test/second"].files, ["b.yaml"]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("LockfileRepository.writeEntry handles empty files array", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(lockfilePath);
    await repo.writeEntry("@test/empty", "1.0.0", []);

    const content = await Deno.readTextFile(lockfilePath);
    const data = JSON.parse(content) as Record<string, UpstreamExtensionEntry>;

    assertEquals(data["@test/empty"].files, []);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("detectConflicts uses nested path for bundles, not basename", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const extractDir = join(tmpDir, "extract");
    const bundleSubdir = join(extractDir, "bundles", "k8s");
    await Deno.mkdir(bundleSubdir, { recursive: true });
    await Deno.writeTextFile(join(bundleSubdir, "netpol.js"), "// bundle");

    const repoDir = join(tmpDir, "repo");
    const bundlesDir = join(repoDir, ".swamp", "bundles");
    const nestedBundleDir = join(bundlesDir, "k8s");
    await Deno.mkdir(nestedBundleDir, { recursive: true });
    await Deno.writeTextFile(join(nestedBundleDir, "netpol.js"), "// existing");

    const modelsDir = join(repoDir, "extensions", "models");
    const workflowsDir = join(repoDir, "workflows");
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.mkdir(workflowsDir, { recursive: true });

    const conflicts = await detectConflicts(
      extractDir,
      modelsDir,
      workflowsDir,
      bundlesDir,
      repoDir,
    );

    // the conflict is detected at the nested path, not the flat basename, in
    // the lockfile's `/` form on every OS
    assertEquals(conflicts, [".swamp/bundles/k8s/netpol.js"]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

const REPLACEMENT = ExtensionReplacement.create({
  name: "@test/ext",
  current: {
    version: "2026.09.23.1",
    channel: "stable",
    publishedChannel: "stable",
  },
  incoming: {
    version: "2026.10.01.1",
    channel: "stable",
    publishedChannel: "beta",
  },
});
const HEADLINE =
  "@test/ext: installed 2026.09.23.1 (stable) -> incoming 2026.10.01.1 (beta, following stable)";

function stubResult(): InstallResult {
  return {
    name: "@test/ext",
    version: "2026.10.01.1",
    description: undefined,
    extractedFiles: [],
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
    createdPaths: [],
  };
}

const DEPENDENCY_REPLACEMENT = ExtensionReplacement.create({
  name: "@test/dep",
  current: {
    version: "2026.09.23.1",
    channel: "stable",
    publishedChannel: "stable",
  },
  incoming: {
    version: "2026.10.01.1",
    channel: "stable",
    publishedChannel: "stable",
  },
});

const DEPENDENCY_HEADLINE =
  "@test/dep: installed 2026.09.23.1 (stable) -> incoming 2026.10.01.1 (stable)";

async function pullWithConflict(answer: boolean, options: {
  /** the dependency upgrade meets existing files */
  dependencyConflict?: boolean;
  outputMode?: "log" | "json";
  force?: boolean;
} = {}): Promise<{
  out: string;
  result: InstallResult | undefined;
  installs: boolean[];
  asked: { question: string; details: string[] }[];
  upgrades: string[];
  /** the force the dependency upgrader was built with */
  dependencyForce: boolean | undefined;
  dependencyAnswers: boolean[];
}> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_pull_prompt_" });
  const installs: boolean[] = [];
  const asked: { question: string; details: string[] }[] = [];
  const upgrades: string[] = [];
  let dependencyForce: boolean | undefined;
  const dependencyAnswers: boolean[] = [];
  const lines: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn };
  const capture = (...args: unknown[]) =>
    lines.push(args.map(String).join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  let result: InstallResult | undefined;
  try {
    result = await pullExtension({ name: "@test/ext", version: null }, {
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unused")),
      getChecksum: () => Promise.resolve(null),
      logger: getSwampLogger(["extension", "pull"]),
      lockfileRepository: await LockfileRepository.create(
        join(dir, "upstream_extensions.json"),
      ),
      skillsDirs: [],
      repoDir: dir,
      force: options.force ?? false,
      outputMode: options.outputMode ?? "log",
      installPolicy: null,
      findMissing: undefined,
      alreadyPulled: new Set(),
      depth: 0,
      confirm: (question, details) => {
        asked.push({ question, details });
        return Promise.resolve(answer);
      },
      buildDependencyUpgrader: (hooks) => {
        dependencyForce = hooks.force;
        return Promise.resolve(async (pulled) => {
          upgrades.push(pulled.name);
          if (options.dependencyConflict) {
            dependencyAnswers.push(
              await hooks.confirmConflict(
                new ConflictError(["dep.ts"], [], DEPENDENCY_REPLACEMENT),
              ),
            );
          }
          return { updates: [], results: [] };
        });
      },
      installExtensionFn: (_ref, c: InstallContext) => {
        installs.push(c.force);
        if (!c.force) {
          return Promise.reject(
            new ConflictError(["a.ts"], [], REPLACEMENT),
          );
        }
        c.onReplacing?.(REPLACEMENT);
        c.onUnoptedPrerelease?.({
          name: "@test/ext",
          version: "2026.10.01.1",
          publishedChannel: "beta",
          parent: null,
        });
        return Promise.resolve(stubResult());
      },
    });
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
  return {
    out: lines.join("\n"),
    result,
    installs,
    asked,
    upgrades,
    dependencyForce,
    dependencyAnswers,
  };
}

Deno.test("pullExtension: a dependency upgrade that would overwrite files asks on its own, after the parent's confirmed retry", async () => {
  const { out, asked, dependencyForce, dependencyAnswers } =
    await pullWithConflict(true, { dependencyConflict: true });
  assertEquals(dependencyForce, false);
  assertEquals(dependencyAnswers, [true]);
  assertEquals(asked.length, 2);
  assertEquals(asked[1], {
    question: "Overwrite existing files?",
    details: [
      "  y = replace 2026.09.23.1 (stable) with 2026.10.01.1 (stable)",
      "  N = keep this dependency as it is installed",
    ],
  });
  assertEquals(out.split(DEPENDENCY_HEADLINE).length - 1, 1);
});

Deno.test("pullExtension: --force reaches the dependency upgrader, and JSON mode never asks about a dependency", async () => {
  const { installs, asked, dependencyForce, dependencyAnswers } =
    await pullWithConflict(true, {
      dependencyConflict: true,
      outputMode: "json",
      force: true,
    });
  assertEquals(installs, [true]);
  assertEquals(dependencyForce, true);
  assertEquals(dependencyAnswers, [false]);
  assertEquals(asked, []);
});

Deno.test("pullExtension: the overwrite prompt states the replacement once, then what y and N do", async () => {
  const { out, result, installs, asked } = await pullWithConflict(true);
  assertEquals(installs, [false, true]);
  assertEquals(result, stubResult());
  assertEquals(out.split(HEADLINE).length - 1, 1);
  assertEquals(asked, [{
    question: "Overwrite existing files?",
    details: [
      "  y = replace 2026.09.23.1 (stable) with 2026.10.01.1 (beta)",
      "  N = exit; nothing is changed",
    ],
  }]);
  assertStringIncludes(
    out,
    "@test/ext@2026.10.01.1 is a beta release, and --channel was not passed",
  );
});

Deno.test("pullExtension: dependencies are upgraded once, after the confirmed retry installs", async () => {
  assertEquals((await pullWithConflict(true)).upgrades, ["@test/ext"]);
  assertEquals((await pullWithConflict(false)).upgrades, []);
});

Deno.test("pullExtension: answering N cancels without installing", async () => {
  const { out, result, installs } = await pullWithConflict(false);
  assertEquals(installs, [false]);
  assertEquals(result, undefined);
  assertStringIncludes(out, HEADLINE);
  assertStringIncludes(out, "Pull cancelled.");
});

Deno.test("pullExtension: a dependency's conflict states each replacement once across the retry", async () => {
  const depReplacement = ExtensionReplacement.create({
    name: "@test/dep",
    current: null,
    incoming: {
      version: "2026.10.01.1",
      channel: "stable",
      publishedChannel: "stable",
    },
  });
  const dir = await Deno.makeTempDir({ prefix: "swamp_pull_prompt_" });
  const lines: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn };
  const capture = (...args: unknown[]) =>
    lines.push(args.map(String).join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    await pullExtension({ name: "@test/ext", version: null }, {
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unused")),
      getChecksum: () => Promise.resolve(null),
      logger: getSwampLogger(["extension", "pull"]),
      lockfileRepository: await LockfileRepository.create(
        join(dir, "upstream_extensions.json"),
      ),
      skillsDirs: [],
      repoDir: dir,
      force: false,
      outputMode: "log",
      installPolicy: null,
      findMissing: undefined,
      alreadyPulled: new Set(),
      depth: 0,
      confirm: () => Promise.resolve(true),
      // The parent goes ahead, then its dependency conflicts; the retry
      // reaches both again.
      installExtensionFn: (_ref, c: InstallContext) => {
        c.onReplacing?.(REPLACEMENT);
        c.onUnoptedPrerelease?.({
          name: "@test/ext",
          version: "2026.10.01.1",
          publishedChannel: "beta",
          parent: null,
        });
        if (!c.force) {
          return Promise.reject(
            new ConflictError(["d.ts"], [], depReplacement),
          );
        }
        c.onReplacing?.(depReplacement);
        return Promise.resolve(stubResult());
      },
    });
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
  const out = lines.join("\n");
  assertEquals(out.split(HEADLINE).length - 1, 1);
  assertEquals(out.split("@test/dep: installed unknown").length - 1, 1);
  assertEquals(out.split("is a beta release").length - 1, 1);
});

Deno.test("pullExtension: the forced retry after a dependency's conflict starts from the extensions marked before the pull (swamp-club#3313)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_pull_retry_" });
  const retrySeen: string[][] = [];
  try {
    await pullExtension({ name: "@test/ext", version: null }, {
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unused")),
      getChecksum: () => Promise.resolve(null),
      logger: getSwampLogger(["extension", "pull"]),
      lockfileRepository: await LockfileRepository.create(
        join(dir, "upstream_extensions.json"),
      ),
      skillsDirs: [],
      repoDir: dir,
      force: false,
      outputMode: "log",
      installPolicy: null,
      findMissing: undefined,
      alreadyPulled: new Set(["@test/before"]),
      depth: 0,
      confirm: () => Promise.resolve(true),
      // The parent and its dependency are both reached before the
      // dependency's files conflict.
      installExtensionFn: (_ref, c: InstallContext) => {
        if (!c.force) {
          c.alreadyPulled.add("@test/ext");
          c.alreadyPulled.add("@test/dep");
          return Promise.reject(new ConflictError(["d.ts"], []));
        }
        retrySeen.push([...c.alreadyPulled].sort());
        return Promise.resolve(stubResult());
      },
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
  assertEquals(retrySeen, [["@test/before"]]);
});

Deno.test("pullExtension: names a locked dependency that is not on disk", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_pull_missing_" });
  const lockfilePath = join(dir, "upstream_extensions.json");
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await Deno.writeTextFile(
      lockfilePath,
      JSON.stringify({
        "@test/dep": {
          version: "2026.01.01.1",
          pulledAt: "2026-01-01T00:00:00Z",
          files: [".swamp/pulled-extensions/@test/dep/manifest.yaml"],
        },
      }),
    );
    await pullExtension({ name: "@test/ext", version: null }, {
      getExtension: () => Promise.resolve(null),
      downloadArchive: () => Promise.reject(new Error("unused")),
      getChecksum: () => Promise.resolve(null),
      logger: getSwampLogger(["extension", "pull"]),
      lockfileRepository: await LockfileRepository.create(lockfilePath),
      skillsDirs: [],
      repoDir: dir,
      force: false,
      outputMode: "json",
      installPolicy: null,
      findMissing: createMissingLookup(dir, lockfilePath, undefined),
      alreadyPulled: new Set(),
      depth: 0,
      installExtensionFn: () =>
        Promise.resolve({ ...stubResult(), dependencies: ["@test/dep"] }),
    });
  } finally {
    console.log = original;
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(JSON.parse(lines.at(-1)!).missingDependencies, [
    {
      name: "@test/dep",
      version: "2026.01.01.1",
      state: "absent",
      remedy: "install",
    },
  ]);
});

Deno.test("dependencyConflictConfirmer: with no terminal and no confirm seam the dependency stays without a prompt", async () => {
  const rendered: string[][] = [];
  const confirm = dependencyConflictConfirmer({
    outputMode: "log",
    renderer: { renderConflicts: (conflicts) => rendered.push(conflicts) },
    isInteractive: () => false,
  });
  assertEquals(
    await confirm(new ConflictError(["dep.ts"], [], DEPENDENCY_REPLACEMENT)),
    false,
  );
  assertEquals(rendered, []);
});

Deno.test("dependencyConflictConfirmer: N says the dependency stays upgraded when only what it now needs conflicts", async () => {
  const asked: string[][] = [];
  const confirm = dependencyConflictConfirmer({
    outputMode: "log",
    renderer: { renderConflicts: () => {} },
    confirm: (_question, details) => {
      asked.push(details);
      return Promise.resolve(false);
    },
  });
  await confirm(new ConflictError(["added.ts"], []), {
    name: "@test/dep",
    version: "2026.10.01.1",
  });
  assertEquals(
    asked[0][1],
    "  N = leave these files; @test/dep stays at 2026.10.01.1 without an extension it now needs",
  );
});
