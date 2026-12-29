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

import { assertEquals } from "@std/assert/equals";
import { assertRejects } from "@std/assert/rejects";
import { assertStringIncludes } from "@std/assert/string-includes";
import { createLibSwampContext } from "../context.ts";
import { result } from "../stream.ts";
import { collect } from "../testing.ts";
import { join } from "@std/path";
import {
  createDependencyUpgrader,
  createExtensionUpdateDeps,
  extensionUpdate,
  type ExtensionUpdateDeps,
  type ExtensionUpdateEvent,
  type ExtensionUpdateInput,
} from "./update.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import type { UpstreamExtensionsMap } from "../../infrastructure/persistence/upstream_extensions.ts";
import { DuplicateTypeUserError } from "../../domain/extensions/duplicate_type_user_error.ts";
import { ManagedLockfileUnpublishedError } from "./managed_lockfile_transaction.ts";
import type { ExtensionUpdateStatus } from "../../domain/extensions/extension_update_service.ts";
import { extensionInstallRoots } from "../../infrastructure/persistence/paths.ts";

function shorthandUpstream(
  versions: Readonly<Record<string, string>>,
): UpstreamExtensionsMap {
  const map: UpstreamExtensionsMap = {};
  for (const [name, version] of Object.entries(versions)) {
    map[name] = { version, pulledAt: "1970-01-01T00:00:00.000Z" };
  }
  return map;
}

function makeDeps(
  overrides: Partial<ExtensionUpdateDeps> & {
    upstream?: Record<string, string>;
  } = {},
): ExtensionUpdateDeps {
  const { upstream, ...rest } = overrides;
  return {
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      shorthandUpstream(upstream ?? {}),
    ),
    getExtension: () => Promise.resolve(null),
    installExtension: () => Promise.resolve(undefined),
    ...rest,
    readDependencies: rest.readDependencies ?? (() => Promise.resolve([])),
  };
}

function makeCtx() {
  return createLibSwampContext();
}

Deno.test("extensionUpdate: no extensions installed yields no_extensions then completed", async () => {
  const deps = makeDeps();
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "no_extensions");
  assertEquals(events[1].kind, "completed");
  if (events[1].kind === "completed") {
    assertEquals(events[1].mode, "update");
    assertEquals(events[1].data.extensions.length, 0);
  }
});

Deno.test("extensionUpdate: result() resolves on empty installation", async () => {
  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), makeDeps(), { checkOnly: true }),
  );

  assertEquals(completed.kind, "completed");
  assertEquals(completed.mode, "check");
  assertEquals(completed.data.extensions.length, 0);
});

Deno.test("extensionUpdate: specific extension not installed yields error", async () => {
  const deps = makeDeps({ upstream: { "@ns/other": "2026.01.01.1" } });
  const input: ExtensionUpdateInput = {
    extensionName: "@ns/missing",
    checkOnly: false,
  };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "extension_not_installed");
  if (events[0].kind === "extension_not_installed") {
    assertEquals(events[0].name, "@ns/missing");
  }
  assertEquals(events[1].kind, "error");
});

Deno.test("extensionUpdate: a name that is only an object property is not installed", async () => {
  const deps = makeDeps({ upstream: { "@ns/other": "2026.01.01.1" } });
  for (const extensionName of ["constructor", "__proto__", "toString"]) {
    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, { extensionName, checkOnly: false }),
    );
    assertEquals(events.map((event) => event.kind), ["error"], extensionName);
  }
});

Deno.test("extensionUpdate: check mode with updates available", async () => {
  const deps = makeDeps({
    upstream: {
      "@ns/a": "2026.01.01.1",
      "@ns/b": "2026.02.01.1",
    },
    getExtension: (name) => {
      if (name === "@ns/a") {
        return Promise.resolve({ latestVersion: "2026.03.01.1" });
      }
      return Promise.resolve({ latestVersion: "2026.02.01.1" });
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "check");
    const ext = completed.data.extensions;
    assertEquals(ext.length, 2);
    const aStatus = ext.find((e) => e.name === "@ns/a");
    assertEquals(aStatus?.status, "update_available");
    const bStatus = ext.find((e) => e.name === "@ns/b");
    assertEquals(bStatus?.status, "up_to_date");
  }
});

Deno.test("extensionUpdate: check mode all up to date", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.02.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.02.01.1" }),
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "check");
    assertEquals(completed.data.summary.upToDate, 1);
    assertEquals(completed.data.summary.updated, 0);
  }
});

Deno.test("extensionUpdate: update mode successfully updates", async () => {
  const installed: string[] = [];
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: (name, version) => {
      installed.push(`${name}@${version}`);
      return Promise.resolve(undefined);
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(installed, ["@ns/a@2026.03.01.1"]);

  const updating = events.find((e) => e.kind === "updating");
  if (updating?.kind === "updating") {
    assertEquals(updating.name, "@ns/a");
    assertEquals(updating.from, "2026.01.01.1");
    assertEquals(updating.to, "2026.03.01.1");
  }

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "update");
    assertEquals(completed.data.summary.updated, 1);
    assertEquals(completed.data.extensions[0].status, "updated");
  }
});

Deno.test("extensionUpdate: update mode with install failure", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () => {
      return Promise.reject(new Error("Network timeout"));
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "update");
    assertEquals(completed.data.summary.failed, 1);
    assertEquals(completed.data.extensions[0].status, "failed");
  }
});

Deno.test("extensionUpdate: a skill dir conflict leaves the extension not updated, points at pull, and the bulk update continues", async () => {
  const installed: string[] = [];
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: (name) => {
      installed.push(name);
      if (name === "@ns/a") {
        const dir = ".claude/skills/myskill";
        return Promise.reject(new ConflictError([dir], [dir]));
      }
      return Promise.resolve(undefined);
    },
  });

  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  );

  assertEquals(installed, ["@ns/a", "@ns/b"]);
  assertEquals(completed.kind, "completed");
  const a = completed.data.extensions.find((e) => e.name === "@ns/a");
  assertEquals(a?.status, "failed");
  const error = a?.status === "failed" ? a.error : "";
  assertStringIncludes(error, ".claude/skills/myskill");
  assertStringIncludes(error, "swamp extension pull @ns/a@2026.03.01.1");
  assertEquals(error.includes("--force"), false);
  assertEquals(error.includes("\n"), false);
  assertEquals(
    completed.data.extensions.find((e) => e.name === "@ns/b")?.status,
    "updated",
  );
});

function collision(
  rollback: ConstructorParameters<typeof DuplicateTypeUserError>[0]["rollback"],
): DuplicateTypeUserError {
  const occupant = (name: string) => ({
    extensionName: name,
    extensionVersion: "2026.01.01.1",
    canonicalPath: `/repo/${name}/models/m.ts`,
  });
  return new DuplicateTypeUserError({
    kind: "model",
    typeNormalized: "@ns/shared",
    existing: occupant("@ns/b"),
    conflicting: occupant("@ns/a"),
    rollback,
  });
}

Deno.test("extensionUpdate: a collision that was rolled back reports the version still installed (swamp-club#2724)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(collision({ status: "rolled-back" })),
  });

  const completed = (await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  )).find((e) => e.kind === "completed");

  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const status = completed.data.extensions[0];
    assertEquals(status.status, "failed");
    if (status.status === "failed") {
      assertEquals(status.installedVersion, "2026.01.01.1");
    }
  }
});

Deno.test("extensionUpdate: a collision whose install was kept reports kept_with_collision with both versions (swamp-club#2724)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(collision({
        status: "kept",
        kept: [{
          name: "@ns/a",
          version: "2026.03.01.1",
          priorVersion: "2026.01.01.1",
        }],
      })),
  });

  const completed = (await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  )).find((e) => e.kind === "completed");

  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const status = completed.data.extensions[0];
    assertEquals(status.status, "kept_with_collision");
    if (status.status === "kept_with_collision") {
      assertEquals(status.name, "@ns/a");
      assertEquals(status.previousVersion, "2026.01.01.1");
      assertEquals(status.newVersion, "2026.03.01.1");
      assertEquals(status.error.includes("installed anyway"), true);
    }
    assertEquals(completed.data.summary.failed, 0);
    assertEquals(completed.data.summary.keptWithCollision, 1);
  }
});

Deno.test("extensionUpdate: registry fetch failure records not_found", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve(null),
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.extensions[0].status, "not_found");
    assertEquals(completed.data.summary.failed, 1);
  }
});

import {
  ConflictError,
  type InstallResult,
  type ShadowedTypeInfo,
} from "./pull.ts";

function buildInstallResult(
  name: string,
  version: string,
  pruned: string[],
  shadowedTypes: ShadowedTypeInfo[] = [],
): InstallResult {
  return {
    name,
    version,
    description: undefined,
    extractedFiles: [`.swamp/pulled-extensions/${name}/models/main.ts`],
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
    shadowedTypes,
    createdPaths: [`.swamp/pulled-extensions/${name}/models/main.ts`],
  };
}

Deno.test(
  "extensionUpdate: emits shadowed-by-local event when installExtension returns shadowedTypes",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(
          buildInstallResult(name, version, [], [
            {
              type: "@ns/a",
              kind: "model",
              localSourcePath: "/repo/extensions/models/a.ts",
            },
          ]),
        ),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    const shadowed = events.find((e) => e.kind === "shadowed-by-local");
    if (shadowed?.kind !== "shadowed-by-local") {
      throw new Error(
        `expected shadowed-by-local event, got: ${
          events.map((e) => e.kind).join(", ")
        }`,
      );
    }
    assertEquals(shadowed.name, "@ns/a");
    assertEquals(shadowed.types.length, 1);
    assertEquals(shadowed.types[0].type, "@ns/a");
    assertEquals(shadowed.types[0].kind, "model");
    assertEquals(
      shadowed.types[0].localSourcePath,
      "/repo/extensions/models/a.ts",
    );
  },
);

Deno.test(
  "extensionUpdate: no shadowed-by-local event when shadowedTypes is empty",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(buildInstallResult(name, version, [])),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "shadowed-by-local"),
      undefined,
    );
  },
);

Deno.test(
  "extensionUpdate: no shadowed-by-local event when shadowedTypes is undefined",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) => {
        const r = buildInstallResult(name, version, []);
        r.shadowedTypes = undefined;
        return Promise.resolve(r);
      },
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "shadowed-by-local"),
      undefined,
    );
  },
);

Deno.test(
  "extensionUpdate: emits orphans-pruned event when installExtension returns pruned paths",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(
          buildInstallResult(name, version, [
            ".swamp/pulled-extensions/@ns/a/models/old_helper.ts",
          ]),
        ),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    const orphansPruned = events.find((e) => e.kind === "orphans-pruned");
    if (orphansPruned?.kind !== "orphans-pruned") {
      throw new Error(
        `expected orphans-pruned event, got: ${
          events.map((e) => e.kind).join(", ")
        }`,
      );
    }
    assertEquals(orphansPruned.name, "@ns/a");
    assertEquals(orphansPruned.from, "2026.01.01.1");
    assertEquals(orphansPruned.to, "2026.03.01.1");
    assertEquals(orphansPruned.paths, [
      ".swamp/pulled-extensions/@ns/a/models/old_helper.ts",
    ]);
  },
);

Deno.test("extensionUpdate: check mode includes channel from lockfile in status", async () => {
  const deps: ExtensionUpdateDeps = {
    readDependencies: () => Promise.resolve([]),
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      {
        "@ns/a": {
          version: "2026.01.01.1",
          pulledAt: "1970-01-01T00:00:00.000Z",
          channel: "beta",
        },
      },
    ),
    getExtension: () => Promise.resolve({ latestVersion: "2026.02.01.1" }),
    installExtension: () => Promise.resolve(undefined),
  };
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const ext = completed.data.extensions[0];
    assertEquals(ext.status, "update_available");
    if (ext.status === "update_available") {
      assertEquals(ext.channel, "beta");
    }
  }
});

Deno.test("extensionUpdate: update mode includes channel from lockfile in updated status", async () => {
  const deps: ExtensionUpdateDeps = {
    readDependencies: () => Promise.resolve([]),
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      {
        "@ns/a": {
          version: "2026.01.01.1",
          pulledAt: "1970-01-01T00:00:00.000Z",
          channel: "beta",
        },
      },
    ),
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () => Promise.resolve(undefined),
  };
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const ext = completed.data.extensions[0];
    assertEquals(ext.status, "updated");
    if (ext.status === "updated") {
      assertEquals(ext.channel, "beta");
    }
  }
});

Deno.test(
  "extensionUpdate: NO orphans-pruned event when result has empty pruned list",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(buildInstallResult(name, version, [])),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "orphans-pruned"),
      undefined,
    );
  },
);

Deno.test("extensionUpdate: check mode carries fallbackLockfile to completed", async () => {
  const deps = makeDeps({
    upstream: { "@test/ext": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.01.01.1" }),
  });

  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, {
      checkOnly: true,
      fallbackLockfile: true,
    }),
  );

  assertEquals(completed.fallbackLockfile, true);
});

Deno.test("extensionUpdate: empty fallback lockfile still carries fallbackLockfile", async () => {
  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), makeDeps(), {
      checkOnly: true,
      fallbackLockfile: true,
    }),
  );

  assertEquals(completed.fallbackLockfile, true);
});

Deno.test("extensionUpdate: an update whose only failure is the lockfile publish counts as updated, then rejects (swamp-club#2838)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(
        new ManagedLockfileUnpublishedError(new Error("push refused")),
      ),
  });
  const events: ExtensionUpdateEvent[] = [];

  await assertRejects(
    async () => {
      for await (
        const event of extensionUpdate(makeCtx(), deps, { checkOnly: false })
      ) {
        events.push(event);
      }
    },
    ManagedLockfileUnpublishedError,
    "push refused",
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.summary.failed, 0);
    assertEquals(completed.data.extensions[0].status, "updated");
  }
});

function installResult(
  name: string,
  version: string,
  dependencies: string[] = [],
): InstallResult {
  return { ...buildInstallResult(name, version, []), dependencies };
}

interface ClosureFixture {
  deps: ExtensionUpdateDeps;
  installed: string[];
  lookups: Array<{ name: string; channel?: string }>;
  dependencyReads: string[];
  lockfilePath: string;
  [Symbol.asyncDispose](): Promise<void>;
}

// the installer writes the lockfile on disk, as a real install does, so the walk's refresh sees it
async function closureFixture(options: {
  installed: Record<string, string | { version: string; channel: string }>;
  latest: Record<string, string>;
  dependencies?: Record<string, string[]>;
  newDependencies?: Record<string, string[]>;
  /** extensions an install of the key puts in for its dependencies */
  installsAlongside?: Record<string, string[]>;
  /** names whose install refuses to overwrite existing files */
  conflicts?: string[];
  /** dependencies recorded in the lockfile entry */
  recorded?: Record<string, string[]>;
  /** names whose manifest is not on disk */
  missing?: string[];
}): Promise<ClosureFixture> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_update_closure_" });
  const lockfilePath = join(dir, "upstream_extensions.json");
  const map: UpstreamExtensionsMap = {};
  for (const [name, entry] of Object.entries(options.installed)) {
    map[name] = typeof entry === "string"
      ? { version: entry, pulledAt: "1970-01-01T00:00:00.000Z" }
      : { ...entry, pulledAt: "1970-01-01T00:00:00.000Z" };
    const recorded = options.recorded?.[name];
    if (recorded) map[name].dependencies = recorded;
  }
  await Deno.writeTextFile(lockfilePath, JSON.stringify(map));

  const installed: string[] = [];
  const lookups: Array<{ name: string; channel?: string }> = [];
  const dependencyReads: string[] = [];
  const deps: ExtensionUpdateDeps = {
    lockfileRepository: await LockfileRepository.create(lockfilePath),
    getExtension: (name, channel) => {
      lookups.push({ name, channel });
      const latestVersion = options.latest[name];
      return Promise.resolve(
        latestVersion === undefined ? null : { latestVersion },
      );
    },
    installExtension: async (name, version, channel) => {
      if (options.conflicts?.includes(name)) {
        throw new ConflictError([`.swamp/pulled-extensions/${name}/x.ts`]);
      }
      installed.push(`${name}@${version}`);
      const lockfile = new LockfileRepository(lockfilePath);
      await lockfile.writeEntry(name, version, [], { channel });
      const alongside = options.installsAlongside?.[name] ?? [];
      for (const dep of alongside) {
        await lockfile.writeEntry(dep, options.latest[dep], []);
      }
      return {
        ...installResult(
          name,
          version,
          options.newDependencies?.[name] ?? options.dependencies?.[name] ??
            [],
        ),
        dependencyResults: alongside.map((dep) =>
          installResult(
            dep,
            options.latest[dep],
            options.newDependencies?.[dep] ?? [],
          )
        ),
      };
    },
    readDependencies: (name) => {
      dependencyReads.push(name);
      if (options.missing?.includes(name)) return Promise.resolve(null);
      return Promise.resolve(options.dependencies?.[name] ?? []);
    },
  };
  return {
    deps,
    installed,
    lookups,
    dependencyReads,
    lockfilePath,
    async [Symbol.asyncDispose]() {
      await Deno.remove(dir, { recursive: true });
    },
  };
}

async function completedData(
  deps: ExtensionUpdateDeps,
  input: ExtensionUpdateInput,
) {
  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return completed.data;
}

function statusOf(
  extensions: ExtensionUpdateStatus[],
): Array<[string, string]> {
  return extensions.map((s) => [s.name, s.status]);
}

Deno.test("extensionUpdate: updating by name also upgrades an outdated installed dependency", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1", "@ns/b@2026.02.01.1"]);
  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "updated"],
    ["@ns/b", "updated"],
  ]);
  assertEquals(data.summary.updated, 2);
});

Deno.test("extensionUpdate: updating by name leaves an up-to-date dependency alone", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.02.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1"]);
  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "updated"],
    ["@ns/b", "up_to_date"],
  ]);
});

Deno.test("extensionUpdate: updating by name walks through current dependencies to an outdated one", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
    dependencies: { "@ns/a": ["@ns/b"], "@ns/b": ["@ns/c"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/c@2026.02.01.1"]);
});

Deno.test("extensionUpdate: a dependency cycle upgrades each extension once and ends", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"], "@ns/b": ["@ns/a"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1", "@ns/b@2026.02.01.1"]);
});

Deno.test("extensionUpdate: a dependency the new version adds is upgraded when installed and outdated", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    newDependencies: { "@ns/a": ["@ns/b"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1", "@ns/b@2026.02.01.1"]);
  // a just-installed node's dependencies come from its new manifest; only the
  // pin scan reads the installed ones
  assertEquals(f.dependencyReads, ["@ns/a", "@ns/b"]);
});

Deno.test("extensionUpdate: a dependency with no lockfile entry is not checked", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.02.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/missing": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/missing"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(f.lookups.map((l) => l.name), ["@ns/a"]);
  assertEquals(statusOf(data.extensions), [["@ns/a", "up_to_date"]]);
});

Deno.test("extensionUpdate: a dependency name that is not a scoped extension name is skipped", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/../../escape": "2026.01.01.1",
    },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/../../escape": "2026.02.01.1",
    },
    dependencies: {
      "@ns/a": [
        "@ns/../../escape",
        "no-scope",
        "@NS/Upper",
        "@ns/b@>=2026.01.01.1",
      ],
    },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/b@2026.02.01.1"]);
  assertEquals([...new Set(f.dependencyReads)].sort(), ["@ns/a", "@ns/b"]);
  assertEquals(f.lookups.map((l) => l.name), ["@ns/a", "@ns/b"]);
});

Deno.test("extensionUpdate: a dependency whose lockfile version is a constraint is reported failed and the walk goes on", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": ">=2026.01.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
    dependencies: { "@ns/a": ["@ns/b", "@ns/c"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(f.installed, ["@ns/c@2026.02.01.1"]);
  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "up_to_date"],
    ["@ns/b", "failed"],
    ["@ns/c", "updated"],
  ]);
});

Deno.test("extensionUpdate: a dependency on the beta channel is checked and upgraded on beta", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": { version: "2026.01.01.1", channel: "beta" },
    },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.lookups[1], { name: "@ns/b", channel: "beta" });
  assertEquals(
    new LockfileRepository(f.lockfilePath).getEntry("@ns/b")?.channel,
    undefined,
  );
  await f.deps.lockfileRepository.refresh();
  assertEquals(f.deps.lockfileRepository.getEntry("@ns/b")?.channel, "beta");
});

Deno.test("extensionUpdate: a dependency missing from the registry is not_found while the named one updates", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "updated"],
    ["@ns/b", "not_found"],
  ]);
});

Deno.test("extensionUpdate: check by name reports the dependency closure without installing", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: true,
  });

  assertEquals(f.installed, []);
  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "update_available"],
    ["@ns/b", "update_available"],
  ]);
});

Deno.test("extensionUpdate: updating everything installs each extension once", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  await completedData(f.deps, { checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1", "@ns/b@2026.02.01.1"]);
  // only the pin scan reads manifests
  assertEquals(f.dependencyReads, ["@ns/a", "@ns/b"]);
});

Deno.test("createDependencyUpgrader: upgrades a pulled extension's outdated installed dependencies and reports only changes", async () => {
  await using f = await closureFixture({
    installed: { "@ns/b": "2026.01.01.1", "@ns/c": "2026.02.01.1" },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
  });
  // the pull lands after the upgrader's snapshot was taken
  await new LockfileRepository(f.lockfilePath).writeEntry(
    "@ns/a",
    "2026.02.01.1",
    [],
  );

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/a", "2026.02.01.1", ["@ns/b", "@ns/c", "@ns/a"]),
  );

  assertEquals(f.installed, ["@ns/b@2026.02.01.1"]);
  assertEquals(f.lookups.map((l) => l.name), ["@ns/b", "@ns/c"]);
  assertEquals(statusOf(outcome.updates), [["@ns/b", "updated"]]);
  assertEquals(outcome.unpublished, undefined);
});

Deno.test("createExtensionUpdateDeps: readDependencies reads the installed manifest and refuses names that are not scoped", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_update_readdeps_" });
  try {
    const root = extensionInstallRoots(repoDir, "@ns/a").extensionRoot;
    await Deno.mkdir(root, { recursive: true });
    await Deno.writeTextFile(
      join(root, "manifest.yaml"),
      JSON.stringify({
        manifestVersion: 1,
        name: "@ns/a",
        version: "2026.02.01.1",
        models: ["model.ts"],
        dependencies: ["@ns/b"],
      }),
    );
    const deps = await createExtensionUpdateDeps({
      lockfilePath: join(repoDir, "upstream_extensions.json"),
      repoDir,
      installExtension: () => Promise.resolve(undefined),
    });

    assertEquals(await deps.readDependencies("@ns/a"), ["@ns/b"]);
    assertEquals(await deps.readDependencies("@ns/not-installed"), null);
    assertEquals(await deps.readDependencies("@ns/../a"), []);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("createDependencyUpgrader: a dependency the pull restored at the shared lockfile's version is upgraded as if its files had been there", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
    dependencies: { "@ns/b": ["@ns/c"] },
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)({
    ...installResult("@ns/a", "2026.02.01.1", ["@ns/b"]),
    dependencyResults: [installResult("@ns/b", "2026.01.01.1")],
  });

  assertEquals(f.installed, ["@ns/b@2026.02.01.1", "@ns/c@2026.02.01.1"]);
  assertEquals(statusOf(outcome.updates), [
    ["@ns/b", "updated"],
    ["@ns/c", "updated"],
  ]);
});

Deno.test("extensionUpdate: a dependency referenced at an exact version is not upgraded, but its own dependencies are", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
    dependencies: { "@ns/a": ["@ns/b@2026.01.01.1"], "@ns/b": ["@ns/c"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(f.installed, ["@ns/c@2026.02.01.1"]);
  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "up_to_date"],
    ["@ns/b", "held"],
    ["@ns/c", "updated"],
  ]);
});

Deno.test("extensionUpdate: a dependency an upgrade installed alongside at latest is checked and left", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    newDependencies: { "@ns/a": ["@ns/b"] },
    installsAlongside: { "@ns/a": ["@ns/b"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1"]);
  assertEquals(f.lookups.map((l) => l.name), ["@ns/a", "@ns/b"]);
});

Deno.test("extensionUpdate: updating by name with upgradeDependencies false leaves dependencies", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
    upgradeDependencies: false,
  });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1"]);
  assertEquals(statusOf(data.extensions), [["@ns/a", "updated"]]);
});

Deno.test("extensionUpdate: a pin holds whichever reference to the name the walk reaches first", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/leaf": "2026.01.01.1",
    },
    latest: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/leaf": "2026.02.01.1",
    },
    dependencies: {
      "@ns/top": ["@ns/b", "@ns/a"],
      "@ns/b": ["@ns/leaf"],
      "@ns/a": ["@ns/leaf@2026.01.01.1"],
    },
  });

  await completedData(f.deps, { extensionName: "@ns/top", checkOnly: false });

  assertEquals(f.installed, []);
});

Deno.test("extensionUpdate: a pin deeper than an unpinned reference to the same name still holds", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/leaf": "2026.01.01.1",
    },
    latest: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/leaf": "2026.02.01.1",
    },
    dependencies: {
      "@ns/top": ["@ns/leaf", "@ns/a"],
      "@ns/a": ["@ns/leaf@2026.01.01.1"],
    },
  });

  await completedData(f.deps, { extensionName: "@ns/top", checkOnly: false });

  assertEquals(f.installed, []);
});

Deno.test("extensionUpdate: a pin an upgraded manifest adds holds a name already queued unpinned", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/top": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/c": "2026.02.01.1",
      "@ns/leaf": "2026.01.01.1",
    },
    latest: {
      "@ns/top": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
      "@ns/leaf": "2026.02.01.1",
    },
    dependencies: { "@ns/top": ["@ns/c", "@ns/b"], "@ns/c": ["@ns/leaf"] },
    newDependencies: { "@ns/b": ["@ns/leaf@2026.01.01.1"] },
  });

  await completedData(f.deps, { extensionName: "@ns/top", checkOnly: false });

  assertEquals(f.installed, ["@ns/b@2026.02.01.1"]);
});

Deno.test("extensionUpdate: the named extension is upgraded even when a dependency pins it", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.02.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"], "@ns/b": ["@ns/a@2026.01.01.1"] },
  });

  await completedData(f.deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1"]);
});

Deno.test("createDependencyUpgrader: a dependency whose upgrade would overwrite files is left installed and reported available, not failed", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/parent": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/parent": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
    conflicts: ["@ns/b"],
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/parent", "2026.02.01.1", ["@ns/b", "@ns/c"]),
  );

  assertEquals(f.installed, ["@ns/c@2026.02.01.1"]);
  assertEquals(outcome.updates[0], {
    status: "update_available",
    name: "@ns/b",
    installedVersion: "2026.01.01.1",
    latestVersion: "2026.02.01.1",
    channel: undefined,
    reason:
      "its upgrade would overwrite existing files; run swamp extension pull @ns/b to review them",
  });
  assertEquals(statusOf(outcome.updates.slice(1)), [["@ns/c", "updated"]]);
  assertEquals(
    (await LockfileRepository.create(f.lockfilePath)).getEntry("@ns/b")
      ?.version,
    "2026.01.01.1",
  );
});

Deno.test("createDependencyUpgrader: a pin in an installed extension outside the closure holds", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
    },
    latest: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
    },
    dependencies: {
      "@ns/u1": ["@ns/shared"],
      "@ns/u2": ["@ns/shared@2026.01.01.1"],
    },
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/u1", "2026.02.01.1", ["@ns/shared"]),
  );

  assertEquals(f.installed, []);
  assertEquals(outcome.updates, [{
    status: "held",
    name: "@ns/shared",
    installedVersion: "2026.01.01.1",
    latestVersion: "2026.02.01.1",
    pinnedBy: [{ by: "@ns/u2", version: "2026.01.01.1" }],
    reason: "pinned: @ns/u2 pins 2026.01.01.1",
    channel: undefined,
  }]);
});

Deno.test("extensionUpdate: updating by name leaves a dependency another installed extension pins", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u1": "2026.01.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
    },
    latest: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
    },
    dependencies: {
      "@ns/u1": ["@ns/shared"],
      "@ns/u2": ["@ns/shared@2026.01.01.1"],
    },
  });

  await completedData(f.deps, { extensionName: "@ns/u1", checkOnly: false });

  assertEquals(f.installed, ["@ns/u1@2026.02.01.1"]);
});

Deno.test("extensionUpdate: updating by name installs the named extension with installExtension and its dependencies with installDependency", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });
  const asDependency: string[] = [];
  const deps: ExtensionUpdateDeps = {
    ...f.deps,
    installDependency: (name, version, channel) => {
      asDependency.push(name);
      return f.deps.installExtension(name, version, channel);
    },
  };

  await completedData(deps, { extensionName: "@ns/a", checkOnly: false });

  assertEquals(f.installed, ["@ns/a@2026.02.01.1", "@ns/b@2026.02.01.1"]);
  assertEquals(asDependency, ["@ns/b"]);
});

Deno.test("createDependencyUpgrader: every upgrade goes through installDependency", async () => {
  await using f = await closureFixture({
    installed: { "@ns/p": "2026.02.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/p": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
  });
  const asDependency: string[] = [];
  const deps: ExtensionUpdateDeps = {
    ...f.deps,
    installDependency: (name, version, channel) => {
      asDependency.push(name);
      return f.deps.installExtension(name, version, channel);
    },
  };

  await createDependencyUpgrader(makeCtx(), deps)(
    installResult("@ns/p", "2026.02.01.1", ["@ns/b"]),
  );

  assertEquals(asDependency, ["@ns/b"]);
});

Deno.test("createDependencyUpgrader: a cancelled request installs no further dependency", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/p": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/c": "2026.01.01.1",
    },
    latest: {
      "@ns/p": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/c": "2026.02.01.1",
    },
  });
  const controller = new AbortController();
  const deps: ExtensionUpdateDeps = {
    ...f.deps,
    installDependency: async (name, version, channel) => {
      const result = await f.deps.installExtension(name, version, channel);
      controller.abort();
      return result;
    },
  };

  const outcome = await createDependencyUpgrader(
    createLibSwampContext({ signal: controller.signal }),
    deps,
  )(installResult("@ns/p", "2026.02.01.1", ["@ns/b", "@ns/c"]));

  assertEquals(f.installed, ["@ns/b@2026.02.01.1"]);
  assertEquals(statusOf(outcome.updates), [["@ns/b", "updated"]]);
});

Deno.test("extensionUpdate: a cancelled request stops before the named extension's dependencies", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });
  const controller = new AbortController();
  const deps: ExtensionUpdateDeps = {
    ...f.deps,
    installExtension: async (name, version, channel) => {
      const result = await f.deps.installExtension(name, version, channel);
      controller.abort();
      return result;
    },
  };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(
      createLibSwampContext({ signal: controller.signal }),
      deps,
      {
        extensionName: "@ns/a",
        checkOnly: false,
      },
    ),
  );

  assertEquals(f.installed, ["@ns/a@2026.02.01.1"]);
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  assertEquals(statusOf(completed.data.extensions), [["@ns/a", "updated"]]);
});

Deno.test("createDependencyUpgrader: a pin recorded in the lockfile holds when the pinning extension's files are not in this checkout", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
    },
    latest: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
    },
    recorded: { "@ns/u2": ["@ns/shared@2026.01.01.1"] },
    missing: ["@ns/u2"],
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/u1", "2026.02.01.1", ["@ns/shared"]),
  );

  assertEquals(f.installed, []);
  assertEquals(statusOf(outcome.updates), [["@ns/shared", "held"]]);
  assertEquals(f.dependencyReads.includes("@ns/u2"), false);
});

Deno.test("createDependencyUpgrader: an installed extension whose pins cannot be read declares none, and is named when a dependency moves", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u1": "2026.02.01.1",
      "@ns/legacy": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
    },
    latest: {
      "@ns/u1": "2026.02.01.1",
      "@ns/legacy": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
    },
    missing: ["@ns/legacy"],
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/u1", "2026.02.01.1", ["@ns/shared"]),
  );

  assertEquals(f.installed, ["@ns/shared@2026.02.01.1"]);
  assertEquals(statusOf(outcome.updates), [["@ns/shared", "updated"]]);
  assertEquals(outcome.pinsUnknown, ["@ns/legacy"]);
});

Deno.test("createDependencyUpgrader: unread pins are not reported when no dependency moved", async () => {
  await using f = await closureFixture({
    installed: { "@ns/legacy": "2026.02.01.1", "@ns/shared": "2026.02.01.1" },
    latest: { "@ns/legacy": "2026.02.01.1", "@ns/shared": "2026.02.01.1" },
    missing: ["@ns/legacy"],
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/u1", "2026.02.01.1", ["@ns/shared"]),
  );

  assertEquals(outcome.pinsUnknown, undefined);
});

Deno.test("createDependencyUpgrader: a dependency pinned above its installed version moves to the pin, not to latest", async () => {
  await using f = await closureFixture({
    installed: { "@ns/pp": "2026.02.01.1", "@ns/pd": "2026.01.01.1" },
    latest: { "@ns/pp": "2026.02.01.1", "@ns/pd": "2026.03.01.1" },
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/pp", "2026.02.01.1", ["@ns/pd@2026.02.01.1"]),
  );

  assertEquals(f.installed, ["@ns/pd@2026.02.01.1"]);
  assertEquals(statusOf(outcome.updates), [["@ns/pd", "updated"]]);
});

Deno.test("extensionUpdate: updating by name moves a dependency to its pin, and check mode reports the move", async () => {
  await using f = await closureFixture({
    installed: { "@ns/pp": "2026.02.01.1", "@ns/pd": "2026.01.01.1" },
    latest: { "@ns/pp": "2026.02.01.1", "@ns/pd": "2026.03.01.1" },
    dependencies: { "@ns/pp": ["@ns/pd@2026.02.01.1"] },
  });

  const checked = await completedData(f.deps, {
    extensionName: "@ns/pp",
    checkOnly: true,
  });
  assertEquals(checked.extensions[1], {
    status: "update_available",
    name: "@ns/pd",
    installedVersion: "2026.01.01.1",
    latestVersion: "2026.02.01.1",
    channel: undefined,
    reason: "to the pinned version: @ns/pp pins 2026.02.01.1",
    pinnedBy: [{ by: "@ns/pp", version: "2026.02.01.1" }],
  });
  assertEquals(f.installed, []);

  await completedData(f.deps, { extensionName: "@ns/pp", checkOnly: false });
  assertEquals(f.installed, ["@ns/pd@2026.02.01.1"]);
});

Deno.test("extensionUpdate: a dependency installed above its pin, or pinned to two versions, is held and reported", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/newer": "2026.03.01.1",
      "@ns/split": "2026.01.01.1",
    },
    latest: {
      "@ns/top": "2026.02.01.1",
      "@ns/a": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/newer": "2026.03.01.1",
      "@ns/split": "2026.04.01.1",
    },
    dependencies: {
      "@ns/top": ["@ns/a", "@ns/b"],
      "@ns/a": ["@ns/newer@2026.02.01.1", "@ns/split@2026.02.01.1"],
      "@ns/b": ["@ns/split@2026.03.01.1"],
    },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/top",
    checkOnly: false,
  });

  assertEquals(f.installed, []);
  assertEquals(statusOf(data.extensions), [
    ["@ns/top", "up_to_date"],
    ["@ns/a", "up_to_date"],
    ["@ns/b", "up_to_date"],
    ["@ns/newer", "held"],
    ["@ns/split", "held"],
  ]);
  assertEquals(data.summary.held, 2);
});

Deno.test("extensionUpdate: check by name shows a dependency a pin holds back from a newer version", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
    },
    latest: {
      "@ns/u1": "2026.02.01.1",
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
    },
    dependencies: {
      "@ns/u1": ["@ns/shared"],
      "@ns/u2": ["@ns/shared@2026.01.01.1"],
    },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/u1",
    checkOnly: true,
  });

  assertEquals(statusOf(data.extensions), [
    ["@ns/u1", "up_to_date"],
    ["@ns/shared", "held"],
  ]);
});

Deno.test("extensionUpdate: updating a pinned extension by name says which pin it breaks", async () => {
  await using f = await closureFixture({
    installed: { "@ns/u2": "2026.02.01.1", "@ns/shared": "2026.01.01.1" },
    latest: { "@ns/u2": "2026.02.01.1", "@ns/shared": "2026.02.01.1" },
    dependencies: { "@ns/u2": ["@ns/shared@2026.01.01.1"] },
  });

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), f.deps, {
      extensionName: "@ns/shared",
      checkOnly: false,
    }),
  );

  assertEquals(f.installed, ["@ns/shared@2026.02.01.1"]);
  assertEquals(events.find((e) => e.kind === "pin_overridden"), {
    kind: "pin_overridden",
    name: "@ns/shared",
    version: "2026.02.01.1",
    pinnedBy: [{ by: "@ns/u2", version: "2026.01.01.1" }],
  });
});

Deno.test("extensionUpdate: updating everything holds a pinned extension and moves one to its pin", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.01.01.1",
      "@ns/pp": "2026.02.01.1",
      "@ns/pd": "2026.01.01.1",
      "@ns/free": "2026.01.01.1",
    },
    latest: {
      "@ns/u2": "2026.02.01.1",
      "@ns/shared": "2026.02.01.1",
      "@ns/pp": "2026.02.01.1",
      "@ns/pd": "2026.03.01.1",
      "@ns/free": "2026.02.01.1",
    },
    dependencies: {
      "@ns/u2": ["@ns/shared@2026.01.01.1"],
      "@ns/pp": ["@ns/pd@2026.02.01.1"],
    },
  });

  const data = await completedData(f.deps, { checkOnly: false });

  assertEquals(f.installed, ["@ns/pd@2026.02.01.1", "@ns/free@2026.02.01.1"]);
  assertEquals(
    data.extensions.find((s) => s.name === "@ns/shared")?.status,
    "held",
  );
});

Deno.test("createDependencyUpgrader: an upgraded manifest's pins replace the ones its previous version declared", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/p": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/leaf": "2026.01.01.1",
    },
    latest: {
      "@ns/p": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/leaf": "2026.02.01.1",
    },
    dependencies: { "@ns/b": ["@ns/leaf@2026.01.01.1"] },
    newDependencies: { "@ns/b": ["@ns/leaf"] },
  });

  await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/p", "2026.02.01.1", ["@ns/b", "@ns/leaf"]),
  );

  assertEquals(f.installed, ["@ns/b@2026.02.01.1", "@ns/leaf@2026.02.01.1"]);
});

Deno.test("createDependencyUpgrader: reports the pins another installed extension holds on the pulled extension that the pull broke", async () => {
  await using f = await closureFixture({
    installed: { "@ns/u2": "2026.02.01.1", "@ns/shared": "2026.02.01.1" },
    latest: { "@ns/u2": "2026.02.01.1", "@ns/shared": "2026.02.01.1" },
    dependencies: { "@ns/u2": ["@ns/shared@2026.01.01.1"] },
  });

  const outcome = await createDependencyUpgrader(makeCtx(), f.deps)(
    installResult("@ns/shared", "2026.02.01.1"),
  );

  assertEquals(outcome.pinOverrides, [
    { by: "@ns/u2", version: "2026.01.01.1" },
  ]);
});

Deno.test("extensionUpdate: with no pins readable, plain update moves everything as on a lockfile without them, and warns", async () => {
  for (const checkOnly of [true, false]) {
    await using f = await closureFixture({
      installed: { "@ns/legacy": "2026.01.01.1", "@ns/a": "2026.01.01.1" },
      latest: { "@ns/legacy": "2026.02.01.1", "@ns/a": "2026.02.01.1" },
      missing: ["@ns/legacy", "@ns/a"],
    });

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), f.deps, { checkOnly }),
    );

    const completed = events.at(-1);
    if (completed?.kind !== "completed") throw new Error("no completed event");
    assertEquals(
      statusOf(completed.data.extensions),
      checkOnly
        ? [["@ns/legacy", "update_available"], ["@ns/a", "update_available"]]
        : [["@ns/legacy", "updated"], ["@ns/a", "updated"]],
    );
    assertEquals(events.at(-2), {
      kind: "pins_unknown",
      names: ["@ns/a", "@ns/legacy"],
    });
  }
});

Deno.test("extensionUpdate: an upgrade that records an extension's pins takes it off the unread list", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/app": "2026.01.01.1",
      "@ns/dep": "2026.01.01.1",
      "@ns/other": "2026.01.01.1",
    },
    latest: {
      "@ns/app": "2026.02.01.1",
      "@ns/dep": "2026.02.01.1",
      "@ns/other": "2026.01.01.1",
    },
    newDependencies: { "@ns/app": ["@ns/dep"] },
    missing: ["@ns/app", "@ns/dep", "@ns/other"],
  });

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), f.deps, {
      extensionName: "@ns/app",
      checkOnly: false,
    }),
  );

  assertEquals(f.installed, ["@ns/app@2026.02.01.1", "@ns/dep@2026.02.01.1"]);
  assertEquals(events.find((e) => e.kind === "pins_unknown"), {
    kind: "pins_unknown",
    names: ["@ns/other"],
  });
});

Deno.test("extensionUpdate: an extension whose pins are unread is not reported for its own move", async () => {
  await using f = await closureFixture({
    installed: { "@ns/legacy": "2026.01.01.1", "@ns/a": "2026.02.01.1" },
    latest: { "@ns/legacy": "2026.02.01.1", "@ns/a": "2026.02.01.1" },
    missing: ["@ns/legacy"],
  });

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), f.deps, { checkOnly: false }),
  );

  assertEquals(f.installed, ["@ns/legacy@2026.02.01.1"]);
  assertEquals(events.some((e) => e.kind === "pins_unknown"), false);
});

Deno.test("extensionUpdate: unread pins are not reported when only the named extension moved", async () => {
  await using f = await closureFixture({
    installed: { "@ns/app": "2026.01.01.1", "@ns/legacy": "2026.01.01.1" },
    latest: { "@ns/app": "2026.02.01.1", "@ns/legacy": "2026.01.01.1" },
    missing: ["@ns/legacy"],
  });

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), f.deps, {
      extensionName: "@ns/app",
      checkOnly: false,
    }),
  );

  assertEquals(f.installed, ["@ns/app@2026.02.01.1"]);
  assertEquals(events.some((e) => e.kind === "pins_unknown"), false);
});

Deno.test("extensionUpdate: the pins of a dependency an upgrade installs alongside hold for the rest of the walk", async () => {
  await using f = await closureFixture({
    installed: {
      "@ns/top": "2026.02.01.1",
      "@ns/b": "2026.01.01.1",
      "@ns/leaf": "2026.01.01.1",
    },
    latest: {
      "@ns/top": "2026.02.01.1",
      "@ns/b": "2026.02.01.1",
      "@ns/n": "2026.02.01.1",
      "@ns/leaf": "2026.03.01.1",
    },
    dependencies: {
      "@ns/top": ["@ns/b"],
      "@ns/n": ["@ns/leaf@2026.01.01.1"],
    },
    newDependencies: {
      "@ns/b": ["@ns/n"],
      "@ns/n": ["@ns/leaf@2026.01.01.1"],
    },
    installsAlongside: { "@ns/b": ["@ns/n"] },
  });

  const data = await completedData(f.deps, {
    extensionName: "@ns/top",
    checkOnly: false,
  });

  assertEquals(f.installed, ["@ns/b@2026.02.01.1"]);
  assertEquals(
    data.extensions.find((s) => s.name === "@ns/leaf")?.status,
    "held",
  );
});

Deno.test("extensionUpdate: a skill dir conflict fails the named extension but leaves a dependency available", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    latest: { "@ns/a": "2026.02.01.1", "@ns/b": "2026.02.01.1" },
    dependencies: { "@ns/a": ["@ns/b"] },
  });
  const dir = ".claude/skills/myskill";
  f.deps.installExtension = () =>
    Promise.reject(new ConflictError([dir], [dir]));

  const data = await completedData(f.deps, {
    extensionName: "@ns/a",
    checkOnly: false,
  });

  assertEquals(data.extensions.map((s) => [s.name, s.status]), [
    ["@ns/a", "failed"],
    ["@ns/b", "update_available"],
  ]);
  const [a] = data.extensions;
  assertStringIncludes(
    a.status === "failed" ? a.error : "",
    "swamp extension pull @ns/a@2026.02.01.1",
  );
});

Deno.test("extensionUpdate: a pinned extension the registry does not find is reported not found, not held", async () => {
  await using f = await closureFixture({
    installed: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.02.01.1" },
    latest: { "@ns/a": "2026.01.01.1" },
    dependencies: { "@ns/a": ["@ns/b@2026.01.01.1"] },
  });

  const data = await completedData(f.deps, { checkOnly: true });

  assertEquals(statusOf(data.extensions), [
    ["@ns/a", "up_to_date"],
    ["@ns/b", "not_found"],
  ]);
});
