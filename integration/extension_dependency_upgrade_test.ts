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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import "../src/domain/models/models.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { createTarGz } from "../src/infrastructure/archive/tar_archive.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import {
  extensionInstallRoots,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  type ConflictError,
  createExtensionPullDeps,
  extensionPull,
  type ExtensionPullDeps,
  type ExtensionPullEvent,
} from "../src/libswamp/extensions/pull.ts";
import {
  createDependencyUpgrader,
  createExtensionUpdateDeps,
  extensionUpdate,
  type ExtensionUpdateEvent,
} from "../src/libswamp/extensions/update.ts";
import {
  type ConfirmUpgradeConflict,
  createUpgradeInstaller,
} from "../src/libswamp/extensions/upgrade_extension_service.ts";

// the installer, lockfile and catalog are the real ones; only the registry is a local server

await initializeLogging({});

const testDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

const V1 = "2026.01.01.1";
const V2 = "2026.01.02.1";

function modelSource(type: string, version: string): string {
  return `// deno-lint-ignore no-explicit-any
const { z } = (globalThis as any).__swamp_zod;
export const model = {
  type: "${type}",
  version: "${version}",
  methods: {
    get: { description: "get", arguments: z.object({}), execute: async () => ({}) },
  },
};
`;
}

async function buildArchive(
  name: string,
  version: string,
  type: string,
  dependencies: string[],
  skills: string[] = [],
): Promise<Uint8Array<ArrayBuffer>> {
  const archiveDir = await Deno.makeTempDir({ prefix: "swamp_depup_arc_" });
  try {
    const extDir = join(archiveDir, "extension");
    await ensureDir(join(extDir, "models"));
    await Deno.writeTextFile(
      join(extDir, "manifest.yaml"),
      `manifestVersion: 1\nname: "${name}"\nversion: "${version}"\n` +
        `models:\n  - model.ts\n` +
        (dependencies.length > 0
          ? `dependencies:\n${dependencies.map((d) => `  - "${d}"\n`).join("")}`
          : ""),
    );
    await Deno.writeTextFile(
      join(extDir, "models", "model.ts"),
      modelSource(type, version),
    );
    for (const skill of skills) {
      await ensureDir(join(extDir, "skills", skill));
      await Deno.writeTextFile(
        join(extDir, "skills", skill, "SKILL.md"),
        `# ${skill} from ${name}\n`,
      );
    }
    await createTarGz(extDir, join(archiveDir, "a.tar.gz"));
    return await Deno.readFile(join(archiveDir, "a.tar.gz"));
  } finally {
    await Deno.remove(archiveDir, { recursive: true }).catch(() => {});
  }
}

function serveRegistry(
  archives: Record<string, Uint8Array<ArrayBuffer>>,
  latest: Record<string, string>,
) {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      const prefix = "/api/v1/extensions/";
      if (path.startsWith("/archive/")) {
        const archive = archives[path.slice("/archive/".length)];
        return archive
          ? new Response(archive)
          : new Response(null, { status: 404 });
      }
      if (!path.startsWith(prefix)) return new Response(null, { status: 404 });
      const rest = path.slice(prefix.length);
      if (rest.endsWith("/download")) {
        const key = rest.slice(0, -"/download".length);
        return archives[key]
          ? new Response(null, {
            status: 302,
            headers: { location: `${url.origin}/archive/${key}` },
          })
          : new Response(null, { status: 404 });
      }
      if (rest.endsWith("/checksum")) {
        return new Response(null, { status: 404 });
      }
      const latestVersion = latest[rest];
      return latestVersion
        ? Response.json({ name: rest, description: "", latestVersion })
        : new Response(null, { status: 404 });
    },
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    async [Symbol.asyncDispose]() {
      await server.shutdown();
    },
  };
}

interface DependencyInstallOptions {
  /** the pull's --force or --yes */
  force?: boolean;
  confirmConflict?: ConfirmUpgradeConflict;
}

interface Fixture {
  repoDir: string;
  parent: string;
  dependency: string;
  /** the extension the dependency's newer version adds, with dependencyAddsAtV2 */
  added: string;
  dependencyType: string;
  /** names whose replacement the upgrade installer reported */
  replacements: string[];
  lockedVersion(name: string): Promise<string | undefined>;
  liveCatalogVersions(type: string): string[];
  pull(
    ref: { name: string; version: string | null },
    options: { upgradeDependencies: boolean } & DependencyInstallOptions,
  ): Promise<ExtensionPullEvent[]>;
  /** name undefined updates everything */
  updateByName(
    name: string | undefined,
    options?: Pick<DependencyInstallOptions, "confirmConflict"> & {
      /** as serve sets it for a caller who may update but not install */
      refuseUnlockedInstalls?: boolean;
    },
  ): Promise<ExtensionUpdateEvent[]>;
}

async function withFixture(
  fn: (f: Fixture) => Promise<void>,
  options: {
    pinDependencyAt?: string;
    /** skills the dependency's newer version ships */
    dependencySkillsAtV2?: string[];
    /** the dependency's newer version depends on a new extension, `added` */
    dependencyAddsAtV2?: boolean;
  } = {},
): Promise<void> {
  const id = crypto.randomUUID().slice(0, 8);
  const parent = `@test/parent-${id}`;
  const dependency = `@test/dep-${id}`;
  const parentType = `@test/parent-type-${id}`;
  const dependencyType = `@test/dep-type-${id}`;
  const added = `@test/added-${id}`;
  const archives: Record<string, Uint8Array<ArrayBuffer>> = {
    [`${added}@${V1}`]: await buildArchive(
      added,
      V1,
      `@test/added-type-${id}`,
      [],
    ),
  };
  for (const version of [V1, V2]) {
    archives[`${parent}@${version}`] = await buildArchive(
      parent,
      version,
      parentType,
      [
        options.pinDependencyAt
          ? `${dependency}@${options.pinDependencyAt}`
          : dependency,
      ],
    );
    archives[`${dependency}@${version}`] = await buildArchive(
      dependency,
      version,
      dependencyType,
      version === V2 && options.dependencyAddsAtV2 ? [added] : [],
      version === V2 ? options.dependencySkillsAtV2 : [],
    );
  }
  await using registry = serveRegistry(archives, {
    [parent]: V2,
    [dependency]: V2,
    [added]: V1,
  });

  const repoDir = await Deno.makeTempDir({ prefix: "swamp_depup_int_" });
  const lockfilePath = join(
    repoDir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  await ensureDir(dirname(lockfilePath));
  await ensureDir(swampPath(repoDir));
  const skillsDirs = [join(repoDir, ".claude", "skills")];
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  const ctx = createLibSwampContext();
  const replacements: string[] = [];
  const installerArgs = {
    serverUrl: registry.url,
    lockfilePath,
    skillsDirs,
    repoDir,
    catalog,
    mountedSourceDirs: [],
    denoRuntime: testDenoRuntime,
    onReplacing: (r: { name: string }) => replacements.push(r.name),
  };
  const updateDeps = (install: DependencyInstallOptions = {}) =>
    createExtensionUpdateDeps({
      lockfilePath,
      repoDir,
      serverUrl: registry.url,
      installExtension: createUpgradeInstaller({
        ...installerArgs,
        ...install,
        overwriteSkillDirs: install.force,
      }),
    });

  try {
    await fn({
      repoDir,
      parent,
      dependency,
      added,
      dependencyType,
      replacements,
      lockedVersion: async (name) =>
        (await LockfileRepository.create(lockfilePath)).getEntry(name)
          ?.version,
      liveCatalogVersions: (type) =>
        catalog.findAll()
          .filter((r) =>
            r.type_normalized === type.toLowerCase() &&
            r.state !== "Tombstoned"
          )
          .map((r) => r.version),
      pull: async (ref, options) => {
        const pullDeps: ExtensionPullDeps = await createExtensionPullDeps(
          registry.url,
          lockfilePath,
          skillsDirs,
          repoDir,
        );
        pullDeps.denoRuntime = testDenoRuntime;
        pullDeps.repository = new ExtensionRepository({
          catalog,
          lockfileRepository: pullDeps.lockfileRepository,
          repoRoot: repoDir,
        });
        if (options.upgradeDependencies) {
          pullDeps.upgradeDependencies = createDependencyUpgrader(
            ctx,
            await updateDeps({
              force: options.force ?? false,
              confirmConflict: options.confirmConflict,
            }),
          );
        }
        const events: ExtensionPullEvent[] = [];
        for await (
          const event of extensionPull(ctx, pullDeps, { ref, force: true })
        ) {
          events.push(event);
        }
        return events;
      },
      updateByName: async (name, options = {}) => {
        const events: ExtensionUpdateEvent[] = [];
        // as the CLI wires it: the named extension replaced in place, its
        // dependencies asked about
        const deps = await createExtensionUpdateDeps({
          lockfilePath,
          repoDir,
          serverUrl: registry.url,
          installExtension: createUpgradeInstaller({
            ...installerArgs,
            refuseUnlockedInstalls: options.refuseUnlockedInstalls,
          }),
          installDependency: createUpgradeInstaller({
            ...installerArgs,
            refuseUnlockedInstalls: options.refuseUnlockedInstalls,
            force: false,
            confirmConflict: options.confirmConflict,
          }),
        });
        for await (
          const event of extensionUpdate(ctx, deps, {
            extensionName: name,
            checkOnly: false,
          })
        ) {
          events.push(event);
        }
        return events;
      },
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

async function installBothAtV1(f: Fixture): Promise<void> {
  await f.pull({ name: f.dependency, version: V1 }, {
    upgradeDependencies: false,
  });
  await f.pull({ name: f.parent, version: V1 }, {
    upgradeDependencies: false,
  });
  assertEquals(await f.lockedVersion(f.parent), V1);
  assertEquals(await f.lockedVersion(f.dependency), V1);
}

Deno.test("extensionUpdate: updating by name with no one to ask upgrades a dependency whose files are unmodified", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    const events = await f.updateByName(f.parent);

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.map((s) => [s.name, s.status]),
      [[f.parent, "updated"], [f.dependency, "updated"]],
    );
    assertEquals(await f.lockedVersion(f.parent), V2);
    assertEquals(await f.lockedVersion(f.dependency), V2);
    assertEquals(f.liveCatalogVersions(f.dependencyType), [V2]);
  });
});

Deno.test("extensionUpdate: updating by name with no one to ask keeps a dependency and its local edits", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await Deno.writeTextFile(dependencyModelPath(f), "// edited locally\n");

    const events = await f.updateByName(f.parent);

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.map((s) => [s.name, s.status]),
      [[f.parent, "updated"], [f.dependency, "update_available"]],
    );
    assertEquals(await f.lockedVersion(f.dependency), V1);
    assertEquals(
      await Deno.readTextFile(dependencyModelPath(f)),
      "// edited locally\n",
    );
  });
});

Deno.test("extensionPull: pulling the latest parent upgrades its unmodified installed dependency without asking and reports it", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    const asked: ConflictError[] = [];
    const events = await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
      confirmConflict: (conflict) => {
        asked.push(conflict);
        return Promise.resolve(true);
      },
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(completed.data.version, V2);
    assertEquals(asked, []);
    assertEquals(
      completed.data.dependencyUpdates?.map((s) => [s.name, s.status]),
      [[f.dependency, "updated"]],
    );
    assertEquals(
      completed.data.dependencyUpgrades?.map((r) => [r.name, r.version]),
      [[f.dependency, V2]],
    );
    assertEquals(f.replacements, [f.dependency]);
    assertEquals(await f.lockedVersion(f.dependency), V2);
    assertEquals(f.liveCatalogVersions(f.dependencyType), [V2]);
  });
});

Deno.test("extensionPull: a first pull keeps a dependency the manifest pins to an exact version", async () => {
  await withFixture(async (f) => {
    const events = await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.dependencyUpdates?.map((s) => [s.name, s.status]),
      [[f.dependency, "held"]],
    );
    assertEquals(await f.lockedVersion(f.dependency), V1);
    assertEquals(f.liveCatalogVersions(f.dependencyType), [V1]);
  }, { pinDependencyAt: V1 });
});

Deno.test("extensionPull: pulling an explicit parent version leaves its installed dependency", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    await f.pull({ name: f.parent, version: V2 }, {
      upgradeDependencies: true,
    });

    assertEquals(await f.lockedVersion(f.parent), V2);
    assertEquals(await f.lockedVersion(f.dependency), V1);
  });
});

function dependencyModelPath(f: Fixture): string {
  return join(
    f.repoDir,
    ".swamp",
    "pulled-extensions",
    f.dependency,
    "models",
    "model.ts",
  );
}

Deno.test("extensionPull: a declined dependency upgrade keeps the dependency and its local edits", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await Deno.writeTextFile(dependencyModelPath(f), "// edited locally\n");

    const events = await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
      confirmConflict: () => Promise.resolve(false),
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(completed.data.version, V2);
    assertEquals(
      completed.data.dependencyUpdates?.map((s) => [s.name, s.status]),
      [[f.dependency, "update_available"]],
    );
    assertEquals(f.replacements, []);
    assertEquals(await f.lockedVersion(f.dependency), V1);
    assertEquals(
      await Deno.readTextFile(dependencyModelPath(f)),
      "// edited locally\n",
    );
  });
});

Deno.test("extensionPull: with --force a dependency upgrade replaces its files without asking", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await Deno.writeTextFile(dependencyModelPath(f), "// edited locally\n");

    await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
      force: true,
      confirmConflict: () => {
        throw new Error("--force does not ask");
      },
    });

    assertEquals(await f.lockedVersion(f.dependency), V2);
    assertEquals(
      await Deno.readTextFile(dependencyModelPath(f)),
      modelSource(f.dependencyType, V2),
    );
  });
});

Deno.test("extensionPull: a dependency upgrade does not write into a skill directory it does not own unless allowed", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    const ownedElsewhere = join(f.repoDir, ".claude", "skills", "myskill");
    await ensureDir(ownedElsewhere);
    await Deno.writeTextFile(
      join(ownedElsewhere, "SKILL.md"),
      "# another extension's skill\n",
    );

    const asked: ConflictError[] = [];
    await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
      confirmConflict: (conflict) => {
        asked.push(conflict);
        return Promise.resolve(false);
      },
    });

    assertEquals(asked.map((c) => c.skillDirs), [[".claude/skills/myskill"]]);
    assertEquals(await f.lockedVersion(f.dependency), V1);
    assertEquals(
      await Deno.readTextFile(join(ownedElsewhere, "SKILL.md")),
      "# another extension's skill\n",
    );
  }, { dependencySkillsAtV2: ["myskill"] });
});

Deno.test("extensionPull: a dependency upgrade writes into a skill directory it does not own once the prompt or --force allows it", async () => {
  for (const force of [false, true]) {
    await withFixture(async (f) => {
      await installBothAtV1(f);
      const ownedElsewhere = join(f.repoDir, ".claude", "skills", "myskill");
      await ensureDir(ownedElsewhere);
      const skill = join(ownedElsewhere, "SKILL.md");
      await Deno.writeTextFile(skill, "# another extension's skill\n");

      const asked: ConflictError[] = [];
      const events = await f.pull({ name: f.parent, version: null }, {
        upgradeDependencies: true,
        force,
        confirmConflict: (conflict) => {
          asked.push(conflict);
          return Promise.resolve(true);
        },
      });

      const completed = events.at(-1);
      assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
      assertEquals(
        completed.data.dependencyUpdates?.map((s) => [s.name, s.status]),
        [[f.dependency, "updated"]],
      );
      assertEquals(asked.length, force ? 0 : 1);
      assertEquals(await f.lockedVersion(f.dependency), V2);
      assertEquals(
        (await Deno.readTextFile(skill)).includes("another extension's"),
        false,
      );
    }, { dependencySkillsAtV2: ["myskill"] });
  }
});

Deno.test("extensionUpdate: a caller who may not install keeps a dependency whose new version adds an extension", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    const events = await f.updateByName(f.parent, {
      refuseUnlockedInstalls: true,
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.map((s) => [s.name, s.status]),
      [[f.parent, "updated"], [f.dependency, "failed"]],
    );
    assertEquals(await f.lockedVersion(f.dependency), V1);
    assertEquals(await f.lockedVersion(f.added), undefined);
  }, { dependencyAddsAtV2: true });
});

Deno.test("extensionPull: a locked dependency with no files in the checkout is upgraded, not left missing", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await Deno.remove(
      extensionInstallRoots(f.repoDir, f.dependency).extensionRoot,
      { recursive: true },
    );

    await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
    });

    assertEquals(await f.lockedVersion(f.dependency), V2);
    await Deno.stat(dependencyModelPath(f));
  });
});

Deno.test("extensionUpdate: a pin recorded in the lockfile holds after the pinning extension's files are gone from the checkout", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    assertEquals(
      (await LockfileRepository.create(
        join(f.repoDir, "extensions", "models", "upstream_extensions.json"),
      )).getEntry(f.parent)?.dependencies,
      [`${f.dependency}@${V1}`],
    );
    await Deno.remove(
      join(f.repoDir, ".swamp", "pulled-extensions", f.parent),
      { recursive: true },
    );

    const events = await f.updateByName(undefined);

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.find((s) => s.name === f.dependency)?.status,
      "held",
    );
    assertEquals(await f.lockedVersion(f.dependency), V1);
  }, { pinDependencyAt: V1 });
});

Deno.test("extensionPull: a dependency pinned above its installed version moves to the pin through the real installer", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    const events = await f.pull({ name: f.parent, version: null }, {
      upgradeDependencies: true,
      confirmConflict: () => Promise.resolve(true),
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.dependencyUpdates?.map((s) => [s.name, s.status]),
      [[f.dependency, "updated"]],
    );
    assertEquals(await f.lockedVersion(f.dependency), V2);
  }, { pinDependencyAt: V2 });
});

async function stripRecordedDependencies(f: Fixture): Promise<void> {
  const path = join(
    f.repoDir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  const map = JSON.parse(await Deno.readTextFile(path));
  for (const entry of Object.values(map)) {
    delete (entry as { dependencies?: string[] }).dependencies;
  }
  await Deno.writeTextFile(path, JSON.stringify(map, null, 2) + "\n");
}

Deno.test("extensionUpdate: a fresh clone of a lockfile without recorded dependencies updates everything and warns that pins were not read", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await stripRecordedDependencies(f);
    // .swamp is not committed, so a clone has the lockfile and no files
    await Deno.remove(join(f.repoDir, ".swamp", "pulled-extensions"), {
      recursive: true,
    });

    const events = await f.updateByName(undefined);

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.map((s) => [s.name, s.status]).sort(),
      [[f.dependency, "updated"], [f.parent, "updated"]].sort(),
    );
    const warning = events.find((e) => e.kind === "pins_unknown");
    assert(warning?.kind === "pins_unknown", "no pins_unknown event");
    assertEquals(warning.names, [f.dependency, f.parent].sort());
  }, { pinDependencyAt: V1 });
});

Deno.test("extensionPull: restoring the recorded version leaves a lockfile entry without recorded dependencies as it was", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    await stripRecordedDependencies(f);
    await Deno.remove(
      join(f.repoDir, ".swamp", "pulled-extensions", f.parent),
      { recursive: true },
    );

    await f.pull({ name: f.parent, version: V1 }, {
      upgradeDependencies: false,
    });

    const entry = (await LockfileRepository.create(
      join(f.repoDir, "extensions", "models", "upstream_extensions.json"),
    )).getEntry(f.parent);
    assertEquals(entry?.version, V1);
    assertEquals(entry?.dependencies, undefined);
  });
});

Deno.test("extensionUpdate: an unmodified dependency's upgrade still asks before overwriting files of an extension its new version adds, and a decline is reported failed", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);
    // files a removed extension left behind, with no lockfile entry
    const stray = join(
      f.repoDir,
      ".swamp",
      "pulled-extensions",
      f.added,
      "models",
      "model.ts",
    );
    await ensureDir(dirname(stray));
    await Deno.writeTextFile(stray, "// left behind\n");

    const asked: ConflictError[] = [];
    const landed: unknown[] = [];
    const events = await f.updateByName(f.parent, {
      confirmConflict: (conflict, upgraded) => {
        asked.push(conflict);
        landed.push(upgraded);
        return Promise.resolve(false);
      },
    });

    const completed = events.at(-1);
    assert(completed?.kind === "completed", `last event: ${completed?.kind}`);
    assertEquals(
      completed.data.extensions.map((s) => [s.name, s.status]),
      [[f.parent, "updated"], [f.dependency, "failed"]],
    );
    const failed = completed.data.extensions[1];
    assertStringIncludes(
      failed.status === "failed" ? failed.error : "",
      `${f.dependency} was upgraded to ${V2}, but files are in the way`,
    );
    assertEquals(asked.length, 1);
    assertEquals(landed, [{ name: f.dependency, version: V2 }]);
    assert(
      asked[0].conflicts.some((c) => c.includes(f.added)),
      `conflicts: ${asked[0].conflicts}`,
    );
    // its entry landed before the added extension conflicted, so the dependency stays upgraded
    assertEquals(await f.lockedVersion(f.dependency), V2);
    assertEquals(await f.lockedVersion(f.added), undefined);
    assertEquals(await Deno.readTextFile(stray), "// left behind\n");
  }, { dependencyAddsAtV2: true });
});

Deno.test("extensionUpdate: an unmodified dependency's upgrade installs the extension its new version adds when nothing is in the way", async () => {
  await withFixture(async (f) => {
    await installBothAtV1(f);

    await f.updateByName(f.parent);

    assertEquals(await f.lockedVersion(f.dependency), V2);
    assertEquals(await f.lockedVersion(f.added), V1);
  }, { dependencyAddsAtV2: true });
});
