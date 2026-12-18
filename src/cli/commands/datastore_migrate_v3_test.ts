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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { runDirOf } from "../../infrastructure/datastore_v3/migration/migration_runner.ts";
import { Command } from "@cliffy/command";
import { exists, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../../../packages/testing/in_memory_remote.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { FileLock } from "../../infrastructure/persistence/file_lock.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { v2StoreFixture } from "../../infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import {
  createDatastoreMigrateV3Command,
  grantWarningsBeforeCutover,
} from "./datastore_migrate_v3.ts";
import { SERVED_DATASTORE_MOVE_CODE } from "../../domain/datastore/served_datastore_move.ts";
import { UserError } from "../../domain/errors.ts";
import {
  resetMarkerServerAddress,
  setMarkerServerAddress,
} from "../remote_run.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { migrationProcessScope } from "../migrate_v3_process_scope.ts";
import { processesInScope } from "../../infrastructure/datastore_v3/migration/v2_freeze.ts";

await initializeLogging({});

let scans = 0;
const noOtherSwamp = () => {
  scans++;
  return Promise.resolve([]);
};

async function migrateV3(args: string[]): Promise<void> {
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command(
      "migrate-v3",
      createDatastoreMigrateV3Command({
        scan: noOtherSwamp,
        filesystemTypeOf: () => Promise.resolve("apfs"),
      }),
    );
  const originalLog = console.log;
  console.log = () => {};
  try {
    await root.parse(["migrate-v3", ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
}

async function datastoreFormat(repoDir: string): Promise<number | undefined> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore?.format;
}

// on Windows a handle the command path left open under .swamp/data would stop
// the cut-over's rename with os error 5
Deno.test("datastore migrate-v3: rehearse, cutover and revert run through the command, and revert restores v2 (swamp-club#5459)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
    { kind: "save", model: 0, name: 0, bytes: 200, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir];

  await migrateV3(["rehearse", "--target", target, ...common]);
  scans = 0;
  await migrateV3(["cutover", "--target", target, ...common]);
  // the cut-over scans before the freeze and again in its guard
  assertEquals(scans, 2);
  assertEquals(await datastoreFormat(store.repoDir), 3);
  assertEquals(await exists(join(store.datastoreRoot, "data")), false);

  scans = 0;
  await migrateV3(["revert", ...common]);
  assertEquals(scans, 1);
  assertEquals(await datastoreFormat(store.repoDir), undefined);
  assertEquals(await exists(join(store.datastoreRoot, "data")), true);
});

/**
 * a bucket datastore type over the in-memory reference, registered under a
 * per-run name; its bucket holds a real v2 store's data
 */
async function withBucketRepo(
  fn: (repoDir: string, remote: InMemoryRemote) => Promise<void>,
  provider: {
    namespaces?: string[];
    dropRead?: boolean;
    namespace?: string;
    rootData?: boolean;
    noBucket?: boolean;
    /** names its place itself, as an extension with no bucket does */
    place?: boolean;
  } = {},
): Promise<void> {
  const typeName = `test-bucket-${crypto.randomUUID()}`;
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  const remote = createInMemoryRemote({ controlPlane: true });
  const writerCache = await Deno.makeTempDir({ prefix: "swamp-mv3-writer-" });
  const lockRoot = await Deno.makeTempDir({ prefix: "swamp-mv3-locks-" });
  const ns = provider.namespace;
  const nsOptions = ns === undefined ? undefined : { namespace: ns };
  try {
    const nsDir = ns === undefined ? writerCache : join(writerCache, ns);
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(nsDir, rel)), { recursive: true });
      await Deno.copyFile(entry.path, join(nsDir, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty(nsOptions);
    await writer.pushChanged(nsOptions);
    if (provider.rootData) {
      const rootCache = join(lockRoot, "root-writer");
      const rel = join("data", "root-model", "root-data", "1", "raw");
      await Deno.mkdir(dirname(join(rootCache, rel)), { recursive: true });
      await Deno.writeTextFile(join(rootCache, rel), "the root's own");
      const rootWriter = remote.connect(rootCache);
      await rootWriter.markDirty();
      await rootWriter.pushChanged();
    }
    datastoreTypeRegistry.register({
      type: typeName,
      name: "Test bucket",
      description: "An in-memory bucket for migrate-v3",
      isBuiltIn: false,
      createProvider: () =>
        ({
          createLock: (_path: string, options?: Record<string, unknown>) =>
            new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
          createVerifier: () => ({
            verify: () =>
              Promise.resolve({
                healthy: true,
                message: "ok",
                latencyMs: 1,
                datastoreType: typeName,
              }),
          }),
          resolveDatastorePath: () => lockRoot,
          // as the pull below spells it: Windows expands an 8.3 temp path
          resolveCachePath: (repoDir: string) =>
            join(Deno.realPathSync(repoDir), ".bucket-cache"),
          createSyncService: (_repoDir: string, cachePath: string) => {
            const service = remote.connect(cachePath);
            return provider.dropRead
              ? { ...service, readRemoteIndex: undefined }
              : service;
          },
          datastoreControlPlaneStore: () =>
            remote.datastoreControlPlaneStore!(),
          listNamespaces: () => Promise.resolve(provider.namespaces ?? []),
          ...(provider.place
            ? {
              migrationLocator: () => ({
                id: "test:host/db/t/a",
                display: "test://host/db/t/a",
              }),
            }
            : {}),
        }) as never,
    });
    const markerPath = join(store.repoDir, ".swamp.yaml");
    await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
    });
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).trimEnd() + "\n" + [
        "datastore:",
        `  type: '${typeName}'`,
        ...(ns === undefined ? [] : [`  namespace: ${ns}`]),
        "  config:",
        provider.noBucket ? "    region: eu-west-1" : "    bucket: test-bucket",
      ].join("\n") + "\n",
    );
    // pulled through the path the command resolves, so its sync state is found
    const cacheDir = join(await Deno.realPath(store.repoDir), ".bucket-cache");
    await Deno.mkdir(cacheDir, { recursive: true });
    await remote.connect(cacheDir).pullChanged(nsOptions);
    await fn(store.repoDir, remote);
  } finally {
    datastoreTypeRegistry.invalidateType(typeName);
    await Deno.remove(writerCache, { recursive: true }).catch(() => {});
    await Deno.remove(lockRoot, { recursive: true }).catch(() => {});
  }
}

Deno.test("datastore migrate-v3: rehearse reads a bucket datastore through its provider, and cutover refuses it without --to-prefix", async () => {
  await withBucketRepo(async (repoDir) => {
    const common = ["--repo-dir", repoDir, "--run", "bucket-run"];
    await migrateV3(["rehearse", "--target", join(repoDir, "v3"), ...common]);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(repoDir, ".swamp", "migrate-v3", "bucket-run", "run.json"),
      ),
    );
    assertEquals(run.source.kind, "bucket");
    assertEquals(run.state, "rehearsed");
    await assertRejects(
      () => migrateV3(["cutover", "--target", join(repoDir, "v3"), ...common]),
      Error,
      "needs --to",
    );
  });
});

Deno.test("datastore migrate-v3: a bucket that holds another namespace refuses", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "also holds other-team",
    );
  }, { namespaces: ["other-team"] });
});

Deno.test("datastore migrate-v3: a bucket provider without the migration read members refuses, naming them", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "readRemoteIndex",
    );
  }, { dropRead: true });
});

/** a run left frozen and built, as a killed cut-over leaves one */
async function leaveFrozen(repoDir: string, remote: InMemoryRemote) {
  const runFile = join(
    repoDir,
    ".swamp",
    "migrate-v3",
    "bucket-run",
    "run.json",
  );
  const run = JSON.parse(await Deno.readTextFile(runFile));
  run.state = "built";
  run.bucket = {
    nonce: "frozen-nonce",
    priorMarkerBase64: null,
    freezePointFile: "freeze-point.json",
  };
  await Deno.writeTextFile(runFile, JSON.stringify(run));
  remote.seedControlPlane(
    "datastore-format",
    new TextEncoder().encode(JSON.stringify({
      format: 2,
      minReaderFormat: 1000,
      migrating: { nonce: "frozen-nonce", startedAt: "", host: "" },
    })),
  );
}

async function pointAt(repoDir: string, bucket: string) {
  const markerPath = join(repoDir, ".swamp.yaml");
  const text = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    text.replace(/bucket: [\w-]+/, `bucket: ${bucket}`),
  );
}

Deno.test("datastore migrate-v3: revert of a frozen bucket run refuses once the config names another bucket, and reverts on the one it froze", async () => {
  await withBucketRepo(async (repoDir, remote) => {
    const common = ["--repo-dir", repoDir, "--run", "bucket-run"];
    await migrateV3(["rehearse", "--target", join(repoDir, "v3"), ...common]);
    await leaveFrozen(repoDir, remote);
    await pointAt(repoDir, "another-bucket");
    await assertRejects(
      () => migrateV3(["revert", ...common]),
      Error,
      "point it back at the frozen datastore",
    );
    assertEquals(
      remote.controlPlaneRecords().has("_control/datastore-format"),
      true,
    );
    await pointAt(repoDir, "test-bucket");
    await migrateV3(["revert", ...common]);
    assertEquals(
      remote.controlPlaneRecords().has("_control/datastore-format"),
      false,
    );
  });
});

Deno.test("datastore migrate-v3: a bucket config that names no bucket refuses", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "declares no migrationLocator()",
    );
  }, { noBucket: true });
});

Deno.test("datastore migrate-v3: an extension that names its own place rehearses with no bucket, and the run records that place", async () => {
  await withBucketRepo(async (repoDir) => {
    const common = ["--repo-dir", repoDir, "--run", "place-run"];
    await migrateV3(["rehearse", "--target", join(repoDir, "v3"), ...common]);
    const run = JSON.parse(
      await Deno.readTextFile(
        join(repoDir, ".swamp", "migrate-v3", "place-run", "run.json"),
      ),
    );
    assertEquals(run.source.identity.place, {
      id: "test:host/db/t/a",
      display: "test://host/db/t/a",
    });
    assertEquals(run.source.identity.locator, undefined);
  }, { noBucket: true, place: true });
});

Deno.test("datastore migrate-v3: a namespace's migration refuses while the bucket root holds v2 data of its own", async () => {
  await withBucketRepo(async (repoDir) => {
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "root also holds 1 v2 objects",
    );
  }, { namespace: "team", namespaces: ["team"], rootData: true });
});

Deno.test("datastore migrate-v3: a namespace alone in its bucket rehearses", async () => {
  await withBucketRepo(async (repoDir) => {
    await migrateV3([
      "rehearse",
      "--target",
      join(repoDir, "v3"),
      "--repo-dir",
      repoDir,
    ]);
  }, { namespace: "team", namespaces: ["team"] });
});

Deno.test("datastore migrate-v3: a bucket config already at format 3 refuses before reading the bucket", async () => {
  await withBucketRepo(async (repoDir) => {
    const markerPath = join(repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).replace(
        "  config:",
        "  format: 3\n  config:",
      ),
    );
    await assertRejects(
      () =>
        migrateV3([
          "rehearse",
          "--target",
          join(repoDir, "v3"),
          "--repo-dir",
          repoDir,
        ]),
      Error,
      "already v3",
    );
  });
});

Deno.test("datastore migrate-v3: --full-read on a filesystem datastore refuses", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  await assertRejects(
    () =>
      migrateV3([
        "rehearse",
        "--target",
        join(store.repoDir, "v3"),
        "--full-read",
        "--repo-dir",
        store.repoDir,
      ]),
    Error,
    "--full-read reads a bucket datastore",
  );
});

Deno.test("datastore migrate-v3: finish refuses a run that switched no bucket datastore, and --to-prefix refuses a filesystem one (swamp-club#5512)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date().toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir, "--run", "r1"];
  await assertRejects(
    () => migrateV3(["finish", ...common]),
    Error,
    "nothing to finish",
  );
  await migrateV3(["rehearse", "--target", target, ...common]);
  await assertRejects(
    () =>
      migrateV3([
        "cutover",
        "--target",
        target,
        "--to-prefix",
        "v3",
        ...common,
      ]),
    Error,
    "for an extension datastore",
  );
  await assertRejects(
    () =>
      migrateV3([
        "cutover",
        "--target",
        target,
        "--timeout",
        "900",
        ...common,
      ]),
    Error,
    "--timeout is for a bucket or extension datastore",
  );
});

Deno.test("datastore migrate-v3: a filesystem datastore whose directories list is a default setup wrote rehearses, and a custom list still refuses", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  const shipped = [
    "definitions-evaluated",
    "workflows-evaluated",
    "data",
    "outputs",
    "workflow-runs",
    "secrets",
    "bundles",
    "vault-bundles",
    "audit",
    "telemetry",
    "logs",
    "files",
  ];
  const write = (directories: string[]) =>
    new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
      datastore: {
        type: "filesystem",
        path: store.datastoreRoot,
        directories,
      },
    } as never);
  const rehearse = (run: string) =>
    migrateV3([
      "rehearse",
      "--target",
      join(store.repoDir, `v3-${run}`),
      "--repo-dir",
      store.repoDir,
      "--run",
      run,
    ]);
  await write([...shipped].reverse());
  await rehearse("first");
  // elsewhere, an older list kept auto-definitions and config in the checkout
  const writeAt = (path: string, directories: string[]) =>
    new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
      datastore: { type: "filesystem", path, directories },
    } as never);
  const elsewhere = join(store.repoDir, "elsewhere");
  await Deno.mkdir(elsewhere);
  await writeAt(elsewhere, shipped);
  const refused = await assertRejects(
    () => rehearse("elsewhere"),
    Error,
    "an older default that keeps auto-definitions",
  );
  assertStringIncludes(refused.message, "config");
  await write([...shipped, "my-own"]);
  await assertRejects(
    () => rehearse("custom"),
    Error,
    "directories or exclude",
  );
});

Deno.test("datastore migrate-v3: after a cutover, the scan ignores this repo's own replication supervisor and still counts a process in the repo (swamp-club#5595)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir, "--run", "scope"];
  await migrateV3(["rehearse", "--target", target, ...common]);
  await migrateV3(["cutover", "--target", target, ...common]);

  const scope = await migrationProcessScope(store.repoDir, "scope");
  assertEquals(scope.ownCommitsDbs.size, 1);
  const [db] = [...scope.ownCommitsDbs];
  const repo = await Deno.realPath(store.repoDir);
  // a repo of its own on a datastore of its own: its process cannot write here
  const unrelated = join(repo, "..", `unrelated-${crypto.randomUUID()}`);
  await Deno.mkdir(unrelated);
  await Deno.writeTextFile(
    join(unrelated, ".swamp.yaml"),
    "swampVersion: test\n",
  );
  try {
    const kept = await processesInScope(
      [
        {
          pid: 900001,
          ppid: 1,
          args: `swamp __swamp_v3_replication_supervisor --db ${db}`,
        },
        { pid: 900002, ppid: 1, args: `swamp data list --repo-dir ${repo}` },
        {
          pid: 900003,
          ppid: 1,
          args: `swamp data list --repo-dir ${await Deno.realPath(unrelated)}`,
        },
      ],
      scope,
      // in-process: no ps; the rows' places come from their arguments alone
      {
        cwdOf: () => Promise.resolve(undefined),
        envOf: () => Promise.resolve({}),
        realPath: (path) => Deno.realPath(path).catch(() => undefined),
        isFile: (path) =>
          Deno.stat(path).then((s) => s.isFile).catch(() => false),
      },
    );
    assertEquals(kept.map((r) => r.pid), [900002]);
  } finally {
    await Deno.remove(unrelated, { recursive: true });
  }
});

Deno.test("datastore migrate-v3: --to takes key=value pairs, refuses one without =, and refuses a key given twice with its alias", async () => {
  await withBucketRepo(async (repoDir) => {
    const common = ["--repo-dir", repoDir, "--run", "to-run"];
    await migrateV3(["rehearse", "--target", join(repoDir, "v3"), ...common]);
    await assertRejects(
      () => migrateV3(["cutover", "--to", "novalue", ...common]),
      Error,
      "--to takes key=value",
    );
    await assertRejects(
      () =>
        migrateV3([
          "cutover",
          "--to",
          "prefix=v3",
          "--to-prefix",
          "v4",
          ...common,
        ]),
      Error,
      "names prefix twice",
    );
  });
});

Deno.test({
  name:
    "datastore migrate-v3: the cut-over names each subject that could run a model on v2 but cannot read its data on v3, with the grant that would keep it, applies nothing, and still succeeds when the list cannot be kept for finish",
  // access grant create, run in this process, keeps the catalog open as a CLI
  // process would until it exits; Windows then refuses the cut-over's rename
  ignore: Deno.build.os === "windows",
  async fn() {
    await using store = await v2StoreFixture([
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
    ]);
    await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
      swampVersion: "test",
      initializedAt: new Date(0).toISOString(),
    });
    const { accessGrantCommand } = await import("./access_grant.ts");
    const grants = new Command()
      .globalOption("--json", "JSON output")
      .command("grant", accessGrantCommand);
    const originalLog = console.log;
    console.log = () => {};
    try {
      await grants.parse([
        "grant",
        "create",
        "--subject",
        "user:alice",
        "--allow",
        "run,read",
        "--on",
        "model:e1",
        "--repo-dir",
        store.repoDir,
        "--json",
      ]);
    } finally {
      console.log = originalLog;
    }
    const target = join(store.repoDir, "v3");
    const common = ["--repo-dir", store.repoDir, "--run", "grants"];
    await migrateV3(["rehearse", "--target", target, ...common]);
    // a list that cannot be kept for finish must not fail a cut-over already made
    await Deno.mkdir(
      join(runDirOf(store.repoDir, "grants"), "grant-warnings.json"),
      { recursive: true },
    );
    const printed: string[] = [];
    const root = new Command()
      .throwErrors()
      .globalOption("--json", "JSON output")
      .command(
        "migrate-v3",
        createDatastoreMigrateV3Command({
          scan: noOtherSwamp,
          filesystemTypeOf: () => Promise.resolve("apfs"),
        }),
      );
    console.log = (line: string) => printed.push(line);
    try {
      await root.parse([
        "migrate-v3",
        "cutover",
        "--target",
        target,
        ...common,
        "--json",
      ]);
    } finally {
      console.log = originalLog;
    }
    const cutover = JSON.parse(printed.join("\n")) as {
      grantWarnings: { subject: string; pattern: string; command: string }[];
    };
    assertEquals(cutover.grantWarnings, [{
      subject: "user:alice",
      pattern: "e1",
      command:
        "swamp access grant create --subject user:alice --allow read --on data:e1",
    }]);
  },
});

Deno.test("datastore migrate-v3: revert of a run only rehearsed, or already reverted, says so as a state, not as a release limit", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir, "--run", "states"];
  await migrateV3(["rehearse", "--target", target, ...common]);
  await assertRejects(
    () => migrateV3(["revert", ...common]),
    Error,
    "was only rehearsed, so there is nothing to revert",
  );
  await migrateV3(["cutover", "--target", target, ...common]);
  await migrateV3(["revert", ...common]);
  await assertRejects(
    () => migrateV3(["revert", ...common]),
    Error,
    "is already reverted",
  );
});

Deno.test("datastore migrate-v3: a --to key named like an Object member is read as a key, never as one already given", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir, "--run", "proto"];
  await migrateV3(["rehearse", "--target", target, ...common]);
  await assertRejects(
    () =>
      migrateV3([
        "cutover",
        "--target",
        target,
        "--to",
        "constructor=x",
        ...common,
      ]),
    Error,
    "are for an extension datastore",
  );
});

Deno.test("datastore migrate-v3: --server refuses every step before opening the repository (swamp-club#5707)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-migrate-served-" });
  try {
    for (const step of ["rehearse", "cutover", "revert", "verify", "finish"]) {
      const error = await assertRejects(
        () =>
          migrateV3([
            step,
            "--server",
            "https://swamp.example.com",
            "--repo-dir",
            dir,
          ]),
        UserError,
      );
      assertEquals(error.code, SERVED_DATASTORE_MOVE_CODE);
    }
    assertEquals(await Array.fromAsync(Deno.readDir(dir)), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("datastore migrate-v3: on the serve's own machine, a repo serverAddress and SWAMP_SERVE_URL do not refuse, and the migration runs (swamp-club#5707)", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
    serverAddress: "https://swamp.example.com",
  });
  const target = join(store.repoDir, "v3");
  const common = ["--repo-dir", store.repoDir];
  setMarkerServerAddress("https://swamp.example.com");
  try {
    await withMockedEnv(
      { SWAMP_SERVE_URL: "https://swamp.example.com" },
      async () => {
        await migrateV3(["rehearse", "--target", target, ...common]);
        await migrateV3(["cutover", "--target", target, ...common]);
      },
    );
  } finally {
    resetMarkerServerAddress();
  }
  assertEquals(await datastoreFormat(store.repoDir), 3);
});

Deno.test("datastore migrate-v3: a run snapshot no run record names, as a run killed before its record leaves, is listed as left behind with its run id and the rehearsal passes", async () => {
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  ]);
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const runId = crypto.randomUUID();
  const snapshot = join(
    store.datastoreRoot,
    "workflows-evaluated",
    "runs",
    runId,
    "evaluated-workflow.yaml",
  );
  await Deno.mkdir(dirname(snapshot), { recursive: true });
  await Deno.writeTextFile(
    snapshot,
    `id: ${crypto.randomUUID()}\nname: wf\njobs: []\n`,
  );
  const printed: string[] = [];
  const root = new Command()
    .throwErrors()
    .globalOption("--json", "JSON output")
    .command(
      "migrate-v3",
      createDatastoreMigrateV3Command({
        scan: noOtherSwamp,
        filesystemTypeOf: () => Promise.resolve("apfs"),
      }),
    );
  const originalLog = console.log;
  console.log = (line: string) => printed.push(line);
  try {
    await root.parse([
      "migrate-v3",
      "rehearse",
      "--target",
      join(store.repoDir, "v3"),
      "--repo-dir",
      store.repoDir,
      "--run",
      "orphan",
      "--json",
    ]);
  } finally {
    console.log = originalLog;
  }
  const report = JSON.parse(printed.join("\n")) as {
    excluded: { reason: string; path: string; detail?: string }[];
  };
  const orphan = report.excluded.filter((e) =>
    e.reason === "orphan_run_snapshot"
  );
  assertEquals(orphan.map((e) => e.path), [
    `workflows-evaluated/runs/${runId}/evaluated-workflow.yaml`,
  ]);
  assertStringIncludes(orphan[0].detail ?? "", runId);
});

Deno.test("grantWarningsBeforeCutover: closes the catalog it opened, when the grants read and when the read throws, since the cut-over then renames the directory holding it", async () => {
  for (const fails of [false, true]) {
    let closed = 0;
    const openRepo = (() =>
      Promise.resolve({
        repoContext: {
          catalogStore: { close: () => closed++ },
          dataQueryService: {
            query: () =>
              fails
                ? Promise.reject(new Error("catalog unreadable"))
                : Promise.resolve([]),
          },
        },
      })) as never;
    const gaps = await grantWarningsBeforeCutover("/repo", openRepo);
    assertEquals(gaps, fails ? undefined : []);
    assertEquals(closed, 1, fails ? "after a failed read" : "after a read");
  }
});

Deno.test("migrate-v3 revert: help says a filesystem revert needs no flag and lists what stays in v3", () => {
  const revert = createDatastoreMigrateV3Command().getCommand("revert")!;
  assertStringIncludes(revert.getDescription(), "left-in-v3.json");
  const flag = revert.getOption("discard-v3-commits")!;
  assertStringIncludes(flag.description, "bucket or extension datastore");
  assertStringIncludes(flag.description, "A filesystem revert needs no flag");
});
