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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { copy, ensureDir, exists, walk } from "@std/fs";
import { dirname, join } from "@std/path";
import "../src/domain/models/models.ts";
import { createTarGz } from "../src/infrastructure/archive/tar_archive.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import {
  managedConfigLockfilePath,
  registerManagedConfig,
  resetManagedConfigRegistry,
  resolvePulledExtensionsRoot,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import {
  clearLockfilePublishPending,
  markLockfilePublishPending,
  readLockfilePublishPending,
} from "../src/infrastructure/persistence/pending_lockfile_publish.ts";
import { readUpstreamExtensions } from "../src/infrastructure/persistence/upstream_extensions.ts";
import { pushNamespaceCounted } from "../src/infrastructure/persistence/push_paths.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  createRepoPendingLockfileStore,
  createRootLockfileSync,
  ManagedLockfileTransaction,
  ManagedLockfileUnpublishedError,
  withManagedLockfileTransaction,
} from "../src/libswamp/extensions/managed_lockfile_transaction.ts";
import {
  type InstallContext,
  installExtension,
} from "../src/libswamp/extensions/pull.ts";
import { clearAfterPull } from "../src/libswamp/extensions/clear_superseded_local_entries.ts";
import { buildLocalInstallContext } from "../src/cli/local_install_context.ts";
import { getLogger } from "@logtape/logtape";
import type { RepoMarkerData } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { RemoveExtensionService } from "../src/libswamp/extensions/remove_extension_service.ts";

// two checkouts share one datastore's config tier; a directory stands in for
// the bucket, copied whole on fetch and publish, last-writer-wins, with a
// FileLock for the global lock

const VERSION = "2026.01.01.1";
const LOCKFILE = "upstream_extensions.json";
const EXTENSION_BACKED_MARKER = {
  datastore: { type: "@acme/s3-datastore", managedConfig: true },
} as unknown as RepoMarkerData;

async function buildArchive(
  name: string,
  dependencies: string[] = [],
): Promise<Uint8Array> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_2838_arc_" });
  try {
    const extDir = join(dir, "extension");
    await ensureDir(join(extDir, "models"));
    await Deno.writeTextFile(
      join(extDir, "manifest.yaml"),
      `manifestVersion: 1\nname: "${name}"\nversion: "${VERSION}"\n` +
        `models:\n  - m.ts\n` +
        (dependencies.length > 0
          ? `dependencies:\n${dependencies.map((d) => `  - "${d}"\n`).join("")}`
          : ""),
    );
    await Deno.writeTextFile(
      join(extDir, "models", "m.ts"),
      `export const model = { type: "${name}/m", version: "${VERSION}", methods: {} };\n`,
    );
    await createTarGz(extDir, join(dir, "a.tar.gz"));
    return await Deno.readFile(join(dir, "a.tar.gz"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

interface Checkout {
  repoDir: string;
  lockfilePath: string;
  failPublish: { value: boolean };
  install(name: string): Promise<void>;
  /** as the auto-resolver records: this checkout's own lockfile, no publish */
  autoInstall(name: string): Promise<void>;
  /** as extension pull does: forced install, published, then the local clear */
  share(name: string): Promise<string[]>;
  /** as doctor --repair does for an auto-resolved extension, inside the team transaction */
  localRepair(name: string): Promise<void>;
  localEntries(): Promise<string[]>;
  remove(name: string): Promise<void>;
  refresh(): Promise<void>;
  entries(): Promise<string[]>;
}

interface World {
  remoteDir: string;
  archives: Map<string, Uint8Array>;
  /** every archive name downloaded, in order */
  downloads: string[];
  checkout(label: string): Promise<Checkout>;
  remoteEntries(): Promise<string[]>;
}

async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp_2838_" });
  const remoteDir = join(root, "bucket");
  await ensureDir(join(remoteDir, "config"));
  const archives = new Map<string, Uint8Array>();
  const downloads: string[] = [];
  const catalogs: ExtensionCatalogStore[] = [];

  const checkout = async (label: string): Promise<Checkout> => {
    const repoDir = join(root, label, "repo");
    const configBase = join(root, label, "cache", "config");
    const lockfilePath = join(configBase, LOCKFILE);
    await ensureDir(swampPath(repoDir));
    await ensureDir(configBase);
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      `swampVersion: test\ninitializedAt: "2026-01-01T00:00:00.000Z"\n` +
        `repoId: test\ndatastore:\n  type: "@acme/s3-datastore"\n` +
        `  managedConfig: true\n`,
    );
    registerManagedConfig(repoDir, true, configBase);
    const failPublish = { value: false };
    const catalog = new ExtensionCatalogStore(
      swampPath(repoDir, "_extension_catalog.db"),
    );
    catalogs.push(catalog);

    const transaction = () =>
      new ManagedLockfileTransaction({
        lockfilePath,
        // The fake sync port publishes without a root unit of work.
        inRoot: (fn) => fn(),
        lock: new FileLock(remoteDir, {
          lockKey: ".datastore.lock",
          maxWaitMs: 10_000,
          retryIntervalMs: 10,
        }),
        sync: {
          hydrate: async () => {
            await copy(join(remoteDir, "config"), configBase, {
              overwrite: true,
            });
          },
          publish: async () => {
            if (failPublish.value) throw new Error("datastore unreachable");
            await Deno.copyFile(
              lockfilePath,
              join(remoteDir, "config", LOCKFILE),
            );
          },
        },
        pending: {
          read: () => readLockfilePublishPending(repoDir),
          write: (delta) => markLockfilePublishPending(repoDir, delta),
          clear: () => clearLockfilePublishPending(repoDir),
        },
      });

    const context = async (): Promise<InstallContext> => ({
      getExtension: (name) =>
        Promise.resolve({ name, description: "", latestVersion: VERSION }),
      downloadArchive: (name) => {
        downloads.push(name);
        return Promise.resolve(archives.get(name)!);
      },
      getChecksum: () => Promise.resolve(null),
      lockfileRepository: await LockfileRepository.create(lockfilePath),
      skillsDirs: [join(repoDir, ".claude", "skills")],
      repoDir,
      force: true,
      installPolicy: null,
      alreadyPulled: new Set(),
      depth: 0,
    });

    return {
      repoDir,
      lockfilePath,
      failPublish,
      install: async (name) => {
        const ctx = await context();
        await withManagedLockfileTransaction(
          transaction(),
          () => installExtension({ name, version: VERSION }, ctx),
        );
      },
      autoInstall: async (name) => {
        const ctx = await context();
        // as the auto-resolver does: dependencies the team records are not reinstalled
        const team = await LockfileRepository.create(lockfilePath);
        await installExtension({ name, version: VERSION }, {
          ...ctx,
          installPolicy: null,
          alreadyPulled: new Set(
            Object.keys(team.getAllEntries()).filter((n) => n !== name),
          ),
          lockfileRepository: await LockfileRepository.create(
            managedConfigLockfilePath(repoDir),
          ),
          skillsDirs: [swampPath(repoDir, "pulled-extensions", "skills")],
        });
      },
      share: async (name) => {
        const ctx = await context();
        const result = await withManagedLockfileTransaction(
          transaction(),
          () => installExtension({ name, version: VERSION }, ctx),
        );
        const cleared = await clearAfterPull({
          repoDir,
          marker: EXTENSION_BACKED_MARKER,
          result,
          lockfileWrite: { lockfilePath, publish: true },
        });
        return cleared.cleared;
      },
      localRepair: async (name) => {
        const base = await context();
        const local = await LockfileRepository.create(
          managedConfigLockfilePath(repoDir),
        );
        const team = await LockfileRepository.create(lockfilePath);
        const { ref, ctx } = buildLocalInstallContext({
          name,
          repoDir,
          pinnedEntry: local.getEntry(name),
          teamInstalled: Object.keys(team.getAllEntries()),
          lockfileRepository: local,
          force: true,
          getExtension: base.getExtension,
          downloadArchive: base.downloadArchive,
          getChecksum: base.getChecksum,
          logger: getLogger(["test"]),
          installPolicy: null,
        });
        await withManagedLockfileTransaction(
          transaction(),
          () => installExtension(ref, ctx),
        );
      },
      localEntries: async () =>
        Object.keys(
          await readUpstreamExtensions(managedConfigLockfilePath(repoDir)),
        ).sort(),
      remove: async (name) => {
        const lockfileRepository = await LockfileRepository.create(
          lockfilePath,
        );
        const repository = new ExtensionRepository({
          catalog,
          lockfileRepository,
          repoRoot: repoDir,
        });
        await withManagedLockfileTransaction(
          transaction(),
          () =>
            new RemoveExtensionService({
              repository,
              lockfileRepository,
              repoDir,
            }).execute(name),
        );
      },
      refresh: () => transaction().refresh(),
      entries: async () =>
        Object.keys(await readUpstreamExtensions(lockfilePath)).sort(),
    };
  };

  try {
    await fn({
      remoteDir,
      archives,
      downloads,
      checkout,
      remoteEntries: async () =>
        Object.keys(
          await readUpstreamExtensions(join(remoteDir, "config", LOCKFILE)),
        ).sort(),
    });
  } finally {
    for (const catalog of catalogs) catalog.close();
    resetManagedConfigRegistry();
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
}

async function lockFilesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of walk(dir, { includeDirs: false })) {
    if (entry.name.endsWith(".lock")) found.push(entry.path);
  }
  return found;
}

Deno.test("managed lockfile: a pull from a stale cache keeps the other checkout's entry", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/x", await buildArchive("@test/x"));
    w.archives.set("@test/y", await buildArchive("@test/y"));
    const a = await w.checkout("a");
    const b = await w.checkout("b");

    await a.install("@test/x");
    assertEquals(await b.entries(), []);
    await b.install("@test/y");

    assertEquals(await w.remoteEntries(), ["@test/x", "@test/y"]);
    assertEquals(await b.entries(), ["@test/x", "@test/y"]);
  });
});

Deno.test("managed lockfile: a removal from a stale cache does not revert the other checkout's addition", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/x", await buildArchive("@test/x"));
    w.archives.set("@test/z", await buildArchive("@test/z"));
    const a = await w.checkout("a");
    const b = await w.checkout("b");

    await a.install("@test/x");
    await b.install("@test/z");
    assertEquals(await a.entries(), ["@test/x"]);
    await a.remove("@test/x");

    assertEquals(await w.remoteEntries(), ["@test/z"]);
  });
});

Deno.test("managed lockfile: a failed publish is replayed after the next fetch without dropping a peer's entry", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/w", await buildArchive("@test/w"));
    w.archives.set("@test/v", await buildArchive("@test/v"));
    const a = await w.checkout("a");
    const b = await w.checkout("b");

    a.failPublish.value = true;
    await assertRejects(
      () => a.install("@test/w"),
      Error,
      "datastore unreachable",
    );
    assertEquals(await w.remoteEntries(), []);
    assertEquals((await readLockfilePublishPending(a.repoDir)).kind, "delta");

    await b.install("@test/v");
    a.failPublish.value = false;
    await a.refresh();

    assertEquals(await w.remoteEntries(), ["@test/v", "@test/w"]);
    assertEquals((await readLockfilePublishPending(a.repoDir)).kind, "none");
  });
});

Deno.test("managed lockfile: a dependency another checkout installed is installed locally, not skipped", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/dep", await buildArchive("@test/dep"));
    w.archives.set("@test/app", await buildArchive("@test/app", ["@test/dep"]));
    const a = await w.checkout("a");
    const b = await w.checkout("b");

    await b.install("@test/dep");
    await a.install("@test/app");

    assertEquals(await w.remoteEntries(), ["@test/app", "@test/dep"]);
    const depEntry =
      (await readUpstreamExtensions(a.lockfilePath))["@test/dep"];
    assert(depEntry?.files && depEntry.files.length > 0);
    for (const file of depEntry.files) {
      assert(await exists(join(a.repoDir, file)), `missing ${file}`);
    }
  });
});

Deno.test("managed lockfile: no lock file is left in the synced config tier or the bucket", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/x", await buildArchive("@test/x"));
    const a = await w.checkout("a");
    await a.install("@test/x");
    await a.remove("@test/x");

    assertEquals(await lockFilesUnder(dirname(a.lockfilePath)), []);
    assertEquals(await lockFilesUnder(join(w.remoteDir, "config")), []);
  });
});

Deno.test("managed lockfile: a dependency whose entry points outside the repo counts as installed, not a path error", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/app", await buildArchive("@test/app", ["@test/old"]));
    // A pre-.swamp entry from SWAMP_MODELS_DIR outside the repo.
    const legacy = {
      "@test/old": {
        version: VERSION,
        pulledAt: "2026-01-01T00:00:00.000Z",
        files: ["../outside/models/old.ts"],
      },
    };
    await Deno.writeTextFile(
      join(w.remoteDir, "config", LOCKFILE),
      JSON.stringify(legacy),
    );
    const a = await w.checkout("a");

    await a.install("@test/app");

    assertEquals(await w.remoteEntries(), ["@test/app", "@test/old"]);
    assertEquals(
      (await readUpstreamExtensions(a.lockfilePath))["@test/old"],
      legacy["@test/old"],
    );
  });
});

/**
 * a sync service that forgets a file whose push failed once an unscoped pull
 * marks the cache clean: marking it dirty again is a no-op, so the next push
 * sends nothing and reports success
 */
function forgetfulSyncService(remoteConfigDir: string, configBase: string) {
  const dirty = new Set<string>();
  const state = { localDirty: false, failPush: false, forgetful: true };
  return {
    state,
    // A MarkDirtyHook: the publish only ever marks the lockfile by path.
    markDirty: (absPath?: string) => {
      if (absPath === undefined) throw new Error("unexpected bulk mark");
      if (state.forgetful && dirty.has(absPath)) return Promise.resolve();
      dirty.add(absPath);
      state.localDirty = true;
      return Promise.resolve();
    },
    pullChanged: async (options?: { subdirs?: string[] }) => {
      await copy(remoteConfigDir, configBase, { overwrite: true });
      // Only an unscoped pull claims the whole cache is in sync.
      if (!options?.subdirs?.length) state.localDirty = false;
      return 1;
    },
    pushChanged: async () => {
      if (state.failPush) throw new Error("datastore unreachable");
      if (!state.localDirty) return 0;
      for (const path of dirty) {
        await Deno.copyFile(path, join(remoteConfigDir, LOCKFILE));
      }
      const pushed = dirty.size;
      dirty.clear();
      state.localDirty = false;
      return pushed;
    },
  };
}

Deno.test("managed lockfile: a change whose push sends nothing after an unscoped pull stays pending until it is published", async () => {
  await withWorld(async (w) => {
    w.archives.set("@test/v", await buildArchive("@test/v"));
    const b = await w.checkout("b");

    const root = dirname(w.remoteDir);
    const repoDir = join(root, "a", "repo");
    const configBase = join(root, "a", "cache", "config");
    const lockfilePath = join(configBase, LOCKFILE);
    await ensureDir(swampPath(repoDir));
    await ensureDir(configBase);
    registerManagedConfig(repoDir, true, configBase);
    const service = forgetfulSyncService(
      join(w.remoteDir, "config"),
      configBase,
    );
    const transaction = () =>
      new ManagedLockfileTransaction({
        lockfilePath,
        // as the CLI wires it: a root over the service's hook, pushing the
        // namespace at its checkpoint
        inRoot: (fn) =>
          runInRootUnitOfWork(
            { markDirty: service.markDirty },
            {
              flush: undefined,
              checkpoint: ({ signal }) =>
                pushNamespaceCounted(service, undefined, signal),
            },
            () => fn(),
          ),
        lock: {
          acquire: () => Promise.resolve(),
          release: () => Promise.resolve(),
        },
        sync: createRootLockfileSync({
          syncService: service,
          namespace: undefined,
          timeoutMs: 10_000,
          lockfilePath,
          markDirty: service.markDirty,
        }),
        pending: createRepoPendingLockfileStore(repoDir),
      });
    const addEntry = (name: string) =>
      transaction().run(async () => {
        await (await LockfileRepository.create(lockfilePath)).writeEntry(
          name,
          VERSION,
          [],
        );
      });

    service.state.failPush = true;
    await assertRejects(() => addEntry("@test/w"), Error, "unreachable");
    await b.install("@test/v");
    await service.pullChanged();
    service.state.failPush = false;

    await assertRejects(
      () => transaction().refresh(),
      ManagedLockfileUnpublishedError,
      "the push uploaded nothing",
    );
    assertEquals(await w.remoteEntries(), ["@test/v"]);
    assertEquals((await readLockfilePublishPending(repoDir)).kind, "delta");

    service.state.forgetful = false;
    await transaction().refresh();
    assertEquals(await w.remoteEntries(), ["@test/v", "@test/w"]);
    assertEquals((await readLockfilePublishPending(repoDir)).kind, "none");
  });
});

Deno.test("managed lockfile: an auto-resolved install stays local until shared, then reaches the other checkout and leaves this checkout's own lockfile", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () =>
      withWorld(async (w) => {
        w.archives.set("@acme/widget", await buildArchive("@acme/widget"));
        const a = await w.checkout("a");
        const b = await w.checkout("b");

        await a.autoInstall("@acme/widget");
        assertEquals(await a.localEntries(), ["@acme/widget"]);
        assertEquals(await w.remoteEntries(), []);

        assertEquals(await a.share("@acme/widget"), ["@acme/widget"]);
        assertEquals(await w.remoteEntries(), ["@acme/widget"]);
        assertEquals(await a.localEntries(), []);

        await b.refresh();
        assertEquals(await b.entries(), ["@acme/widget"]);
      }),
  );
});

Deno.test("managed lockfile: a share whose publish fails keeps this checkout's own record", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () =>
      withWorld(async (w) => {
        w.archives.set("@acme/widget", await buildArchive("@acme/widget"));
        const a = await w.checkout("a");
        await a.autoInstall("@acme/widget");

        a.failPublish.value = true;
        await assertRejects(
          () => a.share("@acme/widget"),
          ManagedLockfileUnpublishedError,
        );
        assertEquals(await a.localEntries(), ["@acme/widget"]);
        assertEquals(await w.remoteEntries(), []);
      }),
  );
});

Deno.test("managed lockfile: a forced team install keeps a nested extension only this checkout's own lockfile records", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () =>
      withWorld(async (w) => {
        w.archives.set("@acme/foo", await buildArchive("@acme/foo"));
        w.archives.set("@acme/foo/bar", await buildArchive("@acme/foo/bar"));
        const a = await w.checkout("a");
        await a.autoInstall("@acme/foo/bar");
        const child = join(
          resolvePulledExtensionsRoot(a.repoDir),
          "@acme/foo/bar",
          "manifest.yaml",
        );
        assert(await exists(child));

        await a.install("@acme/foo");

        assert(await exists(child), "the nested extension's files survive");
        assertEquals(await a.localEntries(), ["@acme/foo/bar"]);
      }),
  );
});

Deno.test("managed lockfile: an install into this checkout's own lockfile keeps a nested extension the team records", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () =>
      withWorld(async (w) => {
        w.archives.set("@acme/foo", await buildArchive("@acme/foo"));
        w.archives.set("@acme/foo/bar", await buildArchive("@acme/foo/bar"));
        const a = await w.checkout("a");
        await a.install("@acme/foo/bar");
        const child = join(
          resolvePulledExtensionsRoot(a.repoDir),
          "@acme/foo/bar",
          "manifest.yaml",
        );

        await a.autoInstall("@acme/foo");

        assert(await exists(child), "the team's nested extension survives");
        assertEquals(await a.entries(), ["@acme/foo/bar"]);
      }),
  );
});

Deno.test("managed lockfile: repairing an auto-resolved extension stays in this checkout and leaves team-pinned dependencies alone", async () => {
  await withMockedEnv(
    { SWAMP_DATASTORE: undefined },
    () =>
      withWorld(async (w) => {
        w.archives.set("@acme/dep", await buildArchive("@acme/dep"));
        w.archives.set(
          "@acme/tool",
          await buildArchive("@acme/tool", ["@acme/dep"]),
        );
        const a = await w.checkout("a");
        await a.install("@acme/dep");
        await a.autoInstall("@acme/tool");
        const remoteBefore = await w.remoteEntries();
        const teamBefore = await Deno.readTextFile(a.lockfilePath);
        w.downloads.length = 0;

        await a.localRepair("@acme/tool");

        assertEquals(w.downloads, ["@acme/tool"]);
        assertEquals(await w.remoteEntries(), remoteBefore);
        assertEquals(await Deno.readTextFile(a.lockfilePath), teamBefore);
        assertEquals(await a.localEntries(), ["@acme/tool"]);
      }),
  );
});
