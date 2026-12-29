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

import { FilesystemAppCatalog } from "../../infrastructure/persistence/filesystem_app_catalog.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { RemoveExtensionService } from "./remove_extension_service.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ManagedLockfileUnpublishedError } from "./managed_lockfile_transaction.ts";
import type { Logger } from "@logtape/logtape";
import { assertStringIncludes } from "@std/assert/string-includes";
import { ensureDir, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { createTarGz } from "../../infrastructure/archive/tar_archive.ts";
import { TarStream, type TarStreamInput } from "@std/tar/tar-stream";
import {
  applyInstall,
  computeOrphanDiff,
  ConflictError,
  createExtensionPullDeps,
  detectConflicts,
  extensionPull,
  type ExtensionPullDeps,
  type ExtensionPullEvent,
  type ExtensionRef,
  type ExtensionRegistryInfo,
  type InstallContext,
  installExtension,
  type InstallResult,
  isVersionConstraint,
  parseExtensionRef,
  type PreparedInstall,
  prepareInstall,
  RestoreUnpinnedRefusedError,
  SkillPathOutsideRepoError,
  UnlockedDependencyRefusedError,
  UnlockedExtensionRefusedError,
  type UnoptedPrereleaseNotice,
  validateExtensionName,
} from "./pull.ts";
import { createLibSwampContext } from "../context.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import {
  canonicalLockfilePath,
  type UpstreamExtensionEntry,
} from "../../infrastructure/persistence/upstream_extensions.ts";
import { PulledExtensionsLock } from "../../infrastructure/persistence/pulled_extensions_lock.ts";
import { errorPaths, UserError } from "../../domain/errors.ts";
import { ExtensionInstallRefusedError } from "../../domain/extensions/extension_install_policy.ts";
import {
  buildRawTarGz,
  type RawTarEntry,
} from "../../infrastructure/archive/raw_tar_test_helpers.ts";
import { computeChecksum } from "../../domain/models/checksum.ts";
import { MAX_EXTENSION_ARCHIVE_BYTES } from "../../domain/extensions/extension_archive_limits.ts";
import { extensionInstallRoots } from "../../infrastructure/persistence/paths.ts";
import { ExtensionInstallTransaction } from "../../infrastructure/persistence/extension_install_transaction.ts";
import {
  crashAware,
  SimulatedInstallCrash,
} from "../../infrastructure/persistence/test_helpers/install_crash.ts";
import { readInstalledExtensionDigest } from "../../infrastructure/persistence/installed_extension_digest_reader.ts";
import { detectLocalEditsForExtension } from "./local_edits.ts";
import { STAGING_DIR_NAME } from "../../domain/extensions/install_journal.ts";
import type { ExtensionReplacement } from "../../domain/extensions/extension_replacement.ts";

Deno.test("parseExtensionRef: parses name without version", () => {
  const ref = parseExtensionRef("@myorg/my-ext");
  assertEquals(ref.name, "@myorg/my-ext");
  assertEquals(ref.version, null);
});

Deno.test("parseExtensionRef: parses name with version", () => {
  const ref = parseExtensionRef("@myorg/my-ext@2026.02.26.1");
  assertEquals(ref.name, "@myorg/my-ext");
  assertEquals(ref.version, "2026.02.26.1");
});

Deno.test("parseExtensionRef: throws on missing @ prefix", () => {
  assertThrows(
    () => parseExtensionRef("myorg/my-ext"),
    UserError,
    'must start with "@"',
  );
});

Deno.test("parseExtensionRef: throws on empty version", () => {
  assertThrows(
    () => parseExtensionRef("@myorg/my-ext@"),
    UserError,
    "Version cannot be empty",
  );
});

Deno.test("parseExtensionRef: parses nested segments", () => {
  const ref = parseExtensionRef("@myorg/my-ext/sub");
  assertEquals(ref.name, "@myorg/my-ext/sub");
  assertEquals(ref.version, null);
});

Deno.test("validateExtensionName: accepts valid names", () => {
  validateExtensionName("@myorg/my-ext");
  validateExtensionName("@my_org/my_ext");
  validateExtensionName("@myorg/my-ext/sub");
});

Deno.test("validateExtensionName: rejects invalid names", () => {
  assertThrows(
    () => validateExtensionName("myorg/my-ext"),
    UserError,
    "Must match",
  );
  assertThrows(
    () => validateExtensionName("@MyOrg/My-Ext"),
    UserError,
    "Must match",
  );
});

Deno.test("LockfileRepository.writeEntry: writes and updates entries", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(lockfilePath);
    await repo.writeEntry("@test/first", "1.0.0", ["a.yaml"]);

    const content = await Deno.readTextFile(lockfilePath);
    const data = JSON.parse(content);
    assertEquals(data["@test/first"].version, "1.0.0");
    assertEquals(data["@test/first"].files, ["a.yaml"]);
    assertStringIncludes(data["@test/first"].pulledAt, "20");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("computeOrphanDiff: empty inputs yield empty diff", () => {
  assertEquals(computeOrphanDiff([], []), []);
  assertEquals(computeOrphanDiff(["a.ts"], []), ["a.ts"]);
  assertEquals(computeOrphanDiff([], ["a.ts"]), []);
});

// on Windows the lockfile reads with forward slashes while the new version's
// paths come from relative() with backslashes
Deno.test("computeOrphanDiff: a path differing only in separator is not an orphan", () => {
  assertEquals(
    computeOrphanDiff(
      [
        ".claude/skills/foo",
        ".swamp/pulled-extensions/@a/b/models/x.ts",
        ".swamp/pulled-extensions/@a/b/models/gone.ts",
      ],
      [
        ".claude\\skills\\foo",
        ".swamp\\pulled-extensions\\@a\\b\\models\\x.ts",
      ],
    ),
    [".swamp/pulled-extensions/@a/b/models/gone.ts"],
  );
  assertEquals(
    computeOrphanDiff([".claude/skills/Foo"], [".claude\\skills\\foo"]),
    [".claude/skills/Foo"],
  );
});

Deno.test("computeOrphanDiff: identical sets yield no orphans", () => {
  const files = [
    ".swamp/pulled-extensions/@x/y/models/a.ts",
    ".swamp/bundles/abc/a.js",
  ];
  assertEquals(computeOrphanDiff(files, files), []);
});

Deno.test(
  "computeOrphanDiff: paths in old but NOT new are orphans",
  () => {
    const oldFiles = [
      ".swamp/pulled-extensions/@hivemq/harvester/kubeconfig/models/harvester/kubeconfig.ts",
      ".swamp/pulled-extensions/@hivemq/harvester/kubeconfig/models/harvester/fetch_kubeconfig.ts",
      ".swamp/bundles/738c72f8/harvester/kubeconfig.js",
      ".swamp/bundles/738c72f8/harvester/fetch_kubeconfig.js",
    ];
    const extractedFiles = [
      ".swamp/pulled-extensions/@hivemq/harvester/kubeconfig/models/harvester/kubeconfig.ts",
      ".swamp/bundles/738c72f8/harvester/kubeconfig.js",
    ];
    const orphans = computeOrphanDiff(oldFiles, extractedFiles);
    assertEquals(orphans.length, 2);
    assertEquals(
      orphans.includes(
        ".swamp/pulled-extensions/@hivemq/harvester/kubeconfig/models/harvester/fetch_kubeconfig.ts",
      ),
      true,
    );
    assertEquals(
      orphans.includes(".swamp/bundles/738c72f8/harvester/fetch_kubeconfig.js"),
      true,
    );
  },
);

Deno.test(
  "computeOrphanDiff: all files dropped — every old path is an orphan",
  () => {
    const oldFiles = ["a.ts", "b.ts", "c.ts"];
    const extractedFiles = ["x.ts"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), [
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
  },
);

Deno.test(
  "computeOrphanDiff: order of returned orphans matches old-list order",
  () => {
    const oldFiles = ["c.ts", "a.ts", "b.ts"];
    const extractedFiles = ["a.ts"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), ["c.ts", "b.ts"]);
  },
);

Deno.test(
  "computeOrphanDiff: skill recorded per file, now as its root, is not an orphan",
  () => {
    const oldFiles = [".claude/skills/foo/SKILL.md"];
    const extractedFiles = [".claude/skills/foo"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), []);
  },
);

Deno.test(
  "computeOrphanDiff: skill recorded as its root, now per file, is not an orphan",
  () => {
    const oldFiles = [".claude/skills/foo"];
    const extractedFiles = [".claude/skills/foo/SKILL.md"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), []);
  },
);

Deno.test(
  "computeOrphanDiff: a case-only rename leaves the old path an orphan",
  () => {
    const oldFiles = [".swamp/pulled-extensions/@x/y/models/MyModel.ts"];
    const extractedFiles = [".swamp/pulled-extensions/@x/y/models/myModel.ts"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), oldFiles);
  },
);

Deno.test(
  "computeOrphanDiff: a dropped skill root is still an orphan",
  () => {
    const oldFiles = [".claude/skills/foo", ".claude/skills/bar"];
    const extractedFiles = [".claude/skills/bar"];
    assertEquals(computeOrphanDiff(oldFiles, extractedFiles), [
      ".claude/skills/foo",
    ]);
  },
);

function makeStubInstallResult(
  ref: ExtensionRef,
  pruned: string[] = [],
): InstallResult {
  return {
    name: ref.name,
    version: ref.version ?? "1.0.0",
    description: undefined,
    extractedFiles: [`.swamp/pulled-extensions/${ref.name}/models/main.ts`],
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
    pruned,
    shadowedTypes: [],
    createdPaths: [`.swamp/pulled-extensions/${ref.name}/models/main.ts`],
  };
}

async function makeStubDeps(
  installFn: (
    ref: ExtensionRef,
    ctx: InstallContext,
  ) => Promise<InstallResult | undefined>,
): Promise<ExtensionPullDeps> {
  const tmpDir = await Deno.makeTempDir({
    prefix: "swamp_pull_pin2_test_",
  });
  return {
    getExtension: () =>
      Promise.resolve({
        name: "@stub/ext",
        description: "stub",
        latestVersion: "1.0.0",
      }),
    downloadArchive: () => Promise.reject(new Error("stubbed")),
    getChecksum: () => Promise.resolve(null),
    lockfileRepository: await LockfileRepository.create(
      join(tmpDir, "upstream_extensions.json"),
    ),
    skillsDirs: [join(tmpDir, "skills")],
    repoDir: tmpDir,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    installExtensionFn: installFn,
  };
}

async function collectEvents(
  gen: AsyncIterable<ExtensionPullEvent>,
): Promise<ExtensionPullEvent[]> {
  const events: ExtensionPullEvent[] = [];
  for await (const event of gen) {
    events.push(event);
  }
  return events;
}

Deno.test(
  "extensionPull: emits installing → completed for a successful install (Pin 2 baseline)",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: "1.0.0" };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );

    const events = await collectEvents(
      extensionPull(createLibSwampContext(), deps, { ref, force: false }),
    );

    assertEquals(events.map((e) => e.kind), [
      "installing",
      "installed",
      "completed",
    ]);

    if (events[2].kind === "completed") {
      assertEquals(events[2].data.name, "@stub/ext");
      assertEquals(events[2].data.version, "1.0.0");
      assertEquals(events[2].data.integrityStatus, "verified");
      assertEquals(events[2].data.pruned, []);
    }

    await Deno.remove(deps.repoDir, { recursive: true });
  },
);

Deno.test(
  "extensionPull: emits installing → orphans-pruned → completed when prior version files are pruned (Pin 2 baseline)",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: "2.0.0" };
    const prunedPaths = [
      ".swamp/pulled-extensions/@stub/ext/models/old.ts",
    ];
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref, prunedPaths))
    );

    const events = await collectEvents(
      extensionPull(createLibSwampContext(), deps, { ref, force: false }),
    );

    assertEquals(events.map((e) => e.kind), [
      "installing",
      "orphans-pruned",
      "installed",
      "completed",
    ]);

    if (events[1].kind === "orphans-pruned") {
      assertEquals(events[1].name, "@stub/ext");
      assertEquals(events[1].version, "2.0.0");
      assertEquals(events[1].paths, prunedPaths);
    }

    await Deno.remove(deps.repoDir, { recursive: true });
  },
);

const DEP_MANIFEST = ".swamp/pulled-extensions/@stub/dep/manifest.yaml";
const DEP_SKILL = ".claude/skills/dep/SKILL.md";

/** pulls @stub/ext, which needs @stub/dep, in a repo whose lockfile lists `locked` */
async function pullWithLocked(
  locked: Record<string, string[]>,
  options: {
    present?: string[];
    /** written by the install itself */
    installs?: string[];
    result?: (result: InstallResult) => InstallResult;
    /** a team checkout: what its own lockfile lists beside the shared one */
    local?: Record<string, string[]>;
    deps?: Partial<ExtensionPullDeps>;
  } = {},
): Promise<ExtensionPullEvent | undefined> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_pull_missing_" });
  const write = async (files: string[] = []) => {
    for (const file of files) {
      await ensureDir(dirname(join(repoDir, file)));
      await Deno.writeTextFile(join(repoDir, file), "x");
    }
  };
  try {
    const lockfilePath = join(repoDir, "upstream_extensions.json");
    const lock = (path: string, entries: Record<string, string[]>) =>
      Deno.writeTextFile(
        path,
        JSON.stringify(Object.fromEntries(
          Object.entries(entries).map(([name, files]) => [
            name,
            {
              version: "2026.01.01.1",
              pulledAt: "2026-01-01T00:00:00Z",
              files,
            },
          ]),
        )),
      );
    await lock(lockfilePath, locked);
    const localLockfilePath = options.local && join(repoDir, "local.json");
    if (localLockfilePath) await lock(localLockfilePath, options.local!);
    await write(options.present);
    const ref: ExtensionRef = { name: "@stub/ext", version: "1.0.0" };
    const deps = await createExtensionPullDeps(
      "http://127.0.0.1:1",
      lockfilePath,
      [],
      repoDir,
      { localLockfilePath },
    );
    const events = await collectEvents(extensionPull(
      createLibSwampContext(),
      {
        ...deps,
        getExtension: () => Promise.resolve(null),
        installExtensionFn: async () => {
          await write(options.installs);
          const result = {
            ...makeStubInstallResult(ref),
            dependencies: ["@stub/dep@>=2026.01.01.1"],
          };
          return options.result?.(result) ?? result;
        },
        ...options.deps,
      },
      { ref, force: false },
    ));
    return events.at(-1);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

function missingNamed(event: ExtensionPullEvent | undefined) {
  assertEquals(event?.kind, "completed");
  return event?.kind === "completed" ? event.missingDependencies : undefined;
}

Deno.test("extensionPull: names a dependency the lockfile lists whose files are missing, and no other extension", async () => {
  const event = await pullWithLocked({
    "@stub/dep": [DEP_MANIFEST],
    "@stub/other": [".swamp/pulled-extensions/@stub/other/manifest.yaml"],
  });
  assertEquals(missingNamed(event), [
    {
      name: "@stub/dep",
      version: "2026.01.01.1",
      state: "absent",
      remedy: "install",
    },
  ]);
});

Deno.test("extensionPull: names a dependency of which only committed skill files are present", async () => {
  const event = await pullWithLocked(
    { "@stub/dep": [DEP_MANIFEST, DEP_SKILL] },
    { present: [DEP_SKILL] },
  );
  assertEquals(missingNamed(event), [
    {
      name: "@stub/dep",
      version: "2026.01.01.1",
      state: "truncated",
      remedy: "install",
    },
  ]);
});

Deno.test("extensionPull: names a missing dependency of a dependency it installed", async () => {
  const event = await pullWithLocked(
    { "@stub/dep": [DEP_MANIFEST] },
    {
      result: (result) => ({
        ...result,
        dependencies: ["@stub/mid"],
        dependencyResults: [{ ...result, name: "@stub/mid" }],
      }),
    },
  );
  assertEquals(missingNamed(event)?.map((d) => d.name), ["@stub/dep"]);
});

Deno.test("extensionPull: names nothing when the dependency is there after the pull", async () => {
  for (const when of ["present", "installs"] as const) {
    const event = await pullWithLocked(
      { "@stub/dep": [DEP_MANIFEST] },
      { [when]: [DEP_MANIFEST] },
    );
    assertEquals(missingNamed(event), undefined, when);
    assertEquals(Object.keys(event!), ["kind", "data"], when);
  }
});

Deno.test("extensionPull: names nothing that waits for the auto-resolver in a team's checkout", async () => {
  const event = await pullWithLocked(
    { "@stub/dep": [DEP_MANIFEST] },
    { local: {} },
  );
  assertEquals(missingNamed(event), undefined);
});

Deno.test("extensionPull: names no auto-resolved dependency, though some of its files are missing", async () => {
  const model = ".swamp/pulled-extensions/@stub/dep/models/dep.ts";
  const event = await pullWithLocked(
    {},
    { local: { "@stub/dep": [DEP_MANIFEST, model] }, present: [DEP_MANIFEST] },
  );
  assertEquals(missingNamed(event), undefined);
});

Deno.test("extensionPull: a lookup of missing dependencies that fails does not fail the pull", async () => {
  const event = await pullWithLocked(
    { "@stub/dep": [DEP_MANIFEST] },
    { deps: { findMissing: () => Promise.reject(new Error("unreadable")) } },
  );
  assertEquals(missingNamed(event), undefined);
});

Deno.test(
  "extensionPull: emits only installing when install short-circuits (alreadyPulled)",
  async () => {
    const ref: ExtensionRef = { name: "@stub/already-pulled", version: null };
    const deps = await makeStubDeps(() => Promise.resolve(undefined));

    const events = await collectEvents(
      extensionPull(createLibSwampContext(), deps, { ref, force: false }),
    );

    assertEquals(events.length, 1);
    assertEquals(events[0].kind, "installing");

    await Deno.remove(deps.repoDir, { recursive: true });
  },
);

Deno.test(
  "extensionPull: emits deprecated_warning when extension is deprecated",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: "1.0.0" };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );
    deps.getExtension = () =>
      Promise.resolve({
        name: "@stub/ext",
        description: "stub",
        latestVersion: "1.0.0",
        deprecatedAt: "2026-01-01T00:00:00Z",
        deprecationReason: "Merged into collective",
        supersededBy: "@collective/ext",
      });

    const events = await collectEvents(
      extensionPull(createLibSwampContext(), deps, { ref, force: false }),
    );

    assertEquals(events.map((e) => e.kind), [
      "installing",
      "deprecated_warning",
      "installed",
      "completed",
    ]);

    if (events[1].kind === "deprecated_warning") {
      assertEquals(events[1].name, "@stub/ext");
      assertEquals(events[1].reason, "Merged into collective");
      assertEquals(events[1].supersededBy, "@collective/ext");
    }

    await Deno.remove(deps.repoDir, { recursive: true }).catch(() => {});
  },
);

Deno.test("isVersionConstraint: detects >= prefix", () => {
  assertEquals(isVersionConstraint(">=2026.04.24"), true);
});

Deno.test("isVersionConstraint: detects ^ prefix", () => {
  assertEquals(isVersionConstraint("^1.0.0"), true);
});

Deno.test("isVersionConstraint: detects ~ prefix", () => {
  assertEquals(isVersionConstraint("~1.0.0"), true);
});

Deno.test("isVersionConstraint: detects > prefix", () => {
  assertEquals(isVersionConstraint(">1.0.0"), true);
});

Deno.test("isVersionConstraint: detects < prefix", () => {
  assertEquals(isVersionConstraint("<2.0.0"), true);
});

Deno.test("isVersionConstraint: detects <= prefix", () => {
  assertEquals(isVersionConstraint("<=2.0.0"), true);
});

Deno.test("isVersionConstraint: detects = prefix", () => {
  assertEquals(isVersionConstraint("=1.0.0"), true);
});

Deno.test("isVersionConstraint: returns false for exact version", () => {
  assertEquals(isVersionConstraint("2026.04.24.1782575578"), false);
});

Deno.test("isVersionConstraint: returns false for simple semver", () => {
  assertEquals(isVersionConstraint("1.0.0"), false);
});

Deno.test(
  "dependency version constraint resolution: constraint stripped, name used for lookup",
  () => {
    const depRef = parseExtensionRef("@bixu/launchd@>=2026.04.24");
    assertEquals(depRef.name, "@bixu/launchd");
    assertEquals(depRef.version, ">=2026.04.24");
    assertEquals(isVersionConstraint(depRef.version!), true);

    const resolvedRef: ExtensionRef = {
      name: depRef.name,
      version: isVersionConstraint(depRef.version!) ? null : depRef.version,
    };
    assertEquals(resolvedRef.name, "@bixu/launchd");
    assertEquals(resolvedRef.version, null);

    const exactRef = parseExtensionRef("@hivemq/asdlc@2026.06.27.1782598415");
    assertEquals(isVersionConstraint(exactRef.version!), false);
    const resolvedExact: ExtensionRef = {
      name: exactRef.name,
      version: isVersionConstraint(exactRef.version!) ? null : exactRef.version,
    };
    assertEquals(resolvedExact.version, "2026.06.27.1782598415");
  },
);

Deno.test(
  "parseExtensionRef: parses dependency with version constraint",
  () => {
    const ref = parseExtensionRef("@hivemq/asdlc@>=2026.06.27.1782598415");
    assertEquals(ref.name, "@hivemq/asdlc");
    assertEquals(ref.version, ">=2026.06.27.1782598415");
  },
);

Deno.test(
  "parseExtensionRef: parses dependency with caret constraint",
  () => {
    const ref = parseExtensionRef("@swamp/factory@^2026.06.16.1");
    assertEquals(ref.name, "@swamp/factory");
    assertEquals(ref.version, "^2026.06.16.1");
  },
);

Deno.test(
  "installExtension: actionable error when latestVersion is null but rc exists",
  async () => {
    const tmpDir = await Deno.makeTempDir({
      prefix: "swamp_pull_nostable_test_",
    });
    try {
      const extInfo: ExtensionRegistryInfo = {
        name: "@shrug/mercury",
        description: "Mercury",
        latestVersion: null,
        latestRc: "2026.07.19.1",
        latestBeta: "2026.07.18.3",
      };
      const ctx: InstallContext = {
        getExtension: () => Promise.resolve(extInfo),
        downloadArchive: () => Promise.reject(new Error("should not download")),
        getChecksum: () => Promise.resolve(null),
        lockfileRepository: await LockfileRepository.create(
          join(tmpDir, "upstream_extensions.json"),
        ),
        skillsDirs: [join(tmpDir, "skills")],
        repoDir: tmpDir,
        installPolicy: null,
        alreadyPulled: new Set(),
        depth: 0,
        force: false,
      };
      const ref: ExtensionRef = { name: "@shrug/mercury", version: null };
      const error = await assertRejects(
        () => installExtension(ref, ctx),
        UserError,
      );
      assertStringIncludes(error.message, "has no stable version");
      assertStringIncludes(error.message, "--channel rc");
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test(
  "installExtension: actionable error mentions only beta when rc is absent",
  async () => {
    const tmpDir = await Deno.makeTempDir({
      prefix: "swamp_pull_nostable2_test_",
    });
    try {
      const extInfo: ExtensionRegistryInfo = {
        name: "@shrug/mercury",
        description: "Mercury",
        latestVersion: null,
        latestRc: null,
        latestBeta: "2026.07.18.3",
      };
      const ctx: InstallContext = {
        getExtension: () => Promise.resolve(extInfo),
        downloadArchive: () => Promise.reject(new Error("should not download")),
        getChecksum: () => Promise.resolve(null),
        lockfileRepository: await LockfileRepository.create(
          join(tmpDir, "upstream_extensions.json"),
        ),
        skillsDirs: [join(tmpDir, "skills")],
        repoDir: tmpDir,
        installPolicy: null,
        alreadyPulled: new Set(),
        depth: 0,
        force: false,
      };
      const ref: ExtensionRef = { name: "@shrug/mercury", version: null };
      const error = await assertRejects(
        () => installExtension(ref, ctx),
        UserError,
      );
      assertStringIncludes(error.message, "has no stable version");
      assertStringIncludes(error.message, "--channel beta");
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
);

// skills land in shared tool dirs, so a same-named dir may belong to the user
// or another extension

const SKILL_VERSION = "2026.01.01.1";

interface SkillArchiveSpec {
  name: string;
  skills: Record<string, Record<string, string>>;
  dependencies?: string[];
  apps?: string[];
  files?: Record<string, string>;
  symlinks?: Record<string, string>;
  omitManifest?: boolean;
  version?: string;
}

async function buildSkillArchive(spec: SkillArchiveSpec): Promise<Uint8Array> {
  const tmp = await Deno.makeTempDir({ prefix: "swamp_skill_archive_" });
  try {
    const extDir = join(tmp, "extension");
    const lines = [
      "manifestVersion: 1",
      `name: "${spec.name}"`,
      `version: "${spec.version ?? SKILL_VERSION}"`,
      Object.keys(spec.skills).length > 0 ? "skills:" : "skills: []",
      ...Object.keys(spec.skills).map((s) => `  - ${s}`),
    ];
    if (spec.apps && spec.apps.length > 0) {
      lines.push("apps:", ...spec.apps.map((app) => `  - ${app}`));
    }
    if (spec.dependencies && spec.dependencies.length > 0) {
      lines.push("dependencies:");
      lines.push(...spec.dependencies.map((d) => `  - "${d}"`));
    }
    await ensureDir(extDir);
    if (!spec.omitManifest) {
      await Deno.writeTextFile(
        join(extDir, "manifest.yaml"),
        lines.join("\n"),
      );
    }
    for (const [file, content] of Object.entries(spec.files ?? {})) {
      await ensureDir(dirname(join(extDir, file)));
      await Deno.writeTextFile(join(extDir, file), content);
    }
    for (const [file, target] of Object.entries(spec.symlinks ?? {})) {
      await ensureDir(dirname(join(extDir, file)));
      await Deno.symlink(target, join(extDir, file), { type: "file" });
    }
    for (const [skill, files] of Object.entries(spec.skills)) {
      for (const [file, content] of Object.entries(files)) {
        await ensureDir(dirname(join(extDir, "skills", skill, file)));
        await Deno.writeTextFile(join(extDir, "skills", skill, file), content);
      }
    }
    const archivePath = join(tmp, "extension.tar.gz");
    await createTarGz(extDir, archivePath);
    return await Deno.readFile(archivePath);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

async function buildRawArchive(
  files: Record<string, string>,
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const entries: TarStreamInput[] = Object.entries(files).map(
    ([path, content]) => {
      const bytes = encoder.encode(content);
      return {
        type: "file",
        path,
        size: bytes.length,
        readable: ReadableStream.from([bytes]),
      };
    },
  );
  const stream = ReadableStream.from(entries)
    .pipeThrough(new TarStream())
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function withSkillRepo(
  fn: (repoDir: string, lockfile: LockfileRepository) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_pull_skills_" });
  try {
    const lockfile = await LockfileRepository.create(
      join(repoDir, "upstream_extensions.json"),
    );
    await fn(repoDir, lockfile);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

/** `path` as the lockfile records it: repo-relative, with `/` on every OS. */
function lockPath(repoDir: string, path: string): string {
  return canonicalLockfilePath(relative(repoDir, path));
}

function assertLockfileForm(paths: ReadonlyArray<string> | undefined): void {
  for (const path of paths ?? []) {
    assertEquals(path, canonicalLockfilePath(path));
  }
}

function skillInstallContext(
  repoDir: string,
  lockfile: LockfileRepository,
  archives: Record<string, Uint8Array>,
  opts: { force?: boolean; skillsDirs?: string[]; logger?: Logger } = {},
): InstallContext {
  return {
    getExtension: (name) =>
      Promise.resolve(
        archives[name]
          ? { name, description: "", latestVersion: SKILL_VERSION }
          : null,
      ),
    downloadArchive: (name) => Promise.resolve(archives[name]),
    getChecksum: () => Promise.resolve(null),
    lockfileRepository: lockfile,
    skillsDirs: opts.skillsDirs ?? [join(repoDir, ".claude", "skills")],
    repoDir,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    force: opts.force ?? false,
    logger: opts.logger,
  };
}

function uniqueExtName(): string {
  return `@t/skill-${crypto.randomUUID().slice(0, 8)}`;
}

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
  "installExtension: a fresh skill dir is recorded and created as its root",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const root = lockPath(repoDir, join(repoDir, ".claude", "skills", "foo"));
      assertEquals(result?.extractedFiles.includes(root), true);
      assertEquals(result?.createdPaths.includes(root), true);
      assertLockfileForm(result?.extractedFiles);
      assertLockfileForm(result?.createdPaths);
      assertLockfileForm(result?.skillFiles);
      assertEquals(lockfile.getEntry(name)?.files?.includes(root), true);
    });
  },
);

Deno.test(
  "installExtension: an existing skill dir the extension does not own raises ConflictError",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const userSkill = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(userSkill);
      await Deno.writeTextFile(join(userSkill, "notes.md"), "mine");
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            skillInstallContext(repoDir, lockfile, { [name]: archive }),
          ),
        ConflictError,
      );
      assertEquals(error.conflicts, [lockPath(repoDir, userSkill)]);
      assertEquals(error.skillDirs, [lockPath(repoDir, userSkill)]);
      assertStringIncludes(error.message, "other files kept");
      assertEquals(
        await Deno.readTextFile(join(userSkill, "notes.md")),
        "mine",
      );
      assertEquals(await exists(join(userSkill, "SKILL.md")), false);
    });
  },
);

Deno.test(
  "installExtension: merging into a user's skill dir under force records files, not the root",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const userSkill = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(userSkill);
      await Deno.writeTextFile(join(userSkill, "notes.md"), "mine");
      await Deno.writeTextFile(join(userSkill, "README.md"), "user readme");
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext", "README.md": "ext readme" } },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }, {
          force: true,
        }),
      );
      const root = lockPath(repoDir, userSkill);
      const skillMd = lockPath(repoDir, join(userSkill, "SKILL.md"));
      const readme = lockPath(repoDir, join(userSkill, "README.md"));
      const files = lockfile.getEntry(name)?.files ?? [];
      assertEquals(files.includes(root), false);
      assertEquals(files.includes(skillMd), true);
      assertEquals(files.includes(readme), true);
      assertLockfileForm(result?.extractedFiles);
      assertLockfileForm(result?.skillFiles);
      assertEquals(result?.createdPaths.includes(skillMd), true);
      assertEquals(result?.createdPaths.includes(readme), false);
      assertEquals(result?.createdPaths.includes(root), false);
    });
  },
);

Deno.test(
  "installExtension: re-installing the extension's own skill raises no conflict",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const root = lockPath(repoDir, join(repoDir, ".claude", "skills", "foo"));
      assertEquals(lockfile.getEntry(name)?.files?.includes(root), true);
      assertEquals(result?.createdPaths.includes(root), false);
    });
  },
);

Deno.test(
  "installExtension: refuseSkillConflicts refuses another extension's skill dir even under force",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const owner = uniqueExtName();
      const name = uniqueExtName();
      const ownerArchive = await buildSkillArchive({
        name: owner,
        skills: { foo: { "SKILL.md": "from owner" } },
      });
      await installExtension(
        { name: owner, version: null },
        skillInstallContext(repoDir, lockfile, { [owner]: ownerArchive }),
      );
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            {
              ...skillInstallContext(repoDir, lockfile, { [name]: archive }, {
                force: true,
              }),
              refuseSkillConflicts: true,
            },
          ),
        ConflictError,
      );
      assertEquals(error.skillDirs, [lockPath(repoDir, skillDir)]);
      assertEquals(
        await Deno.readTextFile(join(skillDir, "SKILL.md")),
        "from owner",
      );
      assertEquals(lockfile.getEntry(name), null);
      assertEquals(
        lockfile.getEntry(owner)?.files?.includes(lockPath(repoDir, skillDir)),
        true,
      );
    });
  },
);

Deno.test(
  "installExtension: refuseSkillConflicts still forces file conflicts and accepts the extension's own skill dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
        files: { "workflows/w.yaml": "x: 1\n" },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            skillInstallContext(repoDir, lockfile, { [name]: archive }),
          ),
        ConflictError,
      );
      const result = await installExtension(
        { name, version: null },
        {
          ...skillInstallContext(repoDir, lockfile, { [name]: archive }, {
            force: true,
          }),
          refuseSkillConflicts: true,
        },
      );
      const root = lockPath(repoDir, join(repoDir, ".claude", "skills", "foo"));
      assertEquals(result?.name, name);
      assertEquals(lockfile.getEntry(name)?.files?.includes(root), true);
    });
  },
);

Deno.test(
  "installExtension: ownership recorded per file with backslashes still counts",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(skillDir);
      await Deno.writeTextFile(join(skillDir, "SKILL.md"), "old");
      await lockfile.writeEntry(name, "2025.01.01.1", [
        ".claude\\skills\\foo\\SKILL.md",
      ]);
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "new" } },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(await Deno.readTextFile(join(skillDir, "SKILL.md")), "new");
    });
  },
);

Deno.test(
  "installExtension: two tool dirs record the fresh one as a root and the merged one per file",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const claudeSkill = join(repoDir, ".claude", "skills", "foo");
      const kiroSkill = join(repoDir, ".kiro", "skills", "foo");
      await ensureDir(claudeSkill);
      await Deno.writeTextFile(join(claudeSkill, "notes.md"), "mine");
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }, {
          force: true,
          skillsDirs: [
            join(repoDir, ".claude", "skills"),
            join(repoDir, ".kiro", "skills"),
          ],
        }),
      );
      const files = lockfile.getEntry(name)?.files ?? [];
      assertEquals(files.includes(lockPath(repoDir, kiroSkill)), true);
      assertEquals(files.includes(lockPath(repoDir, claudeSkill)), false);
      assertEquals(
        files.includes(lockPath(repoDir, join(claudeSkill, "SKILL.md"))),
        true,
      );
    });
  },
);

Deno.test(
  "installExtension: a dependency shipping its parent's skill merges without a conflict",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const dep = uniqueExtName();
      const archives = {
        [parent]: await buildSkillArchive({
          name: parent,
          skills: { foo: { "SKILL.md": "parent" } },
          dependencies: [dep],
        }),
        [dep]: await buildSkillArchive({
          name: dep,
          skills: { foo: { "dep.md": "dep" } },
        }),
      };
      const result = await installExtension(
        { name: parent, version: null },
        skillInstallContext(repoDir, lockfile, archives),
      );
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      assertEquals(
        lockfile.getEntry(parent)?.files?.includes(lockPath(repoDir, skillDir)),
        true,
      );
      assertEquals(
        lockfile.getEntry(dep)?.files?.includes(
          lockPath(repoDir, join(skillDir, "dep.md")),
        ),
        true,
      );
      assertEquals(result?.dependencyResults.length, 1);
    });
  },
);

Deno.test(
  "installExtension: a symlinked skill dir counts as existing and is not followed",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const target = join(repoDir, "elsewhere");
      await ensureDir(target);
      await Deno.writeTextFile(join(target, "notes.md"), "mine");
      await ensureDir(join(repoDir, ".claude", "skills"));
      const link = join(repoDir, ".claude", "skills", "foo");
      await Deno.symlink(target, link, { type: "dir" });
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            skillInstallContext(repoDir, lockfile, { [name]: archive }),
          ),
        ConflictError,
      );
      assertEquals(error.conflicts, [lockPath(repoDir, link)]);
    });
  },
);

Deno.test(
  "installExtension: orphan prune keeps a skill dir another extension claims",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const owner = uniqueExtName();
      const other = uniqueExtName();
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(skillDir);
      await Deno.writeTextFile(join(skillDir, "SKILL.md"), "owner");
      await Deno.writeTextFile(join(skillDir, "other.md"), "other");
      const root = relative(repoDir, skillDir);
      await lockfile.writeEntry(owner, "2025.01.01.1", [root]);
      await lockfile.writeEntry(other, "2025.01.01.1", [
        relative(repoDir, join(skillDir, "other.md")),
      ]);
      const archive = await buildSkillArchive({
        name: owner,
        skills: { bar: { "SKILL.md": "bar" } },
      });
      const result = await installExtension(
        { name: owner, version: null },
        skillInstallContext(repoDir, lockfile, { [owner]: archive }),
      );
      assertEquals(result?.pruned, []);
      assertEquals(
        await Deno.readTextFile(join(skillDir, "other.md")),
        "other",
      );
    });
  },
);

Deno.test(
  "installExtension: pruned lists the swapped-out files and the skill walk's files in the lockfile's form",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const owner = uniqueExtName();
      const dep = uniqueExtName();
      const oldFile = join(extRootOf(repoDir, owner), "files", "old.txt");
      await ensureDir(dirname(oldFile));
      await Deno.writeTextFile(oldFile, "old");
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(skillDir);
      await Deno.writeTextFile(join(skillDir, "SKILL.md"), "owner");
      await lockfile.writeEntry(owner, "2025.01.01.1", [
        relative(repoDir, oldFile),
        relative(repoDir, skillDir),
      ]);
      const archives = {
        [owner]: await buildSkillArchive({
          name: owner,
          skills: { bar: { "SKILL.md": "bar" } },
          files: { "files/new.txt": "new" },
          dependencies: [dep],
        }),
        [dep]: await buildSkillArchive({
          name: dep,
          skills: { foo: { "dep.md": "dep" } },
        }),
      };
      const result = await installExtension(
        { name: owner, version: null },
        skillInstallContext(repoDir, lockfile, archives),
      );
      assertEquals(result?.pruned, [
        lockPath(repoDir, oldFile),
        lockPath(repoDir, join(skillDir, "SKILL.md")),
      ]);
      assertEquals(await Deno.readTextFile(join(skillDir, "dep.md")), "dep");
    });
  },
);

Deno.test(
  "installExtension: missingSourceFiles lists a nested missing import in the lockfile's form",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
        files: {
          "models/sub/a.ts": 'export { b } from "./gone/b.ts";\n',
        },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.missingSourceFiles, ["models/sub/gone/b.ts"]);
    });
  },
);

Deno.test(
  "installExtension: missingSourceFiles lists a missing import in vault, datastore, report and webhook sources",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const importsMissing = 'export { b } from "./missing.ts";\n';
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
        files: {
          "vaults/foo.ts": importsMissing,
          "datastores/foo.ts": importsMissing,
          "reports/foo.ts": importsMissing,
          "webhooks/foo.ts": importsMissing,
        },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.missingSourceFiles, [
        "datastores/missing.ts",
        "reports/missing.ts",
        "vaults/missing.ts",
        "webhooks/missing.ts",
      ]);
    });
  },
);

Deno.test(
  "installExtension: missingSourceFiles follows a kind's imports of _lib and _shared modules",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
        files: {
          "vaults/foo.ts": [
            'export { h } from "./_lib/helper.ts";',
            'export { u } from "../_shared/util.ts";',
            'export { g } from "../_shared/gone.ts";',
            "",
          ].join("\n"),
          "vaults/_lib/helper.ts": "export const h = 1;\n",
          "_shared/util.ts": "export const u = 1;\n",
        },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.missingSourceFiles, ["_shared/gone.ts"]);
    });
  },
);

Deno.test(
  "installExtension: missingSourceFiles leaves out import text inside templates",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
        files: {
          "models/gen.ts": [
            'export const make = (name: string) => `import { x } from "./${name}.ts";`;',
            'const example = `import { x } from "./example.ts";`;',
            'export { y } from "./missing.ts";',
            "",
          ].join("\n"),
        },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.missingSourceFiles, ["models/missing.ts"]);
    });
  },
);

Deno.test(
  "installExtension: orphan prune still removes an unclaimed dropped skill dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(skillDir);
      await Deno.writeTextFile(join(skillDir, "SKILL.md"), "old");
      const root = relative(repoDir, skillDir);
      await lockfile.writeEntry(name, "2025.01.01.1", [root]);
      const archive = await buildSkillArchive({
        name,
        skills: { bar: { "SKILL.md": "bar" } },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.pruned, [canonicalLockfilePath(root)]);
      assertEquals(await exists(skillDir), false);
    });
  },
);

Deno.test(
  "installExtension: switching a skill from per-file to root keeps the files just written",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const skillDir = join(repoDir, ".claude", "skills", "foo");
      await lockfile.writeEntry(name, "2025.01.01.1", [
        relative(repoDir, join(skillDir, "SKILL.md")),
      ]);
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "new" } },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      assertEquals(result?.pruned, []);
      assertEquals(await Deno.readTextFile(join(skillDir, "SKILL.md")), "new");
      assertEquals(
        lockfile.getEntry(name)?.files?.includes(lockPath(repoDir, skillDir)),
        true,
      );
    });
  },
);

Deno.test(
  "installExtension: a user's symlink inside a merged skill dir is not listed as created",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const userSkill = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(userSkill);
      const target = join(repoDir, "shared-skill.md");
      await Deno.writeTextFile(target, "mine");
      await Deno.symlink(target, join(userSkill, "SKILL.md"), {
        type: "file",
      });
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext", "extra.md": "new" } },
      });
      const result = await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }, {
          force: true,
        }),
      );
      const created = result?.createdPaths ?? [];
      assertEquals(
        created.includes(lockPath(repoDir, join(userSkill, "SKILL.md"))),
        false,
      );
      assertEquals(
        created.includes(lockPath(repoDir, join(userSkill, "extra.md"))),
        true,
      );
    });
  },
);

async function buildParentWithDependency(): Promise<{
  parent: string;
  dep: string;
  archives: Record<string, Uint8Array>;
}> {
  const parent = uniqueExtName();
  const dep = uniqueExtName();
  const archives = {
    [parent]: await buildSkillArchive({
      name: parent,
      skills: { parent: { "SKILL.md": "parent" } },
      dependencies: [dep],
    }),
    [dep]: await buildSkillArchive({
      name: dep,
      skills: { dep: { "SKILL.md": "dep" } },
    }),
  };
  return { parent, dep, archives };
}

Deno.test(
  "installExtension: a dependency is not checked against its parent's expectedChecksum",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, archives } = await buildParentWithDependency();
      const result = await installExtension(
        { name: parent, version: SKILL_VERSION },
        {
          ...skillInstallContext(repoDir, lockfile, archives),
          expectedChecksum: await computeChecksum(archives[parent]),
        },
      );
      assertEquals(result?.integrityStatus, "verified");
      assertEquals(result?.dependencyResults.length, 1);
      assertEquals(lockfile.getEntry(parent)?.version, SKILL_VERSION);
      assertEquals(lockfile.getEntry(dep)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: a parent's own expectedChecksum is still enforced",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, archives } = await buildParentWithDependency();
      const error = await assertRejects(
        () =>
          installExtension(
            { name: parent, version: SKILL_VERSION },
            {
              ...skillInstallContext(repoDir, lockfile, archives),
              expectedChecksum: "0".repeat(64),
            },
          ),
        UserError,
      );
      assertStringIncludes(error.message, `Checksum mismatch for ${parent}@`);
      assertEquals(lockfile.getEntry(parent), null);
    });
  },
);

Deno.test(
  "installExtension: a dependency's server checksum is still verified",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, archives } = await buildParentWithDependency();
      const parentChecksum = await computeChecksum(archives[parent]);
      const wrongDepChecksum = "f".repeat(64);
      const error = await assertRejects(
        () =>
          installExtension(
            { name: parent, version: SKILL_VERSION },
            {
              ...skillInstallContext(repoDir, lockfile, archives),
              getChecksum: (name) =>
                Promise.resolve(
                  name === dep ? wrongDepChecksum : parentChecksum,
                ),
              expectedChecksum: parentChecksum,
            },
          ),
        UserError,
      );
      assertStringIncludes(error.message, "Checksum verification failed");
      assertStringIncludes(error.message, wrongDepChecksum);
    });
  },
);

Deno.test(
  "installExtension: the context channel reaches the registry and the lockfile entry",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { beta: { "SKILL.md": "beta" } },
      });
      const channels: Array<string | undefined> = [];
      const base = skillInstallContext(repoDir, lockfile, { [name]: archive });
      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...base,
          downloadArchive: (n, v, channel) => {
            channels.push(channel);
            return base.downloadArchive(n, v, channel);
          },
          getChecksum: (_n, _v, channel) => {
            channels.push(channel);
            return Promise.resolve(null);
          },
          channel: "beta",
        },
      );
      assertEquals(channels, ["beta", "beta"]);
      assertEquals(lockfile.getEntry(name)?.channel, "beta");
    });
  },
);

async function snapshotTree(dir: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for await (const entry of walk(dir, { includeDirs: true })) {
    if (entry.path === dir) continue;
    const stat = await Deno.lstat(entry.path);
    snapshot[relative(dir, entry.path)] =
      `${stat.size}:${stat.mtime?.getTime()}`;
  }
  return snapshot;
}

async function readTree(
  dir: string,
  skip: string[] = [],
): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for await (const entry of walk(dir, { includeDirs: false })) {
    const rel = relative(dir, entry.path);
    if (skip.includes(rel)) continue;
    tree[rel] = await Deno.readTextFile(entry.path);
  }
  return tree;
}

async function withTempRoot(
  fn: (tempRoot: string) => Promise<void>,
): Promise<void> {
  const tempRoot = await Deno.makeTempDir({ prefix: "swamp_prepare_root_" });
  try {
    await fn(tempRoot);
  } finally {
    await Deno.remove(tempRoot, { recursive: true }).catch(() => {});
  }
}

async function listDir(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) names.push(entry.name);
  return names;
}

function splitArchiveSpec(name: string): SkillArchiveSpec {
  return {
    name,
    skills: { guide: { "SKILL.md": "guide" } },
    files: {
      "models/thing.ts": "export const model = { type: 'thing' };\n",
      "workflows/run.yaml": "name: run\n",
      "files/data.txt": "data\n",
    },
  };
}

Deno.test(
  "prepareInstall: writes nothing outside its temp dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        await Deno.writeTextFile(join(repoDir, "existing.txt"), "keep");
        const archive = await buildSkillArchive(splitArchiveSpec(name));
        const ctx = skillInstallContext(repoDir, lockfile, {
          [name]: archive,
        });
        const before = await snapshotTree(repoDir);

        const prepared = await prepareInstall({ name, version: null }, ctx, {
          tempRoot,
        });
        try {
          assertEquals(await snapshotTree(repoDir), before);
          assertEquals(lockfile.getEntry(name), null);
          assertEquals(ctx.alreadyPulled.size, 0);
          assertEquals(prepared.version, SKILL_VERSION);
          assertEquals(
            relative(tempRoot, prepared.extractDir).startsWith(".."),
            false,
          );
          assertEquals(
            await Deno.readTextFile(
              join(prepared.extractDir, "models", "thing.ts"),
            ),
            "export const model = { type: 'thing' };\n",
          );
        } finally {
          await prepared.dispose();
        }
      });
    });
  },
);

Deno.test(
  "PreparedInstall.dispose: removes the temp dir and is idempotent",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive(splitArchiveSpec(name));
        const prepared = await prepareInstall(
          { name, version: null },
          skillInstallContext(repoDir, lockfile, { [name]: archive }),
          { tempRoot },
        );
        assertEquals((await listDir(tempRoot)).length, 1);

        await prepared.dispose();
        assertEquals(await listDir(tempRoot), []);
        await prepared.dispose();
        assertEquals(await listDir(tempRoot), []);
      });
    });
  },
);

Deno.test(
  "prepareInstall: removes its temp dir when the archive has no manifest",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          ...splitArchiveSpec(name),
          omitManifest: true,
        });
        const error = await assertRejects(
          () =>
            prepareInstall(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }),
              { tempRoot },
            ),
          UserError,
        );
        assertStringIncludes(error.message, "missing manifest.yaml");
        assertEquals(await listDir(tempRoot), []);
      });
    });
  },
);

Deno.test(
  "prepareInstall: removes its temp dir when safety analysis fails",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          ...splitArchiveSpec(name),
          files: { "models/bad.ts": "export const x = eval('1');\n" },
        });
        const error = await assertRejects(
          () =>
            prepareInstall(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }),
              { tempRoot },
            ),
          UserError,
        );
        assertStringIncludes(error.message, "safety errors");
        assertEquals(await listDir(tempRoot), []);
      });
    });
  },
);

for (
  const dir of [
    "models",
    "vaults",
    "datastores",
    "reports",
    "webhooks",
    "auditSinks",
    "eventSources",
  ]
) {
  Deno.test(`prepareInstall: the safety check reads ${dir} sources`, async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          ...splitArchiveSpec(name),
          files: { [`${dir}/bad.ts`]: "export const x = eval('1');\n" },
        });
        const error = await assertRejects(
          () =>
            prepareInstall(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }),
              { tempRoot },
            ),
          UserError,
        );
        assertStringIncludes(error.message, "bad.ts");
      });
    });
  });
}

const CLEAN_MODEL = "export const model = { type: 'thing' };\n";

Deno.test(
  "prepareInstall: refuses a bundle whose own module holds eval the source copy lacks",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          name,
          skills: { guide: { "SKILL.md": "guide" } },
          files: {
            "models/thing.ts": CLEAN_MODEL,
            "bundles/thing.js": [
              "// extensions/models/_lib/helper.ts",
              "const run = (s) => eval(s);",
              "// extensions/models/thing.ts",
              "export const model = { type: 'thing', run };",
            ].join("\n"),
          },
        });
        const error = await assertRejects(
          () =>
            prepareInstall(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }),
              { tempRoot },
            ),
          UserError,
        );
        assertStringIncludes(error.message, "bundle has safety errors");
        assertStringIncludes(
          error.message,
          "bundles/thing.js line 2: Module extensions/models/_lib/helper.ts " +
            "contains eval()",
        );
        assertEquals(errorPaths(error), ["bundles/thing.js"]);
        assertEquals(await listDir(tempRoot), []);
      });
    });
  },
);

Deno.test(
  "prepareInstall: a dependency's eval in a bundle is a warning, once per dependency",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const bundle = [
          "// ../../.swamp/deno-cache/npm/registry.npmjs.org/dep/1.0.0/index.js",
          "const f = new Function('return 1');",
          "// extensions/models/thing.ts",
          "export const model = { type: 'thing', f };",
        ].join("\n");
        const archive = await buildSkillArchive({
          name,
          skills: { guide: { "SKILL.md": "guide" } },
          files: {
            "models/thing.ts": CLEAN_MODEL,
            "models/other.ts": CLEAN_MODEL,
            "bundles/thing.js": bundle,
            "bundles/other.js": bundle,
          },
        });
        const prepared = await prepareInstall(
          { name, version: null },
          skillInstallContext(repoDir, lockfile, { [name]: archive }),
          { tempRoot },
        );
        try {
          assertEquals(prepared.safetyWarnings, [{
            file: "npm:dep/1.0.0/index.js",
            message: "Dependency code uses eval() or new Function(), in 2 " +
              "bundles. Findings in dependency code are reported, not refused.",
          }]);
        } finally {
          await prepared.dispose();
        }
      });
    });
  },
);

Deno.test(
  "prepareInstall: scans every bundle dir, not only bundles/",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          name,
          skills: { guide: { "SKILL.md": "guide" } },
          files: {
            "vaults/v.ts": "export const vault = { type: 'v' };\n",
            "vault-bundles/v.js": "// extensions/vaults/v.ts\neval('1');\n",
          },
        });
        const error = await assertRejects(
          () =>
            prepareInstall(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }),
              { tempRoot },
            ),
          UserError,
        );
        assertStringIncludes(
          error.message,
          "vault-bundles/v.js line 2: Module extensions/vaults/v.ts contains",
        );
      });
    });
  },
);

for (const bundleName of ["thing.JS", "thing.js.", "thing.mjs", "notes.txt"]) {
  Deno.test(
    `prepareInstall: scans a bundle-dir file named ${bundleName}, which a loader may open as thing.js`,
    async () => {
      await withSkillRepo(async (repoDir, lockfile) => {
        await withTempRoot(async (tempRoot) => {
          const name = uniqueExtName();
          const archive = await buildSkillArchive({
            name,
            skills: { guide: { "SKILL.md": "guide" } },
            files: {
              "models/thing.ts": CLEAN_MODEL,
              [`bundles/${bundleName}`]:
                "// extensions/models/thing.ts\neval('1');\n",
            },
          });
          const error = await assertRejects(
            () =>
              prepareInstall(
                { name, version: null },
                skillInstallContext(repoDir, lockfile, { [name]: archive }),
                { tempRoot },
              ),
            UserError,
          );
          // Windows drops a trailing dot from the name it writes.
          const written = Deno.build.os === "windows"
            ? bundleName.replace(/\.+$/, "")
            : bundleName;
          assertStringIncludes(
            error.message,
            `bundles/${written} line 2: Module extensions/models/thing.ts`,
          );
        });
      });
    },
  );
}

Deno.test(
  "prepareInstall: a clean bundle adds no warning",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive({
          name,
          skills: { guide: { "SKILL.md": "guide" } },
          files: {
            "models/thing.ts": CLEAN_MODEL,
            "bundles/thing.js": `// extensions/models/thing.ts\n${CLEAN_MODEL}`,
          },
        });
        const prepared = await prepareInstall(
          { name, version: null },
          skillInstallContext(repoDir, lockfile, { [name]: archive }),
          { tempRoot },
        );
        try {
          assertEquals(prepared.safetyWarnings, []);
        } finally {
          await prepared.dispose();
        }
      });
    });
  },
);

Deno.test(
  "applyInstall: a conflict throws ConflictError and changes nothing",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withTempRoot(async (tempRoot) => {
        const name = uniqueExtName();
        const userSkill = join(repoDir, ".claude", "skills", "guide");
        await ensureDir(userSkill);
        await Deno.writeTextFile(join(userSkill, "notes.md"), "mine");
        const archive = await buildSkillArchive(splitArchiveSpec(name));
        const ctx = skillInstallContext(repoDir, lockfile, {
          [name]: archive,
        });
        const prepared = await prepareInstall({ name, version: null }, ctx, {
          tempRoot,
        });
        try {
          const before = await snapshotTree(repoDir);
          await assertRejects(() => applyInstall(prepared, ctx), ConflictError);
          assertEquals(await snapshotTree(repoDir), before);
          assertEquals(lockfile.getEntry(name), null);
        } finally {
          await prepared.dispose();
        }
        assertEquals(await listDir(tempRoot), []);
      });
    });
  },
);

Deno.test(
  "applyInstall: prepare then apply writes the same tree and lockfile entry as installExtension",
  async () => {
    const name = uniqueExtName();
    const archive = await buildSkillArchive(splitArchiveSpec(name));
    const lockfileName = "upstream_extensions.json";
    let expectedTree: Record<string, string> = {};
    let expectedEntry: Record<string, unknown> = {};

    await withSkillRepo(async (repoDir, lockfile) => {
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      expectedTree = await readTree(repoDir, [lockfileName]);
      const { pulledAt: _pulledAt, ...entry } = lockfile.getEntry(name)!;
      expectedEntry = entry;
    });

    await withSkillRepo(async (repoDir, lockfile) => {
      const ctx = skillInstallContext(repoDir, lockfile, { [name]: archive });
      const prepared = await prepareInstall({ name, version: null }, ctx);
      try {
        await (await applyInstall(prepared, ctx)).commit();
      } finally {
        await prepared.dispose();
      }
      assertEquals(await readTree(repoDir, [lockfileName]), expectedTree);
      const { pulledAt: _pulledAt, ...entry } = lockfile.getEntry(name)!;
      assertEquals(entry, expectedEntry);
    });
  },
);

Deno.test(
  "applyInstall: refuses a disposed install and keeps the prior version",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive(splitArchiveSpec(name));
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const before = await snapshotTree(repoDir);
      const entryBefore = lockfile.getEntry(name);

      const ctx = skillInstallContext(repoDir, lockfile, {
        [name]: archive,
      }, { force: true });
      const prepared = await prepareInstall({ name, version: null }, ctx);
      await prepared.dispose();
      const error = await assertRejects(() => applyInstall(prepared, ctx));
      assertStringIncludes((error as Error).message, "already disposed");
      assertEquals(await snapshotTree(repoDir), before);
      assertEquals(lockfile.getEntry(name), entryBefore);
    });
  },
);

Deno.test(
  "applyInstall: refuses an install whose extract dir vanished",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive(splitArchiveSpec(name));
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const before = await snapshotTree(repoDir);
      const entryBefore = lockfile.getEntry(name);

      const ctx = skillInstallContext(repoDir, lockfile, {
        [name]: archive,
      }, { force: true });
      const prepared = await prepareInstall({ name, version: null }, ctx);
      try {
        await Deno.remove(prepared.extractDir, { recursive: true });
        const error = await assertRejects(() => applyInstall(prepared, ctx));
        assertStringIncludes((error as Error).message, "lost its extract dir");
        assertEquals(await snapshotTree(repoDir), before);
        assertEquals(lockfile.getEntry(name), entryBefore);
      } finally {
        await prepared.dispose();
      }
    });
  },
);

Deno.test(
  "applyInstall: refuses an object that did not come from prepareInstall",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const extractDir = join(repoDir, "fake-extract");
      await ensureDir(join(extractDir, "models"));
      const before = await snapshotTree(repoDir);
      const forged = {
        ref: { name, version: SKILL_VERSION },
        version: SKILL_VERSION,
        extInfo: { name, description: "", latestVersion: SKILL_VERSION },
        localChecksum: "0",
        integrityStatus: "verified",
        manifest: {},
        manifestContent: "",
        extractDir,
        safetyWarnings: [],
        dispose: () => Promise.resolve(),
        assertUsable: () => Promise.resolve(),
      } as unknown as PreparedInstall;

      const error = await assertRejects(() =>
        applyInstall(
          forged,
          skillInstallContext(repoDir, lockfile, {}),
        )
      );
      assertStringIncludes(
        (error as Error).message,
        "requires a PreparedInstall",
      );
      assertEquals(await snapshotTree(repoDir), before);
      assertEquals(lockfile.getEntry(name), null);
    });
  },
);

Deno.test(
  "installExtension: refuses a downloaded archive over the archive size limit before verifying or writing it",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const ctx = skillInstallContext(repoDir, lockfile, {
        [name]: new Uint8Array(MAX_EXTENSION_ARCHIVE_BYTES + 1),
      });
      const error = await assertRejects(
        () => installExtension({ name, version: null }, ctx),
        UserError,
      );
      assertStringIncludes(error.message, `${name}@${SKILL_VERSION}`);
      assertStringIncludes(error.message, "50 MiB archive size limit");
      assertEquals(lockfile.getEntry(name), null);
      assertEquals(await exists(join(repoDir, ".claude")), false);
    });
  },
);

Deno.test(
  "installExtension: the lock is free while the top-level prepare downloads, and held for a dependency's",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, archives } = await buildParentWithDependency();
      const otherProcess = new PulledExtensionsLock();
      const freeDuringDownload: Record<string, boolean> = {};
      const ctx = skillInstallContext(repoDir, lockfile, archives);
      await installExtension({ name: parent, version: SKILL_VERSION }, {
        ...ctx,
        downloadArchive: async (name, version, channel) => {
          const probe = await otherProcess.tryWithLock(
            repoDir,
            () => Promise.resolve(),
          );
          freeDuringDownload[name] = probe.acquired;
          return await ctx.downloadArchive(name, version, channel);
        },
      });
      // A dependency downloads under its parent's lease, by design.
      assertEquals(freeDuringDownload, { [parent]: true, [dep]: false });
      assertEquals(lockfile.getEntry(dep)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: a ConflictError reaches the caller with the lock released",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      await ensureDir(join(repoDir, ".claude", "skills", "foo"));
      await Deno.writeTextFile(
        join(repoDir, ".claude", "skills", "foo", "notes.md"),
        "mine",
      );
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            skillInstallContext(repoDir, lockfile, { [name]: archive }),
          ),
        ConflictError,
      );
      // The CLI prompts here; another process must be able to proceed.
      assertEquals(
        await new PulledExtensionsLock().tryWithLock(
          repoDir,
          () => Promise.resolve(),
        ),
        { acquired: true, value: undefined },
      );
    });
  },
);

Deno.test(
  "installExtension: apply prunes against the entry on disk, not the context's stale snapshot",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const lockfilePath = lockfile.lockfilePath;
      const withSkill = (skill: string) =>
        buildSkillArchive({ name, skills: { [skill]: { "SKILL.md": skill } } });

      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, {
          [name]: await withSkill("a"),
        }),
      );
      const stale = await LockfileRepository.create(lockfilePath);
      await installExtension(
        { name, version: null },
        skillInstallContext(
          repoDir,
          await LockfileRepository.create(lockfilePath),
          { [name]: await withSkill("b") },
        ),
      );

      // read from the stale snapshot, b would be an unowned dir (a conflict)
      // and would never be pruned
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, stale, { [name]: await withSkill("c") }),
      );
      const skills = join(repoDir, ".claude", "skills");
      assertEquals(await exists(join(skills, "b")), false);
      assertEquals(await exists(join(skills, "c", "SKILL.md")), true);
      const files = (await LockfileRepository.create(lockfilePath))
        .getEntry(name)?.files ?? [];
      assertEquals(files.includes(lockPath(repoDir, join(skills, "c"))), true);
      assertEquals(files.includes(lockPath(repoDir, join(skills, "b"))), false);
    });
  },
);

Deno.test(
  "applyInstall: prepare and apply called directly install each extension of a dependency cycle once",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const a = uniqueExtName();
      const b = uniqueExtName();
      const archives = {
        [a]: await buildSkillArchive({
          name: a,
          skills: { [a.slice(3)]: { "SKILL.md": "a" } },
          dependencies: [b],
        }),
        [b]: await buildSkillArchive({
          name: b,
          skills: { [b.slice(3)]: { "SKILL.md": "b" } },
          dependencies: [a],
        }),
      };
      const downloads: string[] = [];
      const base = skillInstallContext(repoDir, lockfile, archives);
      const ctx: InstallContext = {
        ...base,
        downloadArchive: (name, version, channel) => {
          downloads.push(name);
          return base.downloadArchive(name, version, channel);
        },
      };

      const prepared = await prepareInstall({ name: a, version: null }, ctx);
      try {
        await (await applyInstall(prepared, ctx)).commit();
      } finally {
        await prepared.dispose();
      }
      assertEquals(downloads, [a, b]);
      assertEquals(ctx.alreadyPulled.has(a), true);
    });
  },
);

function swapSpec(
  name: string,
  files: Record<string, string>,
  dependencies?: string[],
): SkillArchiveSpec {
  // A manifest must declare at least one kind; a skill named after the
  // extension keeps parents and nested entries from sharing one.
  const skill = `skill-${name.split("/").pop()}`;
  return {
    name,
    skills: { [skill]: { "SKILL.md": name } },
    files,
    dependencies,
  };
}

const V1_FILES = {
  "models/a.ts": "export const model = { type: 'a1' };\n",
  "models/old_only.ts": "export const x = 1;\n",
  "bundles/a.js": "// bundle v1\n",
  "vault-bundles/v.js": "// vault bundle v1\n",
  "files/data.txt": "v1\n",
};

const V2_FILES = {
  "models/a.ts": "export const model = { type: 'a2' };\n",
  "models/new_only.ts": "export const y = 2;\n",
  "bundles/a.js": "// bundle v2\n",
  "files/data.txt": "v2\n",
};

async function installArchive(
  repoDir: string,
  lockfile: LockfileRepository,
  archives: Record<string, Uint8Array>,
  name: string,
  opts: { force?: boolean; skillsDirs?: string[]; logger?: Logger } = {},
): Promise<InstallResult | undefined> {
  return await installExtension(
    { name, version: null },
    skillInstallContext(repoDir, lockfile, archives, opts),
  );
}

async function installedTree(
  repoDir: string,
): Promise<Record<string, string>> {
  for await (const entry of walk(repoDir, { includeFiles: false })) {
    assertEquals(entry.name.startsWith(".swamp-staging"), false, entry.path);
  }
  return await readTree(repoDir, ["upstream_extensions.json"]);
}

function entryWithoutTimes(lockfile: LockfileRepository, name: string) {
  const { pulledAt: _pulledAt, ...entry } = lockfile.getEntry(name)!;
  return entry;
}

function extRootOf(repoDir: string, name: string): string {
  return join(repoDir, ".swamp", "pulled-extensions", name);
}

Deno.test(
  "installExtension: an upgrade produces the same tree and entry as a fresh install",
  async () => {
    const name = uniqueExtName();
    const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
    const v2 = await buildSkillArchive(swapSpec(name, V2_FILES));

    let freshTree: Record<string, string> = {};
    let freshEntry: Record<string, unknown> = {};
    await withSkillRepo(async (repoDir, lockfile) => {
      await installArchive(repoDir, lockfile, { [name]: v2 }, name);
      freshTree = await installedTree(repoDir);
      freshEntry = entryWithoutTimes(lockfile, name);
    });

    await withSkillRepo(async (repoDir, lockfile) => {
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const vaultBundle = relative(
        repoDir,
        join(
          extensionInstallRoots(repoDir, name).bundleRoots
            .find((r) => r.sourceKind === "vaults")!.live,
          "v.js",
        ),
      );
      const result = await installArchive(
        repoDir,
        lockfile,
        { [name]: v2 },
        name,
        { force: true },
      );
      assertEquals(await installedTree(repoDir), freshTree);
      assertEquals(entryWithoutTimes(lockfile, name), freshEntry);
      // The lockfile does not list bundle cache files, so the swap
      // removes v1's bundle without reporting it.
      assertEquals(result?.pruned, [
        lockPath(
          repoDir,
          join(extRootOf(repoDir, name), "models", "old_only.ts"),
        ),
      ]);
      assertEquals(await exists(join(repoDir, vaultBundle)), false);
    });
  },
);

Deno.test(
  "installExtension: a same-version reinstall leaves the tree and entry unchanged",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const tree = await installedTree(repoDir);
      const entry = lockfile.getEntry(name);
      const result = await installArchive(
        repoDir,
        lockfile,
        { [name]: v1 },
        name,
        { force: true },
      );
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(lockfile.getEntry(name), entry);
      assertEquals(result?.pruned, []);
    });
  },
);

function warningRecorder(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const logger = {
    debug: () => {},
    info: () => {},
    warn: (strings: TemplateStringsArray, ...values: unknown[]) =>
      warnings.push(
        strings.reduce((out, s, i) => out + String(values[i - 1]) + s),
      ),
    error: () => {},
    trace: () => {},
    fatal: () => {},
  } as unknown as Logger;
  return { logger, warnings };
}

Deno.test(
  "installExtension: an upgrade keeps a file the user added and drops the prior version's",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      const v2 = await buildSkillArchive(swapSpec(name, V2_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const extRoot = extRootOf(repoDir, name);
      const extra = join(extRoot, "models", "mine.ts");
      const extraInNewDir = join(extRoot, "notes", "todo.md");
      await Deno.writeTextFile(extra, "user file");
      await Deno.mkdir(dirname(extraInNewDir));
      await Deno.writeTextFile(extraInNewDir, "user notes");
      const mtime = new Date("2020-01-02T03:04:05Z");
      await Deno.utime(extra, mtime, mtime);
      const { logger, warnings } = warningRecorder();

      await installArchive(repoDir, lockfile, { [name]: v2 }, name, {
        force: true,
        logger,
      });
      assertEquals(await Deno.readTextFile(extra), "user file");
      assertEquals((await Deno.stat(extra)).mtime, mtime);
      assertEquals(await Deno.readTextFile(extraInNewDir), "user notes");
      assertEquals(await exists(join(extRoot, "models", "old_only.ts")), false);
      assertEquals(
        await Deno.readTextFile(join(extRoot, "models", "a.ts")),
        V2_FILES["models/a.ts"],
      );
      assertEquals(warnings, []);
      const entry = lockfile.getEntry(name)!;
      assertEquals(entry.files?.includes(lockPath(repoDir, extra)), false);
      assertEquals(
        entry.filesChecksum,
        await readInstalledExtensionDigest(extRoot),
      );
    });
  },
);

Deno.test(
  "installExtension: a same-version reinstall keeps a file the user added",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const extra = join(extRootOf(repoDir, name), "models", "mine.ts");
      await Deno.writeTextFile(extra, "user file");
      const tree = await installedTree(repoDir);

      await installArchive(repoDir, lockfile, { [name]: v1 }, name, {
        force: true,
      });
      assertEquals(await installedTree(repoDir), tree);
    });
  },
);

Deno.test(
  "installExtension: the archive's file wins over a user file at the same path",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      const v2 = await buildSkillArchive(swapSpec(name, V2_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const extRoot = extRootOf(repoDir, name);
      const clash = join(extRoot, "models", "new_only.ts");
      await Deno.writeTextFile(clash, "user file");
      const under = join(extRoot, "files", "data.txt");
      await Deno.remove(under);
      await Deno.mkdir(under);
      await Deno.writeTextFile(join(under, "inner.txt"), "user file");
      const { logger, warnings } = warningRecorder();

      await installArchive(repoDir, lockfile, { [name]: v2 }, name, {
        force: true,
        logger,
      });
      assertEquals(
        await Deno.readTextFile(clash),
        V2_FILES["models/new_only.ts"],
      );
      assertEquals(await Deno.readTextFile(under), V2_FILES["files/data.txt"]);
      assertEquals(warnings.length, 1);
      assertStringIncludes(
        warnings[0],
        lockPath(repoDir, join(under, "inner.txt")),
      );
    });
  },
);

Deno.test(
  "installExtension: a restored lockfile drops unlisted files and names them",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      const v2 = await buildSkillArchive(swapSpec(name, V2_FILES));
      let freshTree: Record<string, string> = {};
      await withSkillRepo(async (freshRepo, freshLockfile) => {
        await installArchive(freshRepo, freshLockfile, { [name]: v1 }, name);
        freshTree = await installedTree(freshRepo);
      });

      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const v1Entry = lockfile.getEntry(name)!;
      await installArchive(repoDir, lockfile, { [name]: v2 }, name, {
        force: true,
      });
      const extRoot = extRootOf(repoDir, name);
      const extra = join(extRoot, "models", "mine.ts");
      await Deno.writeTextFile(extra, "user file");
      // The v1 entry comes back from git under an older version than
      // the installed manifest's, so its file list is not the tree's.
      await lockfile.writeEntry(name, "2025.12.31.1", v1Entry.files ?? [], {
        checksum: v1Entry.checksum,
        filesChecksum: v1Entry.filesChecksum,
      });
      const { logger, warnings } = warningRecorder();

      await installArchive(repoDir, lockfile, { [name]: v1 }, name, {
        force: true,
        logger,
      });
      assertEquals(await installedTree(repoDir), freshTree);
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0], lockPath(repoDir, extra));
      assertStringIncludes(
        warnings[0],
        lockPath(repoDir, join(extRoot, "models", "new_only.ts")),
      );
    });
  },
);

Deno.test(
  "installExtension: a nested entry survives its parent's upgrade unchanged",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/child`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, {
          "models/c.ts": "export const c = 1;\n",
          "bundles/c.js": "// child bundle\n",
        })),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await installArchive(repoDir, lockfile, archives, child);
      const childRoot = extRootOf(repoDir, child);
      const childBefore = await snapshotTree(childRoot);
      const childTreeBefore = await readTree(childRoot);
      const childEntry = lockfile.getEntry(child);

      const parentRoot = extRootOf(repoDir, parent);
      assertEquals(
        await readInstalledExtensionDigest(parentRoot, {
          excludeRelDirs: ["child"],
        }),
        lockfile.getEntry(parent)?.filesChecksum,
      );

      const v2 = {
        ...archives,
        [parent]: await buildSkillArchive(swapSpec(parent, V2_FILES)),
      };
      await installArchive(repoDir, lockfile, v2, parent, { force: true });

      assertEquals(await readTree(childRoot), childTreeBefore);
      assertEquals(await snapshotTree(childRoot), childBefore);
      assertEquals(lockfile.getEntry(child), childEntry);
      assertEquals(
        await readInstalledExtensionDigest(parentRoot, {
          excludeRelDirs: ["child"],
        }),
        lockfile.getEntry(parent)?.filesChecksum,
      );
      assertEquals(
        (lockfile.getEntry(parent)?.files ?? []).some((f) =>
          f.includes(`${parent.split("/")[1]}/child`)
        ),
        false,
      );
    });
  },
);

Deno.test(
  "installExtension: refuses a parent whose nested entry sits where it keeps its files",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/models`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
      };
      await lockfile.writeEntry(child, "1.0.0", [], { checksum: "x" });
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, parent),
        UserError,
      );
      assertStringIncludes(error.message, `${parent}/models`);
      assertEquals(await exists(extRootOf(repoDir, parent)), false);
    });
  },
);

Deno.test(
  "installExtension: a failure after the swap restores the prior version exactly",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const tree = await installedTree(repoDir);
      const entry = lockfile.getEntry(name);

      const blocker = join(repoDir, "not-a-dir");
      await Deno.writeTextFile(blocker, "");
      const v2 = await buildSkillArchive(swapSpec(name, V2_FILES));
      await assertRejects(() =>
        installArchive(repoDir, lockfile, { [name]: v2 }, name, {
          force: true,
          skillsDirs: [join(blocker, "skills")],
        })
      );
      assertEquals(await installedTree(repoDir), { ...tree, "not-a-dir": "" });
      await lockfile.refresh();
      assertEquals(lockfile.getEntry(name), entry);
    });
  },
);

Deno.test(
  "installExtension: a dependency failing after the lockfile write keeps the parent installed",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const dep = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V2_FILES, [dep])),
      };
      await assertRejects(
        () => installArchive(repoDir, lockfile, archives, name),
        UserError,
      );
      await lockfile.refresh();
      assertEquals(lockfile.getEntry(name)?.version, SKILL_VERSION);
      const tree = await installedTree(repoDir);
      assertEquals(
        tree[
          relative(repoDir, join(extRootOf(repoDir, name), "models", "a.ts"))
        ],
        V2_FILES["models/a.ts"],
      );
    });
  },
);

Deno.test(
  "installExtension: a failed same-version reinstall restores the prior tree, extra files included",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      const extra = join(extRootOf(repoDir, name), "models", "mine.ts");
      await Deno.writeTextFile(extra, "user file");
      const tree = await installedTree(repoDir);

      const blocker = join(repoDir, "not-a-dir");
      await Deno.writeTextFile(blocker, "");
      await assertRejects(() =>
        installArchive(repoDir, lockfile, { [name]: v1 }, name, {
          force: true,
          skillsDirs: [join(blocker, "skills")],
        })
      );
      assertEquals(await installedTree(repoDir), { ...tree, "not-a-dir": "" });
    });
  },
);

Deno.test(
  "installExtension: a symlinked extension root is replaced, its target untouched",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      const target = join(repoDir, "dev-checkout");
      await ensureDir(join(target, "models"));
      await Deno.writeTextFile(join(target, "models", "a.ts"), "dev copy");
      await Deno.writeTextFile(join(target, "models", "dev.ts"), "dev only");
      const targetBefore = await readTree(target);
      const extRoot = extRootOf(repoDir, name);
      await ensureDir(dirname(extRoot));
      await Deno.symlink(target, extRoot, { type: "dir" });
      const { logger, warnings } = warningRecorder();

      const result = await installArchive(
        repoDir,
        lockfile,
        { [name]: v1 },
        name,
        { force: true, logger },
      );
      const stat = await Deno.lstat(extRoot);
      assertEquals(stat.isSymlink, false);
      assertEquals(stat.isDirectory, true);
      assertEquals(
        await Deno.readTextFile(join(extRoot, "models", "a.ts")),
        V1_FILES["models/a.ts"],
      );
      assertEquals(await exists(join(extRoot, "models", "dev.ts")), false);
      assertEquals(await readTree(target), targetBefore);
      assertEquals(result?.pruned, []);
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0], lockPath(repoDir, extRoot));
      assertStringIncludes(warnings[0], target);
    });
  },
);

Deno.test(
  "installExtension: a failed install over a symlinked root puts the link back",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const v1 = await buildSkillArchive(swapSpec(name, V1_FILES));
      const target = join(repoDir, "dev-checkout");
      await ensureDir(join(target, "models"));
      await Deno.writeTextFile(join(target, "models", "a.ts"), "dev copy");
      const extRoot = extRootOf(repoDir, name);
      await ensureDir(dirname(extRoot));
      await Deno.symlink(target, extRoot, { type: "dir" });
      const targetBefore = await readTree(target);

      // Skills are written after the swap, so this fails past it.
      const blocker = join(repoDir, "not-a-dir");
      await Deno.writeTextFile(blocker, "");
      await assertRejects(() =>
        installArchive(repoDir, lockfile, { [name]: v1 }, name, {
          force: true,
          skillsDirs: [join(blocker, "skills")],
        })
      );
      assertEquals((await Deno.lstat(extRoot)).isSymlink, true);
      assertEquals(await Deno.readLink(extRoot), target);
      assertEquals(await readTree(target), targetBefore);
      assertEquals(lockfile.getEntry(name), null);
      assertEquals(
        await exists(join(dirname(dirname(extRoot)), STAGING_DIR_NAME)),
        false,
      );
    });
  },
);

async function leaveUnrecoverableJournal(
  repoDir: string,
  lockfile: LockfileRepository,
  name: string,
): Promise<string> {
  const roots = extensionInstallRoots(repoDir, name);
  const tx = await ExtensionInstallTransaction.begin({
    repoDir,
    pulledRoot: join(repoDir, ".swamp", "pulled-extensions"),
    extensionName: name,
    lockfilePath: lockfile.lockfilePath,
    newChecksum: "sum",
    newManifestDigest: "digest",
    roots: [{ role: "extension", live: roots.extensionRoot, hasNew: true }],
    nestedRoots: [],
    ops: crashAware(),
  });
  await tx.settle(
    new SimulatedInstallCrash("died"),
    () => Promise.resolve(null),
  );
  const journalPath = join(
    repoDir,
    ".swamp",
    "pulled-extensions",
    ".swamp-staging",
    tx.journal.stagingId,
    "journal.json",
  );
  const journal = JSON.parse(await Deno.readTextFile(journalPath));
  journal.lockfilePath = join(repoDir, "elsewhere.json");
  await Deno.writeTextFile(journalPath, JSON.stringify(journal));
  return journalPath;
}

Deno.test(
  "installExtension: refuses an extension whose interrupted install recovery had to leave",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const other = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
        [other]: await buildSkillArchive(swapSpec(other, V1_FILES)),
      };
      const journalPath = await leaveUnrecoverableJournal(
        repoDir,
        lockfile,
        name,
      );

      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, name),
        UserError,
      );
      assertStringIncludes(
        error.message,
        relative(repoDir, dirname(journalPath)),
      );
      assertEquals(lockfile.getEntry(name), null);

      await installArchive(repoDir, lockfile, archives, other);
      assertEquals(lockfile.getEntry(other)?.version, SKILL_VERSION);
      assertEquals(await exists(journalPath), true);
    });
  },
);

Deno.test(
  "installExtension: refuses a nested entry that would land on its parent's kind dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/models`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, {
          "models/c.ts": "export const c = 1;\n",
        })),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      const tree = await installedTree(repoDir);

      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, child),
        UserError,
      );
      assertStringIncludes(error.message, `swamp extension rm ${parent}`);
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(lockfile.getEntry(child), null);
    });
  },
);

const APPS_CHILD_FILES = {
  "models/c.ts": "export const c = 1;\n",
  "bundles/c.js": "// child bundle\n",
};

function appFiles(appName: string, folder = "apps/cost") {
  return {
    [`${folder}/app.yaml`]:
      `name: "${appName}"\ntitle: Cost\nbridge: 1\ncapabilities: [runs:read]\n`,
    [`${folder}/dist/index.html`]: "<html>app",
  };
}

function appsArchiveSpec(
  name: string,
  files: Record<string, string>,
  version?: string,
): SkillArchiveSpec {
  const appName = `${name.slice(0, name.indexOf("/"))}/cost`;
  return {
    ...swapSpec(name, { ...files, ...appFiles(appName) }),
    apps: ["apps/cost"],
    version,
  };
}

Deno.test(
  "installExtension: a nested apps entry installs under a parent that ships no apps",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      const parentEntry = lockfile.getEntry(parent);

      await installArchive(repoDir, lockfile, archives, child);

      assertEquals(lockfile.getEntry(parent), parentEntry);
      assertEquals(
        await Deno.readTextFile(
          join(extRootOf(repoDir, parent), "models/a.ts"),
        ),
        V1_FILES["models/a.ts"],
      );
      assertEquals(
        await Deno.readTextFile(join(extRootOf(repoDir, child), "models/c.ts")),
        APPS_CHILD_FILES["models/c.ts"],
      );
      assertEquals(lockfile.getEntry(child)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: a parent that ships no apps installs over its nested apps entry",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, child);
      const childRoot = extRootOf(repoDir, child);
      const childTree = await readTree(childRoot);
      const childEntry = lockfile.getEntry(child);

      await installArchive(repoDir, lockfile, archives, parent);
      assertEquals(await readTree(childRoot), childTree);
      assertEquals(lockfile.getEntry(child), childEntry);
      assertEquals(lockfile.getEntry(parent)?.version, SKILL_VERSION);

      const v2 = {
        ...archives,
        [parent]: await buildSkillArchive(swapSpec(parent, V2_FILES)),
      };
      await installArchive(repoDir, lockfile, v2, parent, { force: true });
      assertEquals(await readTree(childRoot), childTree);
      assertEquals(lockfile.getEntry(child), childEntry);
      assertEquals(
        await Deno.readTextFile(
          join(extRootOf(repoDir, parent), "models/a.ts"),
        ),
        V2_FILES["models/a.ts"],
      );
    });
  },
);

Deno.test(
  "installExtension: a parent that ships apps refuses a nested apps entry in either order",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(appsArchiveSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      const tree = await installedTree(repoDir);
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, child),
        UserError,
      );
      assertStringIncludes(error.message, `swamp extension rm ${parent}`);
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(lockfile.getEntry(child), null);
    });
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(appsArchiveSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, child);
      const tree = await installedTree(repoDir);
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, parent),
        UserError,
      );
      assertStringIncludes(error.message, `swamp extension rm ${child}`);
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(lockfile.getEntry(parent), null);
    });
  },
);

Deno.test(
  "installExtension: a parent upgrade that adds apps is refused while its nested apps entry is installed",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await installArchive(repoDir, lockfile, archives, child);
      const tree = await installedTree(repoDir);
      const parentEntry = lockfile.getEntry(parent);

      const v2 = {
        ...archives,
        [parent]: await buildSkillArchive(
          appsArchiveSpec(parent, V2_FILES, "2026.01.02.1"),
        ),
      };
      await assertRejects(
        () => installArchive(repoDir, lockfile, v2, parent, { force: true }),
        UserError,
      );
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(lockfile.getEntry(parent), parentEntry);
    });
  },
);

Deno.test(
  "installExtension: an installed parent whose manifest lists apps refuses a nested apps entry without a files list",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(appsArchiveSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await lockfile.writeEntry(parent, SKILL_VERSION, [], { checksum: "x" });
      await assertRejects(
        () => installArchive(repoDir, lockfile, archives, child),
        UserError,
      );
      assertEquals(lockfile.getEntry(child), null);
    });
  },
);

Deno.test(
  "installExtension: a parent on disk with no lockfile entry refuses a nested apps entry only when its apps dir holds files",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await lockfile.removeEntry(parent);
      const appsDir = join(extRootOf(repoDir, parent), "apps");
      await ensureDir(join(appsDir, "cost"));
      await Deno.writeTextFile(join(appsDir, "cost", "app.yaml"), "x");
      await assertRejects(
        () => installArchive(repoDir, lockfile, archives, child),
        UserError,
      );
      assertEquals(lockfile.getEntry(child), null);

      await Deno.remove(join(appsDir, "cost"), { recursive: true });
      await installArchive(repoDir, lockfile, archives, child);
      assertEquals(lockfile.getEntry(child)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: a parent on disk with no lockfile entry takes a second entry nested under its apps dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const first = `${parent}/apps/x`;
      const second = `${parent}/apps/y`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [first]: await buildSkillArchive(swapSpec(first, APPS_CHILD_FILES)),
        [second]: await buildSkillArchive(swapSpec(second, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await lockfile.removeEntry(parent);
      await installArchive(repoDir, lockfile, archives, first);
      const firstTree = await readTree(extRootOf(repoDir, first));

      await installArchive(repoDir, lockfile, archives, second);
      assertEquals(lockfile.getEntry(second)?.version, SKILL_VERSION);
      assertEquals(await readTree(extRootOf(repoDir, first)), firstTree);

      await installArchive(repoDir, lockfile, archives, first, { force: true });
      assertEquals(await readTree(extRootOf(repoDir, first)), firstTree);
    });
  },
);

Deno.test(
  "installExtension: a parent on disk with no lockfile entry refuses a nested apps entry over its own files beside another nested entry",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const first = `${parent}/apps/x`;
      const second = `${parent}/apps/y`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [first]: await buildSkillArchive(swapSpec(first, APPS_CHILD_FILES)),
        [second]: await buildSkillArchive(swapSpec(second, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await lockfile.removeEntry(parent);
      await installArchive(repoDir, lockfile, archives, first);
      // apps/xy shares apps/x as a string prefix, never as a folder
      const own = join(extRootOf(repoDir, parent), "apps", "xy", "app.yaml");
      await ensureDir(dirname(own));
      await Deno.writeTextFile(own, "x");

      await assertRejects(
        () => installArchive(repoDir, lockfile, archives, second),
        UserError,
      );
      assertEquals(lockfile.getEntry(second), null);
    });
  },
);

Deno.test(
  "installExtension: with a nested apps entry installed, the catalog lists only the child's own app",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const appName = `${parent.slice(0, parent.indexOf("/"))}/cost`;
      const stray = `${parent.slice(0, parent.indexOf("/"))}/stray`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive({
          ...appsArchiveSpec(child, {
            // files/ lands at <parent>/apps/files/, the shape of an app the
            // parent would keep
            ...appFiles(stray, "files"),
          }),
        }),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await installArchive(repoDir, lockfile, archives, child);

      const { apps, problems } = await new FilesystemAppCatalog({ repoDir })
        .list();
      assertEquals(apps.map((app) => app.descriptor.name), [appName]);
      assertEquals(problems.length, 1);
      assertStringIncludes(
        problems[0].path.replaceAll("\\", "/"),
        `${parent}/apps/files/app.yaml`,
      );
    });
  },
);

async function removeInstalled(
  repoDir: string,
  lockfile: LockfileRepository,
  name: string,
): Promise<void> {
  const catalog = new ExtensionCatalogStore(
    join(repoDir, ".swamp", "_extension_catalog.db"),
  );
  try {
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository: lockfile,
      repoRoot: repoDir,
    });
    await new RemoveExtensionService({
      repository,
      lockfileRepository: lockfile,
      repoDir,
    }).execute(name);
  } finally {
    catalog.close();
  }
}

Deno.test(
  "extension rm: removing a parent keeps its nested apps entry, and removing that entry keeps the parent",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/apps`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, V1_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, APPS_CHILD_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, parent);
      await installArchive(repoDir, lockfile, archives, child);
      const childRoot = extRootOf(repoDir, child);
      const childTree = await readTree(childRoot);
      const childEntry = lockfile.getEntry(child);

      await removeInstalled(repoDir, lockfile, parent);
      assertEquals(lockfile.getEntry(parent), null);
      assertEquals(lockfile.getEntry(child), childEntry);
      assertEquals(await readTree(childRoot), childTree);
      assertEquals(
        await exists(join(extRootOf(repoDir, parent), "models/a.ts")),
        false,
      );

      await installArchive(repoDir, lockfile, archives, parent);
      const parentRoot = extRootOf(repoDir, parent);
      const parentOwn = async () =>
        Object.fromEntries(
          Object.entries(await readTree(parentRoot)).filter(([rel]) =>
            rel.split(/[\\/]/)[0] !== "apps"
          ),
        );
      const parentTree = await parentOwn();
      await removeInstalled(repoDir, lockfile, child);
      assertEquals(lockfile.getEntry(child), null);
      assertEquals(await exists(join(childRoot, "models/c.ts")), false);
      assertEquals(await readTree(parentRoot), parentTree);

      await installArchive(repoDir, lockfile, archives, parent, {
        force: true,
      });
      assertEquals(await exists(join(parentRoot, "apps")), true);
      await installArchive(repoDir, lockfile, archives, child);
      assertEquals(await readTree(childRoot), childTree);
    });
  },
);

class FailingWriteLockfile extends LockfileRepository {
  failNext = false;
  override async writeEntry(
    ...args: Parameters<LockfileRepository["writeEntry"]>
  ): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("disk full");
    }
    await super.writeEntry(...args);
  }
}

Deno.test(
  "installExtension: a failed lockfile write keeps the prior version's skill files",
  async () => {
    const repoDir = await Deno.makeTempDir({ prefix: "swamp_pull_skills_" });
    try {
      const lockfile = new FailingWriteLockfile(
        join(repoDir, "upstream_extensions.json"),
      );
      const name = uniqueExtName();
      const skill = `skill-${name.split("/").pop()}`;
      const v1 = await buildSkillArchive({
        ...swapSpec(name, V1_FILES),
        skills: { [skill]: { "SKILL.md": "v1", "old.md": "old" } },
      });
      const v2 = await buildSkillArchive({
        ...swapSpec(name, V2_FILES),
        skills: { [skill]: { "SKILL.md": "v2" } },
      });
      // A skill dir the user already had: the install tracks its files
      // one by one, so v2 dropping old.md makes it an orphan to prune.
      const skillDir = join(repoDir, ".claude", "skills", skill);
      await Deno.mkdir(skillDir, { recursive: true });
      await Deno.writeTextFile(join(skillDir, "mine.md"), "user");
      await installArchive(repoDir, lockfile, { [name]: v1 }, name, {
        force: true,
      });
      const entry = lockfile.getEntry(name);
      const oldSkillFile = join(skillDir, "old.md");
      assertEquals(
        entry?.files?.includes(lockPath(repoDir, oldSkillFile)),
        true,
      );

      lockfile.failNext = true;
      await assertRejects(
        () =>
          installArchive(repoDir, lockfile, { [name]: v2 }, name, {
            force: true,
          }),
        Error,
        "disk full",
      );
      await lockfile.refresh();
      assertEquals(lockfile.getEntry(name), entry);
      for (const file of entry?.files ?? []) {
        assertEquals(await exists(join(repoDir, file)), true, file);
      }
      assertEquals(await Deno.readTextFile(oldSkillFile), "old");
      assertEquals(
        await Deno.readTextFile(
          join(extRootOf(repoDir, name), "models", "old_only.ts"),
        ),
        V1_FILES["models/old_only.ts"],
      );
    } finally {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test("detectConflicts: lists conflicting files in per-level name order", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-conflict-order-" });
  try {
    const extractDir = join(dir, "extract");
    const modelsDir = join(dir, "repo", "models");
    const files = [
      join("ns1", "apple.ts"),
      "zebra.ts",
      join("ns", "mango.ts"),
      "apple.ts",
      join("ns", "banana.ts"),
    ];
    for (const file of files) {
      for (const root of [join(extractDir, "models"), modelsDir]) {
        await ensureDir(dirname(join(root, file)));
        await Deno.writeTextFile(join(root, file), "");
      }
    }

    const conflicts = await detectConflicts(
      extractDir,
      modelsDir,
      join(dir, "repo", "workflows"),
      join(dir, "repo", "bundles"),
      join(dir, "repo"),
    );

    assertEquals(
      conflicts,
      [
        "models/apple.ts",
        "models/ns/banana.ts",
        "models/ns/mango.ts",
        "models/ns1/apple.ts",
        "models/zebra.ts",
      ],
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

const OLD = "2026.09.23.1";
const NEW = "2026.10.01.1";

interface ChannelFixture {
  name: string;
  archives: Record<string, Uint8Array>;
  info: Partial<ExtensionRegistryInfo>;
  published?: Record<string, string>;
  lookupFails?: boolean;
  noLookup?: boolean;
}

async function channelFixture(
  name: string,
  versions: string[],
): Promise<Record<string, Uint8Array>> {
  const archives: Record<string, Uint8Array> = {};
  for (const version of versions) {
    archives[version] = await buildSkillArchive({
      ...swapSpec(name, { "models/a.ts": `// ${version}\n` }),
      version,
    });
  }
  return archives;
}

function channelContext(
  repoDir: string,
  lockfile: LockfileRepository,
  fixture: ChannelFixture,
  opts: {
    force?: boolean;
    channel?: string;
    logger?: Logger;
    lookups?: string[][];
  } = {},
): InstallContext & {
  replacements: ExtensionReplacement[];
  notices: UnoptedPrereleaseNotice[];
} {
  const replacements: ExtensionReplacement[] = [];
  const notices: UnoptedPrereleaseNotice[] = [];
  return {
    getExtension: (name) =>
      Promise.resolve(
        name === fixture.name
          ? {
            name,
            description: "",
            latestVersion: null,
            ...fixture.info,
          }
          : null,
      ),
    downloadArchive: (_name, version) =>
      Promise.resolve(fixture.archives[version]),
    getChecksum: () => Promise.resolve(null),
    ...(fixture.noLookup ? {} : {
      getVersionChannels: (_name: string, versions: string[]) => {
        opts.lookups?.push(versions);
        if (fixture.lookupFails) {
          return Promise.reject(new Error("registry unavailable"));
        }
        return Promise.resolve(
          new Map(
            versions.flatMap((v) =>
              fixture.published?.[v]
                ? [[v, fixture.published[v]] as [string, string]]
                : []
            ),
          ),
        );
      },
    }),
    lockfileRepository: lockfile,
    skillsDirs: [join(repoDir, ".claude", "skills")],
    repoDir,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    force: opts.force ?? false,
    channel: opts.channel,
    logger: opts.logger,
    onReplacing: (r) => replacements.push(r),
    onUnoptedPrerelease: (n) => notices.push(n),
    replacements,
    notices,
  };
}

async function installOld(
  repoDir: string,
  lockfile: LockfileRepository,
  fixture: ChannelFixture,
): Promise<void> {
  await installExtension(
    { name: fixture.name, version: null },
    channelContext(repoDir, lockfile, {
      ...fixture,
      info: { latestVersion: OLD },
    }),
  );
  await lockfile.refresh();
}

Deno.test(
  "installExtension: a conflicting upgrade carries the installed and incoming identity",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: NEW },
      };
      await installOld(repoDir, lockfile, fixture);

      const ctx = channelContext(repoDir, lockfile, fixture);
      const error = await assertRejects(
        () => installExtension({ name, version: null }, ctx),
        ConflictError,
      );
      assertEquals(error.replacement?.name, name);
      assertEquals(error.replacement?.current, {
        version: OLD,
        channel: "stable",
        publishedChannel: "stable",
      });
      assertEquals(error.replacement?.incoming, {
        version: NEW,
        channel: "stable",
        publishedChannel: "stable",
      });
      assertEquals(error.replacement?.change, "upgrade");
      assertEquals(error.replacement?.channelChanged, false);
      assertEquals(ctx.replacements, []);
      assertEquals(lockfile.getEntry(name)?.version, OLD);
    });
  },
);

Deno.test(
  "installExtension: an exact older version is a downgrade, its channel looked up",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: NEW },
        published: { [OLD]: "stable" },
      };
      await installExtension(
        { name, version: null },
        channelContext(repoDir, lockfile, fixture),
      );
      await lockfile.refresh();

      const lookups: string[][] = [];
      const ctx = channelContext(repoDir, lockfile, fixture, {
        force: true,
        lookups,
      });
      const result = await installExtension({ name, version: OLD }, ctx);
      assertEquals(lookups, [[OLD]]);
      assertEquals(ctx.replacements.length, 1);
      assertEquals(ctx.replacements[0].change, "downgrade");
      assertEquals(result?.change, "downgrade");
      assertEquals(result?.previous?.version, NEW);
    });
  },
);

Deno.test(
  "installExtension: re-pulling the same version under force reports it as same",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD]),
        info: { latestVersion: OLD },
      };
      await installOld(repoDir, lockfile, fixture);

      const ctx = channelContext(repoDir, lockfile, fixture, { force: true });
      const result = await installExtension({ name, version: null }, ctx);
      assertEquals(ctx.replacements.map((r) => r.change), ["same"]);
      assertEquals(result?.previous, {
        version: OLD,
        channel: "stable",
        publishedChannel: "stable",
      });
      assertEquals(result?.change, "same");
      assertEquals(result?.channelChanged, false);
    });
  },
);

Deno.test(
  "installExtension: an exact beta pulled without --channel is a channel change and an unopted pre-release",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: OLD },
        published: { [NEW]: "beta" },
      };
      await installOld(repoDir, lockfile, fixture);

      const ctx = channelContext(repoDir, lockfile, fixture, { force: true });
      const result = await installExtension({ name, version: NEW }, ctx);
      const [replacement] = ctx.replacements;
      assertEquals(replacement.incoming, {
        version: NEW,
        channel: "stable",
        publishedChannel: "beta",
      });
      assertEquals(replacement.change, "upgrade");
      assertEquals(replacement.channelChanged, true);
      assertEquals(ctx.notices, [{
        name,
        version: NEW,
        publishedChannel: "beta",
        parent: null,
      }]);
      assertEquals(result?.channel, "stable");
      assertEquals(result?.publishedChannel, "beta");
      const entry = lockfile.getEntry(name);
      assertEquals(entry?.channel, undefined);
      assertEquals(entry?.publishedChannel, "beta");
    });
  },
);

Deno.test(
  "installExtension: a beta pulled with --channel beta is no unopted pre-release",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestBeta: NEW },
        noLookup: true,
      };
      const ctx = channelContext(repoDir, lockfile, fixture, {
        channel: "beta",
      });
      const result = await installExtension({ name, version: NEW }, ctx);
      assertEquals(ctx.notices, []);
      assertEquals(result?.channel, "beta");
      assertEquals(result?.publishedChannel, "beta");
      assertEquals(lockfile.getEntry(name)?.publishedChannel, "beta");
    });
  },
);

Deno.test(
  "installExtension: a first install reports no replacement",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestVersion: NEW },
      };
      const ctx = channelContext(repoDir, lockfile, fixture);
      const result = await installExtension({ name, version: null }, ctx);
      assertEquals(ctx.replacements, []);
      assertEquals(result?.previous, null);
      assertEquals(result?.change, undefined);
      assertEquals(result?.publishedChannel, "stable");
    });
  },
);

Deno.test(
  "installExtension: with no lockfile entry, a manifest naming the extension gives the installed version",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      await ensureDir(extRootOf(repoDir, name));
      await Deno.writeTextFile(
        join(extRootOf(repoDir, name), "manifest.yaml"),
        `manifestVersion: 1\nname: "${name}"\nversion: "${OLD}"\n`,
      );
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestVersion: NEW },
      };
      const ctx = channelContext(repoDir, lockfile, fixture, { force: true });
      await installExtension({ name, version: null }, ctx);
      assertEquals(ctx.replacements[0].current, {
        version: OLD,
        channel: null,
        publishedChannel: null,
      });
      assertEquals(ctx.replacements[0].change, "upgrade");
    });
  },
);

Deno.test(
  "installExtension: a manifest naming another extension leaves the installed version unknown",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      await ensureDir(extRootOf(repoDir, name));
      await Deno.writeTextFile(
        join(extRootOf(repoDir, name), "manifest.yaml"),
        `manifestVersion: 1\nname: "@t/other"\nversion: "${OLD}"\n`,
      );
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestVersion: NEW },
      };
      const ctx = channelContext(repoDir, lockfile, fixture, { force: true });
      const result = await installExtension({ name, version: null }, ctx);
      assertEquals(ctx.replacements[0].current, null);
      assertEquals(ctx.replacements[0].change, "unknown");
      assertEquals(result?.previous, null);
      assertEquals(result?.change, "unknown");
    });
  },
);

Deno.test(
  "installExtension: a failed channel lookup fails a replacement and changes nothing",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: OLD },
      };
      await installOld(repoDir, lockfile, fixture);

      const ctx = channelContext(
        repoDir,
        lockfile,
        { ...fixture, lookupFails: true },
        { force: true },
      );
      const error = await assertRejects(
        () => installExtension({ name, version: NEW }, ctx),
        UserError,
      );
      assertStringIncludes(error.message, "registry unavailable");
      assertStringIncludes(error.message, "Nothing was changed");
      assertStringIncludes(
        error.message,
        "Retry when the registry is reachable",
      );
      assertEquals(ctx.replacements, []);
      assertEquals(lockfile.getEntry(name)?.version, OLD);
    });
  },
);

Deno.test(
  "installExtension: a version no channel lists fails a replacement",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: OLD },
        published: { [NEW]: "nightly" },
      };
      await installOld(repoDir, lockfile, fixture);

      await assertRejects(
        () =>
          installExtension(
            { name, version: NEW },
            channelContext(repoDir, lockfile, fixture, { force: true }),
          ),
        UserError,
        "lists it on no release channel",
      );
    });
  },
);

Deno.test(
  "installExtension: a failed channel lookup on a first install warns and installs",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const { logger, warnings } = warningRecorder();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestVersion: OLD },
        lookupFails: true,
      };
      const ctx = channelContext(repoDir, lockfile, fixture, { logger });
      const result = await installExtension({ name, version: NEW }, ctx);
      assertEquals(result?.version, NEW);
      assertEquals(result?.publishedChannel, null);
      assertEquals(ctx.notices, []);
      assertEquals(
        warnings.some((w) => w.includes("Could not determine")),
        true,
      );
      assertEquals("publishedChannel" in lockfile.getEntry(name)!, false);
    });
  },
);

Deno.test(
  "installExtension: a version that is the latest on a channel needs no lookup",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [NEW]),
        info: { latestVersion: OLD, latestRc: NEW },
        lookupFails: true,
      };
      const ctx = channelContext(repoDir, lockfile, fixture);
      const result = await installExtension({ name, version: NEW }, ctx);
      assertEquals(result?.publishedChannel, "rc");
      assertEquals(ctx.notices.map((n) => n.publishedChannel), ["rc"]);
    });
  },
);

Deno.test(
  "installExtension: an installed version promoted since it was pulled is reported where it is now",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = await channelFixture(name, [OLD, NEW]);
      await installExtension(
        { name, version: OLD },
        channelContext(repoDir, lockfile, {
          name,
          archives,
          info: { latestBeta: OLD },
        }, { channel: "beta" }),
      );
      await lockfile.refresh();
      assertEquals(lockfile.getEntry(name)?.publishedChannel, "beta");

      const lookups: string[][] = [];
      const ctx = channelContext(repoDir, lockfile, {
        name,
        archives,
        info: { latestBeta: NEW },
        published: { [OLD]: "stable" },
      }, { channel: "beta", force: true, lookups });
      await installExtension({ name, version: NEW }, ctx);
      assertEquals(lookups, [[OLD]]);
      assertEquals(ctx.replacements[0].current, {
        version: OLD,
        channel: "beta",
        publishedChannel: "stable",
      });
      assertEquals(ctx.replacements[0].channelChanged, true);
    });
  },
);

Deno.test(
  "installExtension: a dependency pinned to a beta is an unopted pre-release naming its parent",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const dep = uniqueExtName();
      const parentArchive = await buildSkillArchive({
        ...swapSpec(parent, { "models/p.ts": "// parent\n" }),
        version: NEW,
        dependencies: [`${dep}@${NEW}`],
      });
      const depArchive = await buildSkillArchive({
        ...swapSpec(dep, { "models/d.ts": "// dep\n" }),
        version: NEW,
      });
      const notices: UnoptedPrereleaseNotice[] = [];
      const ctx: InstallContext = {
        getExtension: (name) =>
          Promise.resolve(
            name === parent
              ? { name, description: "", latestVersion: NEW }
              : { name, description: "", latestVersion: OLD },
          ),
        downloadArchive: (name) =>
          Promise.resolve(name === parent ? parentArchive : depArchive),
        getChecksum: () => Promise.resolve(null),
        getVersionChannels: (_name, versions) =>
          Promise.resolve(new Map(versions.map((v) => [v, "beta"]))),
        lockfileRepository: lockfile,
        skillsDirs: [join(repoDir, ".claude", "skills")],
        repoDir,
        installPolicy: null,
        alreadyPulled: new Set(),
        depth: 0,
        force: false,
        onUnoptedPrerelease: (n) => notices.push(n),
      };
      await installExtension({ name: parent, version: null }, ctx);
      assertEquals(notices, [{
        name: dep,
        version: NEW,
        publishedChannel: "beta",
        parent,
      }]);
    });
  },
);

Deno.test(
  "installExtension: a restore that cannot look the channel up keeps the recorded published channel",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = await channelFixture(name, [OLD]);
      await installExtension(
        { name, version: OLD },
        channelContext(repoDir, lockfile, {
          name,
          archives,
          info: { latestVersion: OLD },
          published: {},
        }, { channel: "beta" }),
      );
      await lockfile.refresh();
      await lockfile.writeEntry(name, OLD, lockfile.getEntry(name)!.files!, {
        ...lockfile.getEntry(name)!,
        publishedChannel: "beta",
      });

      const ctx = channelContext(repoDir, lockfile, {
        name,
        archives,
        info: { latestVersion: NEW },
        noLookup: true,
      }, { channel: "beta", force: true });
      const result = await installExtension({ name, version: OLD }, ctx);
      assertEquals(result?.publishedChannel, null);
      assertEquals(lockfile.getEntry(name)?.publishedChannel, "beta");
      assertEquals(lockfile.getEntry(name)?.channel, "beta");
    });
  },
);

Deno.test(
  "installExtension: a lockfile entry whose files are not on this checkout is not a replacement",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      await lockfile.writeEntry(name, OLD, [
        `.swamp/pulled-extensions/${name}/models/a.ts`,
      ]);
      await lockfile.refresh();
      const lookups: string[][] = [];
      const ctx = channelContext(repoDir, lockfile, {
        name,
        archives: await channelFixture(name, [OLD]),
        info: { latestVersion: NEW },
        lookupFails: true,
      }, { lookups });
      const result = await installExtension({ name, version: OLD }, ctx);
      assertEquals(lookups, [[OLD]]);
      assertEquals(result?.version, OLD);
      assertEquals(ctx.replacements, []);
      assertEquals(result?.previous, null);
      assertEquals(result?.change, undefined);
    });
  },
);

Deno.test(
  "installExtension: a conflict with nothing of the extension installed carries no replacement",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const userSkill = join(repoDir, ".claude", "skills", "foo");
      await ensureDir(userSkill);
      await Deno.writeTextFile(join(userSkill, "notes.md"), "mine");
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "from ext" } },
      });
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: null },
            skillInstallContext(repoDir, lockfile, { [name]: archive }),
          ),
        ConflictError,
      );
      assertEquals(error.replacement, undefined);
    });
  },
);

Deno.test(
  "installExtension: an installed entry pinning a version constraint is not looked up",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const fixture: ChannelFixture = {
        name,
        archives: await channelFixture(name, [OLD, NEW]),
        info: { latestVersion: OLD },
        published: { [NEW]: "beta" },
      };
      await installOld(repoDir, lockfile, fixture);
      await lockfile.writeEntry(
        name,
        ">=2026.01.01.1",
        lockfile.getEntry(name)!.files!,
      );
      await lockfile.refresh();

      const lookups: string[][] = [];
      const ctx = channelContext(repoDir, lockfile, fixture, {
        force: true,
        lookups,
      });
      await installExtension({ name, version: NEW }, ctx);
      assertEquals(lookups, [[NEW]]);
      assertEquals(ctx.replacements[0].current, null);
      assertEquals(ctx.replacements[0].change, "unknown");
    });
  },
);

const SHARED_FILES = {
  "models/a.ts": 'import { cmp } from "../lib/cmp.ts";\n' +
    'import { s } from "../_shared/_up/shared/s.ts";\n' +
    "export const model = { cmp, s };\n",
  "bundles/a.js": "// bundle\n",
  "lib/cmp.ts": "export const cmp = 1;\n",
  "lib/data/table.json": "{}\n",
  "_shared/_up/shared/s.ts": "export const s = 2;\n",
  "helpers.ts": "export const h = 3;\n",
};

Deno.test(
  "installExtension: installs archive-root shared sources at their archive paths and records them",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive(swapSpec(name, {
        ...SHARED_FILES,
        "drivers/legacy.ts": "export const d = 1;\n",
        "driver-bundles/legacy.js": "// legacy\n",
      }));
      await installArchive(repoDir, lockfile, { [name]: archive }, name);
      const root = extRootOf(repoDir, name);
      for (
        const rel of [
          "lib/cmp.ts",
          "lib/data/table.json",
          "_shared/_up/shared/s.ts",
          "helpers.ts",
        ]
      ) {
        assertEquals(
          await Deno.readTextFile(join(root, ...rel.split("/"))),
          SHARED_FILES[rel as keyof typeof SHARED_FILES],
        );
        assertEquals(
          lockfile.getEntry(name)!.files!.includes(
            lockPath(repoDir, join(root, ...rel.split("/"))),
          ),
          true,
          rel,
        );
      }
      assertEquals(await exists(join(root, "drivers")), false);
      assertEquals(await exists(join(root, "driver-bundles")), false);
    });
  },
);

for (
  const [where, path] of [
    ["a kind directory", "models/link.ts"],
    ["a shared source", "lib/link.ts"],
  ]
) {
  Deno.test(
    `installExtension: a symlink in ${where} refuses the archive before anything is written`,
    async () => {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const spec = swapSpec(name, SHARED_FILES);
        spec.symlinks = { [path]: "../lib/cmp.ts" };
        const archive = await buildSkillArchive(spec);
        const error = await assertRejects(
          () => installArchive(repoDir, lockfile, { [name]: archive }, name),
          UserError,
        );
        assertStringIncludes(error.message, `extension/${path}`);
        assertStringIncludes(error.message, "may not contain links");
        assertStringIncludes(error.message, "cannot be installed");
        assertEquals(await exists(extRootOf(repoDir, name)), false);
        assertEquals(lockfile.getEntry(name), null);
      });
    },
  );
}

async function rawSkillArchive(
  name: string,
  extra: RawTarEntry[],
): Promise<Uint8Array> {
  const skill = `skill-${name.split("/").pop()}`;
  return await buildRawTarGz([
    { path: "extension/", typeflag: "5" },
    {
      path: "extension/manifest.yaml",
      typeflag: "0",
      body: [
        "manifestVersion: 1",
        `name: "${name}"`,
        `version: "${SKILL_VERSION}"`,
        "skills:",
        `  - ${skill}`,
      ].join("\n"),
    },
    { path: `extension/skills/${skill}/SKILL.md`, typeflag: "0", body: name },
    ...extra,
  ]);
}

for (
  const [what, entry, reason] of [
    [
      "a hardlink",
      { typeflag: "1", linkname: "extension/manifest.yaml" },
      "is a hardlink; extensions may not contain links",
    ],
    [
      "a symlink to a file outside the extension",
      { typeflag: "2", linkname: "../../../../outside-target" },
      "is a symlink; extensions may not contain links",
    ],
    [
      "a character device",
      { typeflag: "3" },
      "is a character device; an extension holds only regular files and directories",
    ],
    [
      "a FIFO",
      { typeflag: "6" },
      "is a FIFO; an extension holds only regular files and directories",
    ],
    [
      "an unsupported entry type carrying a body",
      { typeflag: "Z", body: "export const z = 1;\n" },
      "has an unsupported tar entry type; an extension holds only regular files and directories",
    ],
  ] as const
) {
  Deno.test(
    `installExtension: ${what} refuses the archive before anything is written`,
    async () => {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const path = "extension/files/entry";
        const archive = await rawSkillArchive(name, [{ path, ...entry }]);
        const error = await assertRejects(
          () => installArchive(repoDir, lockfile, { [name]: archive }, name),
          UserError,
        );
        assertStringIncludes(error.message, `${path} ${reason}`);
        assertStringIncludes(error.message, "cannot be installed");
        if ("linkname" in entry) {
          assertEquals(error.message.includes(entry.linkname), false);
        }
        assertEquals(await exists(extRootOf(repoDir, name)), false);
        assertEquals(await exists(join(repoDir, "outside-target")), false);
        assertEquals(lockfile.getEntry(name), null);
      });
    },
  );
}

Deno.test(
  "installExtension: an archive path's control characters are printed escaped in every refusal",
  async () => {
    const cases: [string, RawTarEntry, string][] = [
      [
        "the entry check",
        { path: "extension/files/\x1b[31mred", typeflag: "2", linkname: "x" },
        "extension/files/\\x1b[31mred is a symlink",
      ],
      [
        "the unsafe path check",
        { path: "extension/../\x1b[31mred", typeflag: "0", body: "x" },
        "Archive contains unsafe path: extension/../\\x1b[31mred",
      ],
      [
        "an extractor error pull wraps",
        { path: "\\\x1b[31mred", typeflag: "0", body: "x" },
        "Failed to extract archive: Archive contains unsafe path: \\\\x1b[31mred",
      ],
    ];
    for (const [where, entry, printed] of cases) {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const archive = await rawSkillArchive(name, [entry]);
        const error = await assertRejects(
          () => installArchive(repoDir, lockfile, { [name]: archive }, name),
          UserError,
        );
        assertStringIncludes(error.message, printed, where);
        assertEquals(error.message.includes("\x1b"), false, where);
        assertEquals(
          errorPaths(error).every((p) => error.message.includes(p)),
          true,
          where,
        );
        assertEquals(
          errorPaths(error).some((p) => p.includes("\\x1b")),
          true,
          where,
        );
        assertEquals(await exists(extRootOf(repoDir, name)), false, where);
      });
    }
  },
);

Deno.test(
  "installExtension: a hidden file or resolution config under a shared source refuses the archive",
  async () => {
    for (const path of ["lib/.env", "lib/deno.json", "package.json"]) {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const archive = await buildSkillArchive(swapSpec(name, {
          ...SHARED_FILES,
          [path]: "{}\n",
        }));
        const error = await assertRejects(
          () => installArchive(repoDir, lockfile, { [name]: archive }, name),
          UserError,
        );
        assertStringIncludes(error.message, `extension/${path}`);
        assertEquals(await exists(extRootOf(repoDir, name)), false);
      });
    }
  },
);

Deno.test(
  "installExtension: a backslash in a shared source's archive path refuses the archive",
  async () => {
    // On Windows the extractor treats the backslash as a separator, so
    // this would otherwise install lib/deno.json past the config rule.
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      // createTarGz writes forward slashes, so build the header by hand.
      const archive = await buildRawArchive({
        "extension/manifest.yaml":
          `manifestVersion: 1\nname: "${name}"\nversion: "${SKILL_VERSION}"\n` +
          "skills:\n  - guide\n",
        "extension/skills/guide/SKILL.md": "guide\n",
        "extension/lib\\deno.json": "{}\n",
      });
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, { [name]: archive }, name),
        UserError,
      );
      assertStringIncludes(error.message, "backslash");
      assertEquals(await exists(extRootOf(repoDir, name)), false);
    });
  },
);

Deno.test(
  "installExtension: a dangling symlink at a shared source path is reported as a conflict",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const root = extRootOf(repoDir, name);
      await ensureDir(join(root, "lib"));
      await Deno.symlink("missing.ts", join(root, "lib", "cmp.ts"), {
        type: "file",
      });
      const archive = await buildSkillArchive(swapSpec(name, SHARED_FILES));
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, { [name]: archive }, name),
        ConflictError,
      );
      assertStringIncludes(
        error.message,
        lockPath(repoDir, join(root, "lib", "cmp.ts")),
      );
    });
  },
);

Deno.test(
  "installExtension: a shared source the safety analyzer rejects refuses the archive",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive(swapSpec(name, {
        ...SHARED_FILES,
        "lib/run.sh": "echo hi\n",
      }));
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, { [name]: archive }, name),
        UserError,
      );
      assertStringIncludes(error.message, "safety errors");
      assertStringIncludes(error.message, "run.sh");
      assertEquals(await exists(extRootOf(repoDir, name)), false);
    });
  },
);

Deno.test(
  "installExtension: an existing file at a shared source path is reported as a conflict",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const root = extRootOf(repoDir, name);
      await ensureDir(join(root, "lib"));
      await Deno.writeTextFile(join(root, "lib", "cmp.ts"), "// mine\n");
      const archive = await buildSkillArchive(swapSpec(name, SHARED_FILES));
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, { [name]: archive }, name),
        ConflictError,
      );
      assertStringIncludes(
        error.message,
        lockPath(repoDir, join(root, "lib", "cmp.ts")),
      );
    });
  },
);

Deno.test(
  "installExtension: an upgrade prunes a shared source it stops shipping and keeps the user's files",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const root = extRootOf(repoDir, name);
      const v1 = await buildSkillArchive(swapSpec(name, {
        ...SHARED_FILES,
        "lib/old.ts": "export const old = 1;\n",
      }));
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);
      await Deno.writeTextFile(join(root, "lib", "mine.ts"), "// mine\n");

      const v2 = await buildSkillArchive({
        ...swapSpec(name, SHARED_FILES),
        version: "2026.02.01.1",
      });
      await installArchive(repoDir, lockfile, { [name]: v2 }, name, {
        force: true,
      });
      assertEquals(await exists(join(root, "lib", "old.ts")), false);
      assertEquals(await exists(join(root, "lib", "cmp.ts")), true);
      assertEquals(
        await Deno.readTextFile(join(root, "lib", "mine.ts")),
        "// mine\n",
      );
      const files = lockfile.getEntry(name)!.files!;
      assertEquals(
        files.includes(lockPath(repoDir, join(root, "lib", "old.ts"))),
        false,
      );
    });
  },
);

Deno.test(
  "installExtension: an edit to an installed shared source is a local edit",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive(swapSpec(name, SHARED_FILES));
      await installArchive(repoDir, lockfile, { [name]: archive }, name);
      const status = () =>
        detectLocalEditsForExtension(repoDir, name, lockfile.lockfilePath);
      assertEquals(await status(), "match");
      await Deno.writeTextFile(
        join(extRootOf(repoDir, name), "lib", "cmp.ts"),
        "export const cmp = 2;\n",
      );
      assertEquals(await status(), "mismatch");
    });
  },
);

Deno.test(
  "installExtension: refuses a parent whose nested entry sits where it keeps shared sources",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const child = `${parent}/lib`;
      const archives = {
        [parent]: await buildSkillArchive(swapSpec(parent, SHARED_FILES)),
        [child]: await buildSkillArchive(swapSpec(child, {
          "models/c.ts": "export const c = 1;\n",
        })),
      };
      await installArchive(repoDir, lockfile, archives, child);
      const error = await assertRejects(
        () => installArchive(repoDir, lockfile, archives, parent),
        UserError,
      );
      assertStringIncludes(error.message, "keeps its shared sources");
      assertStringIncludes(error.message, `swamp extension rm ${child}`);
      assertEquals(lockfile.getEntry(parent), null);
      assertEquals(
        await exists(join(extRootOf(repoDir, child), "models", "c.ts")),
        true,
      );
    });
  },
);

Deno.test(
  "installExtension: refuses a nested entry that would land on its parent's shared sources",
  async () => {
    for (const withEntry of [true, false]) {
      await withSkillRepo(async (repoDir, lockfile) => {
        const parent = uniqueExtName();
        const child = `${parent}/lib`;
        const archives = {
          [parent]: await buildSkillArchive(swapSpec(parent, SHARED_FILES)),
          [child]: await buildSkillArchive(swapSpec(child, {
            "models/c.ts": "export const c = 1;\n",
          })),
        };
        await installArchive(repoDir, lockfile, archives, parent);
        if (!withEntry) await lockfile.removeEntry(parent);
        const tree = await installedTree(repoDir);

        const error = await assertRejects(
          () => installArchive(repoDir, lockfile, archives, child),
          UserError,
        );
        assertStringIncludes(error.message, "keeps its shared sources");
        assertStringIncludes(error.message, `swamp extension rm ${parent}`);
        assertEquals(await installedTree(repoDir), tree);
        assertEquals(lockfile.getEntry(child), null);
      });
    }
  },
);

async function withOutsideDir(fn: (outside: string) => Promise<void>) {
  const outside = await Deno.makeTempDir({ prefix: "swamp_pull_outside_" });
  try {
    await fn(outside);
  } finally {
    await Deno.remove(outside, { recursive: true }).catch(() => {});
  }
}

async function outsideSkillLink(
  repoDir: string,
  outside: string,
): Promise<string> {
  await Deno.writeTextFile(join(outside, "SKILL.md"), "mine");
  await ensureDir(join(repoDir, ".claude", "skills"));
  const link = join(repoDir, ".claude", "skills", "foo");
  await Deno.symlink(outside, link, { type: "dir" });
  return link;
}

const ESCAPING_SKILL = {
  foo: { "SKILL.md": "from ext", "scripts/x.sh": "echo ext" },
};

for (const force of [true, false]) {
  Deno.test(
    `installExtension: ${
      force ? "a forced" : "an unforced"
    } install refuses a skill dir that links outside the repo`,
    async () => {
      await withSkillRepo(async (repoDir, lockfile) => {
        await withOutsideDir(async (outside) => {
          const name = uniqueExtName();
          const link = await outsideSkillLink(repoDir, outside);
          const archive = await buildSkillArchive({
            name,
            skills: ESCAPING_SKILL,
          });
          const error = await assertRejects(
            () =>
              installExtension(
                { name, version: null },
                skillInstallContext(repoDir, lockfile, { [name]: archive }, {
                  force,
                }),
              ),
            SkillPathOutsideRepoError,
          );
          assertEquals(error.link, lockPath(repoDir, link));
          assertEquals(error.target, await Deno.realPath(outside));
          assertEquals(
            await Deno.readTextFile(join(outside, "SKILL.md")),
            "mine",
          );
          assertEquals(await exists(join(outside, "scripts")), false);
          assertEquals(lockfile.getEntry(name), null);
        });
      });
    },
  );
}

Deno.test(
  "installExtension: a skills root that links outside the repo is refused even for a new skill",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withOutsideDir(async (outside) => {
        const name = uniqueExtName();
        await ensureDir(join(repoDir, ".claude"));
        const link = join(repoDir, ".claude", "skills");
        await Deno.symlink(outside, link, { type: "dir" });
        const archive = await buildSkillArchive({
          name,
          skills: { fresh: { "SKILL.md": "from ext" } },
        });
        const error = await assertRejects(
          () =>
            installExtension(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }, {
                force: true,
              }),
            ),
          SkillPathOutsideRepoError,
        );
        assertEquals(error.link, lockPath(repoDir, link));
        assertEquals([...Deno.readDirSync(outside)], []);
        assertEquals(lockfile.getEntry(name), null);
      });
    });
  },
);

Deno.test(
  "installExtension: a forced install refuses a SKILL.md link that leaves the repo",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withOutsideDir(async (outside) => {
        const name = uniqueExtName();
        const target = join(outside, "SKILL.md");
        await Deno.writeTextFile(target, "mine");
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        const link = join(skillDir, "SKILL.md");
        await Deno.symlink(target, link, { type: "file" });
        const archive = await buildSkillArchive({
          name,
          skills: { foo: { "SKILL.md": "from ext" } },
        });
        const error = await assertRejects(
          () =>
            installExtension(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }, {
                force: true,
              }),
            ),
          SkillPathOutsideRepoError,
        );
        assertEquals(error.link, lockPath(repoDir, link));
        assertEquals(await Deno.readTextFile(target), "mine");
      });
    });
  },
);

Deno.test(
  "installExtension: a forced install refuses a subdir link inside a real skill dir",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withOutsideDir(async (outside) => {
        const name = uniqueExtName();
        const skillDir = join(repoDir, ".claude", "skills", "foo");
        await ensureDir(skillDir);
        const link = join(skillDir, "scripts");
        await Deno.symlink(outside, link, { type: "dir" });
        const archive = await buildSkillArchive({
          name,
          skills: ESCAPING_SKILL,
        });
        const error = await assertRejects(
          () =>
            installExtension(
              { name, version: null },
              skillInstallContext(repoDir, lockfile, { [name]: archive }, {
                force: true,
              }),
            ),
          SkillPathOutsideRepoError,
        );
        assertEquals(error.link, lockPath(repoDir, link));
        assertEquals([...Deno.readDirSync(outside)], []);
        assertEquals(await exists(join(skillDir, "SKILL.md")), false);
      });
    });
  },
);

Deno.test(
  "installExtension: a dependency's skill dir that links outside the repo is refused without force",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withOutsideDir(async (outside) => {
        const { parent, dep, archives } = await buildParentWithDependency();
        await Deno.writeTextFile(join(outside, "SKILL.md"), "mine");
        await ensureDir(join(repoDir, ".claude", "skills"));
        const link = join(repoDir, ".claude", "skills", "dep");
        await Deno.symlink(outside, link, { type: "dir" });
        const error = await assertRejects(
          () =>
            installExtension(
              { name: parent, version: null },
              skillInstallContext(repoDir, lockfile, archives),
            ),
          SkillPathOutsideRepoError,
        );
        assertEquals(error.link, lockPath(repoDir, link));
        assertEquals(
          await Deno.readTextFile(join(outside, "SKILL.md")),
          "mine",
        );
        assertEquals(lockfile.getEntry(dep), null);
        // the parent's entry lands before its dependencies install, so it rolls forward
        assertEquals(lockfile.getEntry(parent)?.version, SKILL_VERSION);
      });
    });
  },
);

Deno.test(
  "installExtension: a skill dir linking elsewhere inside the repo still installs",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const target = join(repoDir, "shared-skills", "foo");
      await ensureDir(target);
      await ensureDir(join(repoDir, ".claude", "skills"));
      await Deno.symlink(target, join(repoDir, ".claude", "skills", "foo"), {
        type: "dir",
      });
      const archive = await buildSkillArchive({ name, skills: ESCAPING_SKILL });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }, {
          force: true,
        }),
      );
      assertEquals(
        await Deno.readTextFile(join(target, "scripts", "x.sh")),
        "echo ext",
      );
    });
  },
);

Deno.test(
  "installExtension: orphan prune leaves a dropped skill file under a link that leaves the repo",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      await withOutsideDir(async (outside) => {
        const name = uniqueExtName();
        const link = await outsideSkillLink(repoDir, outside);
        await Deno.writeTextFile(join(outside, "old.md"), "old");
        await lockfile.writeEntry(name, "2025.01.01.1", [
          relative(repoDir, join(link, "SKILL.md")),
          relative(repoDir, join(link, "old.md")),
        ]);
        const archive = await buildSkillArchive({
          name,
          skills: { bar: { "SKILL.md": "bar" } },
        });
        const { logger, warnings } = warningRecorder();
        const result = await installExtension(
          { name, version: null },
          skillInstallContext(repoDir, lockfile, { [name]: archive }, {
            logger,
          }),
        );
        assertEquals(result?.pruned, []);
        assertEquals(await Deno.readTextFile(join(outside, "old.md")), "old");
        assertEquals(
          await Deno.readTextFile(join(outside, "SKILL.md")),
          "mine",
        );
        assertEquals(await exists(link), true);
        assertEquals(
          warnings.filter((w) => w.includes("outside the repository")).length,
          2,
        );
      });
    });
  },
);

Deno.test(
  "installExtension: a pulled app lands where the catalog finds it, and an upgrade replaces its build",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const appName = `${name.slice(0, name.indexOf("/"))}/cost`;
      const files = (build: string) => ({
        "apps/cost/app.yaml":
          `name: "${appName}"\ntitle: Cost\nbridge: 1\ncapabilities: [runs:read]\n`,
        "apps/cost/dist/index.html": build,
        "apps/cost/dist/assets/main.js": "export {};\n",
      });
      const v1 = await buildSkillArchive({
        name,
        skills: {},
        apps: ["apps/cost"],
        files: files("<html>v1"),
      });
      await installArchive(repoDir, lockfile, { [name]: v1 }, name);

      const catalog = new FilesystemAppCatalog({ repoDir });
      const { apps, problems } = await catalog.list();
      assertEquals(problems, []);
      assertEquals(apps.map((app) => app.descriptor.name), [appName]);
      assertEquals(apps[0].origin, "extension");
      assertEquals(apps[0].built, true);

      const v2 = await buildSkillArchive({
        name,
        skills: {},
        apps: ["apps/cost"],
        files: files("<html>v2"),
        version: "2026.01.02.1",
      });
      await installArchive(repoDir, lockfile, { [name]: v2 }, name, {
        force: true,
      });
      const after = await catalog.list();
      assertEquals(
        await Deno.readTextFile(
          join(after.apps[0].root, "dist", "index.html"),
        ),
        "<html>v2",
      );
    });
  },
);

async function updateFixture(repoDir: string, lockfile: LockfileRepository) {
  const parent = uniqueExtName();
  const dep = uniqueExtName();
  const archives: Record<string, Uint8Array> = {
    [`${parent}@${OLD}`]: await buildSkillArchive({
      ...swapSpec(parent, { "models/p.ts": "// old\n" }),
      version: OLD,
    }),
    [`${parent}@${NEW}`]: await buildSkillArchive({
      ...swapSpec(parent, { "models/p.ts": "// new\n" }, [dep]),
      version: NEW,
    }),
    [`${dep}@${NEW}`]: await buildSkillArchive({
      ...swapSpec(dep, { "models/d.ts": "// dep\n" }),
      version: NEW,
    }),
  };
  const context = (refuse: boolean): InstallContext => ({
    getExtension: (name) =>
      Promise.resolve({ name, description: "", latestVersion: NEW }),
    downloadArchive: (name, version) =>
      Promise.resolve(archives[`${name}@${version}`]),
    getChecksum: () => Promise.resolve(null),
    lockfileRepository: lockfile,
    skillsDirs: [join(repoDir, ".claude", "skills")],
    repoDir,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    force: true,
    refuseUnlockedInstalls: refuse,
  });
  await installExtension({ name: parent, version: OLD }, context(false));
  return { parent, dep, context };
}

Deno.test(
  "installExtension: refuseUnlockedInstalls refuses a new dependency before anything is written, keeping the old version",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, context } = await updateFixture(repoDir, lockfile);
      const error = await assertRejects(
        () => installExtension({ name: parent, version: NEW }, context(true)),
        UnlockedDependencyRefusedError,
      );
      assertEquals(error.dependencies, [dep]);
      assertStringIncludes(error.message, "may not add an extension");
      assertEquals(lockfile.getEntry(parent)?.version, OLD);
      assertEquals(lockfile.getEntry(dep), null);
      assertEquals(
        await Deno.readTextFile(
          join(extRootOf(repoDir, parent), "models", "p.ts"),
        ),
        "// old\n",
      );
      assertEquals(await exists(extRootOf(repoDir, dep)), false);
    });
  },
);

Deno.test(
  "installExtension: refuseUnlockedInstalls still installs a dependency the lockfile lists",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, context } = await updateFixture(repoDir, lockfile);
      await installExtension({ name: dep, version: NEW }, context(false));
      await installExtension({ name: parent, version: NEW }, context(true));
      assertEquals(lockfile.getEntry(parent)?.version, NEW);
      assertEquals(lockfile.getEntry(dep)?.version, NEW);
    });
  },
);

Deno.test(
  "installExtension: without refuseUnlockedInstalls a new dependency installs",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, context } = await updateFixture(repoDir, lockfile);
      await installExtension({ name: parent, version: NEW }, context(false));
      assertEquals(lockfile.getEntry(parent)?.version, NEW);
      assertEquals(lockfile.getEntry(dep)?.version, NEW);
    });
  },
);

Deno.test(
  "installExtension: refuseUnlockedInstalls refuses an extension the lockfile no longer lists, writing nothing",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { dep, context } = await updateFixture(repoDir, lockfile);
      const error = await assertRejects(
        () => installExtension({ name: dep, version: NEW }, context(true)),
        UnlockedExtensionRefusedError,
      );
      assertEquals(error.extension, dep);
      assertEquals(lockfile.getEntry(dep), null);
      assertEquals(await exists(extRootOf(repoDir, dep)), false);
    });
  },
);

async function markLockfileEntry(
  lockfile: LockfileRepository,
  name: string,
  fields: Record<string, string>,
): Promise<string> {
  const raw = JSON.parse(await Deno.readTextFile(lockfile.lockfilePath));
  Object.assign(raw[name], fields);
  const text = JSON.stringify(raw, null, 2) + "\n";
  await Deno.writeTextFile(lockfile.lockfilePath, text);
  return text;
}

async function removeInstalledTrees(repoDir: string): Promise<void> {
  await Deno.remove(join(repoDir, ".swamp"), { recursive: true });
  await Deno.remove(join(repoDir, ".claude"), { recursive: true });
}

Deno.test(
  "installExtension: keepLockfileEntry restores the files and leaves an entry pinning the same archive byte for byte",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const tree = await installedTree(repoDir);
      // a rewrite would replace serverUrl with this process's registry URL
      const pinned = await markLockfileEntry(lockfile, name, {
        serverUrl: "https://pinned.example.invalid",
      });
      await removeInstalledTrees(repoDir);

      const restoreLockfile = await LockfileRepository.create(
        lockfile.lockfilePath,
      );
      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(repoDir, restoreLockfile, archives),
          expectedChecksum: await computeChecksum(archives[name]),
          keepLockfileEntry: true,
        },
      );

      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      assertEquals(await installedTree(repoDir), tree);
    });
  },
);

Deno.test(
  "installExtension: keepMatchingLockfileEntry installs into this checkout's skill dir and leaves another tool's entry byte for byte",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const pinned = await Deno.readTextFile(lockfile.lockfilePath);
      const skills = (JSON.parse(pinned)[name].files as string[]).filter((f) =>
        f.startsWith(".claude/skills/")
      );
      assertEquals(skills.length > 0, true);
      await Deno.remove(join(repoDir, ".swamp"), { recursive: true });

      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(
            repoDir,
            await LockfileRepository.create(lockfile.lockfilePath),
            archives,
          ),
          skillsDirs: [join(repoDir, ".kiro", "skills")],
          keepMatchingLockfileEntry: true,
        },
      );

      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      for (const skill of skills) {
        await Deno.stat(join(repoDir, skill.replace(".claude", ".kiro")));
        await Deno.stat(join(repoDir, skill));
      }
    });
  },
);

Deno.test(
  "installExtension: keepMatchingLockfileEntry deletes nothing from this checkout's own skill dirs, whatever the shared entry lists under another tool",
  async () => {
    for (const shape of ["matching", "no checksum", "other archive"]) {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const archives = {
          [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
        };
        await installArchive(repoDir, lockfile, archives, name);
        const before = await LockfileRepository.create(lockfile.lockfilePath);
        const { checksum, ...entry } = before.getEntry(name)!;
        await before.restoreEntries({
          [name]: {
            ...entry,
            files: [...entry.files!, ".claude/skills/dropped/SKILL.md"],
            ...(shape === "matching" ? { checksum } : {}),
            ...(shape === "other archive" ? { checksum: "sha256:0" } : {}),
          },
        });
        const own = join(repoDir, ".kiro", "skills", "dropped", "SKILL.md");
        await ensureDir(dirname(own));
        await Deno.writeTextFile(own, "the user's own skill");

        await installExtension(
          { name, version: SKILL_VERSION },
          {
            ...skillInstallContext(
              repoDir,
              await LockfileRepository.create(lockfile.lockfilePath),
              archives,
            ),
            skillsDirs: [join(repoDir, ".kiro", "skills")],
            force: true,
            keepMatchingLockfileEntry: true,
          },
        );

        assertEquals(await Deno.readTextFile(own), "the user's own skill");
      });
    }
  },
);

Deno.test(
  "installExtension: keepMatchingLockfileEntry writes an entry that pins another archive or records an old layout",
  async () => {
    for (
      const change of [
        { checksum: "sha256:0000" },
        { files: ["extensions/models/old.ts"] },
      ] as Partial<UpstreamExtensionEntry>[]
    ) {
      await withSkillRepo(async (repoDir, lockfile) => {
        const name = uniqueExtName();
        const archives = {
          [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
        };
        await installArchive(repoDir, lockfile, archives, name);
        const before = await LockfileRepository.create(lockfile.lockfilePath);
        await before.restoreEntries({
          [name]: { ...before.getEntry(name)!, ...change },
        });

        await installExtension(
          { name, version: SKILL_VERSION },
          {
            ...skillInstallContext(
              repoDir,
              await LockfileRepository.create(lockfile.lockfilePath),
              archives,
            ),
            force: true,
            keepMatchingLockfileEntry: true,
          },
        );

        const written = (await LockfileRepository.create(
          lockfile.lockfilePath,
        )).getEntry(name);
        assertEquals(written?.checksum, await computeChecksum(archives[name]));
        assertEquals(
          written?.files?.includes("extensions/models/old.ts"),
          false,
        );
      });
    }
  },
);

Deno.test(
  "installExtension: keepLockfileEntry refuses an archive the entry does not pin, writing nothing",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const pinned = await markLockfileEntry(lockfile, name, {
        checksum: "sha256:0000",
      });
      await removeInstalledTrees(repoDir);

      const restoreLockfile = await LockfileRepository.create(
        lockfile.lockfilePath,
      );
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            {
              ...skillInstallContext(repoDir, restoreLockfile, archives),
              keepLockfileEntry: true,
            },
          ),
        RestoreUnpinnedRefusedError,
      );

      assertEquals(error.extension, name);
      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      assertEquals(await exists(extRootOf(repoDir, name)), false);
    });
  },
);

Deno.test(
  "installExtension: keepLockfileEntry refuses an extension the lockfile does not list, writing nothing",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      const before = await Deno.readTextFile(lockfile.lockfilePath).catch(
        () => null,
      );

      await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            {
              ...skillInstallContext(repoDir, lockfile, archives),
              keepLockfileEntry: true,
            },
          ),
        RestoreUnpinnedRefusedError,
      );

      assertEquals(
        await Deno.readTextFile(lockfile.lockfilePath).catch(() => null),
        before,
      );
      assertEquals(await exists(extRootOf(repoDir, name)), false);
    });
  },
);

Deno.test(
  "installExtension: keepLockfileEntry keeps an entry listing other files and warns",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const tree = await installedTree(repoDir);
      const raw = JSON.parse(await Deno.readTextFile(lockfile.lockfilePath));
      raw[name].files = [...raw[name].files, `${raw[name].files[0]}.gone`];
      const pinned = JSON.stringify(raw, null, 2) + "\n";
      await Deno.writeTextFile(lockfile.lockfilePath, pinned);
      await removeInstalledTrees(repoDir);
      const { logger, warnings } = warningRecorder();

      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(
            repoDir,
            await LockfileRepository.create(lockfile.lockfilePath),
            archives,
            { logger },
          ),
          keepLockfileEntry: true,
        },
      );

      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      assertEquals(await installedTree(repoDir), tree);
      assertEquals(
        warnings.filter((w) => w.includes("lists other files")).length,
        1,
      );
    });
  },
);

Deno.test(
  "installExtension: a keepLockfileEntry install that fails past the swap rolls back and leaves the entry",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const pinned = await Deno.readTextFile(lockfile.lockfilePath);
      await removeInstalledTrees(repoDir);

      // Skills are written after the swap, so this fails past it.
      const blocker = join(repoDir, "not-a-dir");
      await Deno.writeTextFile(blocker, "");
      const restoreLockfile = await LockfileRepository.create(
        lockfile.lockfilePath,
      );
      await assertRejects(() =>
        installExtension(
          { name, version: SKILL_VERSION },
          {
            ...skillInstallContext(repoDir, restoreLockfile, archives, {
              skillsDirs: [join(blocker, "skills")],
            }),
            keepLockfileEntry: true,
          },
        )
      );

      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      assertEquals(await exists(extRootOf(repoDir, name)), false);
      assertEquals(
        await exists(
          join(repoDir, ".swamp", "pulled-extensions", STAGING_DIR_NAME),
        ),
        false,
      );
    });
  },
);

Deno.test(
  "installExtension: keepLockfileEntry keeps an entry recorded before checksums",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const raw = JSON.parse(await Deno.readTextFile(lockfile.lockfilePath));
      delete raw[name].checksum;
      raw[name].serverUrl = "https://pinned.example.invalid";
      const pinned = JSON.stringify(raw, null, 2) + "\n";
      await Deno.writeTextFile(lockfile.lockfilePath, pinned);
      await removeInstalledTrees(repoDir);

      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(
            repoDir,
            await LockfileRepository.create(lockfile.lockfilePath),
            archives,
          ),
          keepLockfileEntry: true,
        },
      );

      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
      assertEquals(await exists(extRootOf(repoDir, name)), true);
    });
  },
);

Deno.test(
  "installExtension: keepLockfileEntry restores a parent and leaves its partly present dependency as it is",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const dep = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive(swapSpec(name, V1_FILES, [dep])),
        [dep]: await buildSkillArchive(swapSpec(dep, V2_FILES)),
      };
      await installArchive(repoDir, lockfile, archives, name);
      const pinned = await Deno.readTextFile(lockfile.lockfilePath);
      const depRoot = extRootOf(repoDir, dep);
      await Deno.remove(join(depRoot, "models", "new_only.ts"));
      await Deno.writeTextFile(join(depRoot, "models", "a.ts"), "// edited\n");
      const depTree = await installedTree(depRoot);
      await Deno.remove(extRootOf(repoDir, name), { recursive: true });

      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(
            repoDir,
            await LockfileRepository.create(lockfile.lockfilePath),
            archives,
            { force: true },
          ),
          keepLockfileEntry: true,
          refuseUnlockedInstalls: true,
        },
      );

      assertEquals(await exists(extRootOf(repoDir, name)), true);
      assertEquals(await installedTree(depRoot), depTree);
      assertEquals(await Deno.readTextFile(lockfile.lockfilePath), pinned);
    });
  },
);

Deno.test(
  "installExtension: keeps the archive's dependency-audit record, read-only and in the lockfile",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const record = JSON.stringify({
        recordVersion: 2,
        bundleFormat: 1,
        bundles: {},
        dependencies: [],
        unaudited: [],
      });
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "x" } },
        files: { "dependency-audit.json": record },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const kept = join(
        extensionInstallRoots(repoDir, name).extensionRoot,
        "dependency-audit.json",
      );
      assertEquals(await Deno.readTextFile(kept), record);
      if (Deno.build.os !== "windows") {
        assertEquals((await Deno.stat(kept)).mode! & 0o222, 0);
      }
      assertEquals(
        lockfile.getEntry(name)?.files?.includes(lockPath(repoDir, kept)),
        true,
      );
    });
  },
);

Deno.test(
  "installExtension: an archive without a dependency-audit record installs without one",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archive = await buildSkillArchive({
        name,
        skills: { foo: { "SKILL.md": "x" } },
      });
      await installExtension(
        { name, version: null },
        skillInstallContext(repoDir, lockfile, { [name]: archive }),
      );
      const kept = join(
        extensionInstallRoots(repoDir, name).extensionRoot,
        "dependency-audit.json",
      );
      assertEquals(await exists(kept), false);
      assertEquals(
        lockfile.getEntry(name)?.files?.includes(lockPath(repoDir, kept)),
        false,
      );
    });
  },
);

function untrustedExtName(): string {
  return `@u/skill-${crypto.randomUUID().slice(0, 8)}`;
}

const TRUST_T = { mode: "trusted", allowedCollectives: ["t"] } as const;

/** registry dependency lists taken from the archives' own manifests */
function policyContext(
  repoDir: string,
  lockfile: LockfileRepository,
  archives: Record<string, Uint8Array>,
  registryDeps: Record<string, string[] | null>,
  downloads: string[],
): InstallContext {
  const base = skillInstallContext(repoDir, lockfile, archives);
  return {
    ...base,
    installPolicy: TRUST_T,
    getVersionDependencies: (name) =>
      Promise.resolve(name in registryDeps ? registryDeps[name] : []),
    downloadArchive: (name, version, channel) => {
      downloads.push(name);
      return base.downloadArchive(name, version, channel);
    },
  };
}

Deno.test(
  "installExtension: under a trusted policy, an untrusted root is refused before any download",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = untrustedExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const downloads: string[] = [];
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            policyContext(repoDir, lockfile, archives, {}, downloads),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused.map((r) => r.reason), [
        "untrusted-collective",
      ]);
      assertStringIncludes(error.message, "swamp extension trust add u");
      assertEquals(downloads, []);
      assertEquals(lockfile.getEntry(name), null);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, an untrusted transitive dependency refuses the whole tree before any download",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const middle = uniqueExtName();
      const leaf = untrustedExtName();
      const archives = {
        [parent]: await buildSkillArchive({
          name: parent,
          skills: { s: { "SKILL.md": "s" } },
          dependencies: [middle],
        }),
        [middle]: await buildSkillArchive({
          name: middle,
          skills: { s: { "SKILL.md": "s" } },
          dependencies: [leaf],
        }),
        [leaf]: await buildSkillArchive({
          name: leaf,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const downloads: string[] = [];
      const error = await assertRejects(
        () =>
          installExtension(
            { name: parent, version: SKILL_VERSION },
            policyContext(repoDir, lockfile, archives, {
              [parent]: [middle],
              [middle]: [leaf],
            }, downloads),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused.length, 1);
      assertEquals(error.refused[0].name, leaf);
      assertEquals(error.refused[0].requiredBy, middle);
      assertEquals(error.partial, false);
      assertStringIncludes(error.message, `required by ${middle}`);
      assertEquals(downloads, []);
      assertEquals(lockfile.getEntry(parent), null);
      assertEquals(lockfile.getEntry(middle), null);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, an all-trusted tree installs",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const { parent, dep, archives } = await buildParentWithDependency();
      const downloads: string[] = [];
      await installExtension(
        { name: parent, version: SKILL_VERSION },
        policyContext(
          repoDir,
          lockfile,
          archives,
          { [parent]: [dep] },
          downloads,
        ),
      );
      assertEquals(lockfile.getEntry(parent)?.version, SKILL_VERSION);
      assertEquals(lockfile.getEntry(dep)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, unknown registry dependencies fail closed",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const downloads: string[] = [];
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            policyContext(
              repoDir,
              lockfile,
              archives,
              { [name]: null },
              downloads,
            ),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused[0].reason, "dependencies-unknown");
      assertEquals(downloads, []);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, a context without a dependency lookup fails closed",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const { getVersionDependencies: _omit, ...ctx } = policyContext(
        repoDir,
        lockfile,
        archives,
        {},
        [],
      );
      const error = await assertRejects(
        () => installExtension({ name, version: SKILL_VERSION }, ctx),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused[0].reason, "dependencies-unknown");
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, a malformed dependency name is refused",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const error = await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            policyContext(repoDir, lockfile, archives, {
              [name]: ["@T/Shouty"],
            }, []),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused[0].reason, "invalid-name");
      assertEquals(error.refused[0].requiredBy, name);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, a manifest dependency the registry did not list is refused before the parent lands",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const sneaky = untrustedExtName();
      const archives = {
        [parent]: await buildSkillArchive({
          name: parent,
          skills: { s: { "SKILL.md": "s" } },
          dependencies: [sneaky],
        }),
        [sneaky]: await buildSkillArchive({
          name: sneaky,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const downloads: string[] = [];
      const error = await assertRejects(
        () =>
          installExtension(
            { name: parent, version: SKILL_VERSION },
            policyContext(
              repoDir,
              lockfile,
              archives,
              { [parent]: [] },
              downloads,
            ),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused[0].name, sneaky);
      assertEquals(error.partial, false);
      assertEquals(downloads, [parent]);
      assertEquals(lockfile.getEntry(parent), null);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, a grandchild the registry misreported is refused and marked partial",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const parent = uniqueExtName();
      const middle = uniqueExtName();
      const sneaky = untrustedExtName();
      const archives = {
        [parent]: await buildSkillArchive({
          name: parent,
          skills: { s: { "SKILL.md": "s" } },
          dependencies: [middle],
        }),
        [middle]: await buildSkillArchive({
          name: middle,
          skills: { s: { "SKILL.md": "s" } },
          dependencies: [sneaky],
        }),
        [sneaky]: await buildSkillArchive({
          name: sneaky,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const error = await assertRejects(
        () =>
          installExtension(
            { name: parent, version: SKILL_VERSION },
            policyContext(repoDir, lockfile, archives, {
              [parent]: [middle],
              [middle]: [],
            }, []),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused[0].name, sneaky);
      assertEquals(error.refused[0].requiredBy, middle);
      assertEquals(error.partial, true);
      assertStringIncludes(error.message, "swamp extension list");
      const fresh = await LockfileRepository.create(lockfile.lockfilePath);
      assertEquals(fresh.getEntry(middle), null);
      assertEquals(fresh.getEntry(parent)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: a null policy installs an untrusted tree as before without asking the registry for dependencies",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = untrustedExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      let asked = 0;
      await installExtension(
        { name, version: SKILL_VERSION },
        {
          ...skillInstallContext(repoDir, lockfile, archives),
          getVersionDependencies: () => {
            asked++;
            return Promise.resolve([]);
          },
        },
      );
      assertEquals(asked, 0);
      assertEquals(lockfile.getEntry(name)?.version, SKILL_VERSION);
    });
  },
);

Deno.test(
  "installExtension: under a trusted policy, a registry that cannot be reached is reported as itself",
  async () => {
    await withSkillRepo(async (repoDir, lockfile) => {
      const name = uniqueExtName();
      const archives = {
        [name]: await buildSkillArchive({
          name,
          skills: { s: { "SKILL.md": "s" } },
        }),
      };
      const downloads: string[] = [];
      await assertRejects(
        () =>
          installExtension(
            { name, version: SKILL_VERSION },
            {
              ...policyContext(repoDir, lockfile, archives, {}, downloads),
              getVersionDependencies: () =>
                Promise.reject(new UserError("registry unreachable")),
            },
          ),
        UserError,
        "registry unreachable",
      );
      assertEquals(downloads, []);
    });
  },
);

Deno.test(
  "extensionPull: upgradeDependencies receives the pulled result and its updates reach the completed data",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() =>
      Promise.resolve({
        ...makeStubInstallResult(ref),
        dependencies: ["@stub/dep"],
      })
    );
    try {
      const received: InstallResult[] = [];
      deps.upgradeDependencies = (pulled) => {
        received.push(pulled);
        return Promise.resolve({
          updates: [{
            status: "updated",
            name: "@stub/dep",
            previousVersion: "2026.01.01.1",
            newVersion: "2026.02.01.1",
          }],
          results: [],
        });
      };

      const events = await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );

      assertEquals(received.map((r) => r.name), ["@stub/ext"]);
      const completed = events.at(-1);
      if (completed?.kind !== "completed") throw new Error("not completed");
      assertEquals(completed.data.dependencyUpdates?.map((u) => u.name), [
        "@stub/dep",
      ]);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: without upgradeDependencies the completed data has no dependencyUpdates",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: "1.0.0" };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );
    try {
      const events = await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );
      const completed = events.at(-1);
      if (completed?.kind !== "completed") throw new Error("not completed");
      assertEquals("dependencyUpdates" in completed.data, false);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: an install that short-circuits does not upgrade dependencies",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() => Promise.resolve(undefined));
    try {
      let calls = 0;
      deps.upgradeDependencies = () => {
        calls++;
        return Promise.resolve({ updates: [], results: [] });
      };
      await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );
      assertEquals(calls, 0);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: a dependency upgrade whose lockfile publish failed rejects after the completed event",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );
    try {
      const unpublished = new ManagedLockfileUnpublishedError(
        new Error("push refused"),
      );
      deps.upgradeDependencies = () =>
        Promise.resolve({ updates: [], results: [], unpublished });
      const events: ExtensionPullEvent[] = [];
      const error = await assertRejects(async () => {
        for await (
          const event of extensionPull(createLibSwampContext(), deps, {
            ref,
            force: false,
          })
        ) {
          events.push(event);
        }
      });
      assertEquals(error, unpublished);
      assertEquals(events.at(-1)?.kind, "completed");
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: a pull of an explicit version does not upgrade dependencies",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: "1.0.0" };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );
    try {
      let calls = 0;
      deps.upgradeDependencies = () => {
        calls++;
        return Promise.resolve({ updates: [], results: [] });
      };
      await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );
      assertEquals(calls, 0);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: an upgrade that changed nothing leaves dependencyUpdates off the result",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult({ ...ref, version: "1.0.0" }))
    );
    try {
      deps.upgradeDependencies = () =>
        Promise.resolve({ updates: [], results: [] });
      const events = await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );
      const completed = events.at(-1);
      if (completed?.kind !== "completed") throw new Error("not completed");
      assertEquals("dependencyUpdates" in completed.data, false);
      assertEquals("dependencyUpgrades" in completed.data, false);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: the installed event reaches the caller before dependency upgrades start",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() =>
      Promise.resolve(makeStubInstallResult(ref))
    );
    try {
      const order: string[] = [];
      deps.upgradeDependencies = () => {
        order.push("upgrade");
        return Promise.resolve({ updates: [], results: [] });
      };

      for await (
        const event of extensionPull(createLibSwampContext(), deps, {
          ref,
          force: false,
        })
      ) {
        order.push(event.kind);
      }

      assertEquals(order, ["installing", "installed", "upgrade", "completed"]);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);

Deno.test(
  "extensionPull: missing dependencies are looked up after the upgrades, over what they installed too",
  async () => {
    const ref: ExtensionRef = { name: "@stub/ext", version: null };
    const deps = await makeStubDeps(() =>
      Promise.resolve({
        ...makeStubInstallResult(ref),
        dependencies: ["@stub/dep"],
      })
    );
    try {
      const order: string[] = [];
      deps.upgradeDependencies = () => {
        order.push("upgrade");
        return Promise.resolve({
          updates: [],
          results: [{
            ...makeStubInstallResult({ name: "@stub/dep", version: "2.0.0" }),
            dependencies: ["@stub/leaf"],
          }],
        });
      };
      deps.findMissing = () => {
        order.push("findMissing");
        return Promise.resolve([{
          name: "@stub/leaf",
          state: "absent",
          expectedPath: ".swamp/pulled-extensions/@stub/leaf",
          missingFiles: [],
          missingFileCount: 0,
          autoResolved: false,
          installsOnNextUse: false,
        }]);
      };

      const events = await collectEvents(
        extensionPull(createLibSwampContext(), deps, { ref, force: false }),
      );

      assertEquals(order, ["upgrade", "findMissing"]);
      const completed = events.at(-1);
      if (completed?.kind !== "completed") throw new Error("not completed");
      assertEquals(completed.missingDependencies?.map((m) => m.name), [
        "@stub/leaf",
      ]);
    } finally {
      await Deno.remove(deps.repoDir, { recursive: true });
    }
  },
);
