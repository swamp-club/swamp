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

import "../src/domain/models/models.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { registerTestDatastoreType } from "../src/infrastructure/testing/test_datastore_type.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createDatastoreSetupDeps,
  type DatastoreSetupDeps,
  type DatastoreSetupEvent,
  datastoreSetupExtension,
  datastoreSetupFilesystem,
} from "../src/libswamp/datastores/setup.ts";
import { collect } from "../src/libswamp/testing.ts";
import { resolveSetupConfigExpressions } from "../src/cli/resolve_datastore.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { serverTokenSecretFingerprint } from "../src/domain/models/access/server_token_model.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../src/domain/vaults/control_plane_vault_provider.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { SyncTimeoutError } from "../src/domain/datastore/datastore_sync_service.ts";
import type { Logger } from "@logtape/logtape";

await initializeLogging({});

const NS = "infra";
const TEAMMATE_KEY = `${NS}/data/teammate/t.json`;
const MIGRATED_KEYS = [
  `${NS}/data/mine/a.json`,
  `${NS}/workflow-runs/wf/run.yaml`,
];

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-setup-push-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function writeFile(path: string, content: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, content);
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function arrange(
  dir: string,
  remote: ReturnType<typeof createInMemoryRemote>,
  hydrated: boolean,
): Promise<{ repoDir: string; cachePath: string }> {
  const repoDir = join(dir, "repo");
  const homeDir = join(dir, "home");
  await Deno.mkdir(repoDir, { recursive: true });
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });

  const teammateCache = join(dir, "teammate-cache");
  await writeFile(join(teammateCache, TEAMMATE_KEY), '{"t":1}');
  await remote.connect(teammateCache, { instance: "teammate" })
    .pushChanged({ namespace: NS });

  // registerTestDatastoreType resolves the cache to <repoDir>/.test-cache.
  const cachePath = join(repoDir, ".test-cache");
  if (hydrated) {
    await remote.connect(cachePath, { instance: "earlier-setup" })
      .pullChanged({ namespace: NS });
  }

  await writeFile(join(repoDir, ".swamp", "data", "mine", "a.json"), '{"a":1}');
  await writeFile(
    join(repoDir, ".swamp", "workflow-runs", "wf", "run.yaml"),
    "id: r1\n",
  );
  return { repoDir, cachePath };
}

interface SetupExtra {
  outgoingDatastorePath?: string;
  outgoingCachePath?: string;
  outgoingNamespace?: string;
  skipMigration?: boolean;
  hydrationStrategy?: "full" | "lazy";
  namespace?: string;
  format?: 2 | 3;
  config?: Record<string, unknown>;
  logger?: Logger;
  deps?: Partial<DatastoreSetupDeps>;
}

function setupEvents(
  repoDir: string,
  typeName: string,
  extra: SetupExtra = {},
): Promise<DatastoreSetupEvent[]> {
  return collect(setupStream(repoDir, typeName, extra));
}

function setupStream(
  repoDir: string,
  typeName: string,
  extra: SetupExtra,
): AsyncIterable<DatastoreSetupEvent> {
  const { logger, deps, ...rest } = extra;
  return datastoreSetupExtension(
    createLibSwampContext(logger ? { logger } : undefined),
    {
      ...createDatastoreSetupDeps(
        repoDir,
        () => Promise.resolve(undefined),
        (_repoDir, value) => Promise.resolve(value),
      ),
      ...deps,
    },
    {
      type: typeName,
      config: { bucket: "test-bucket" },
      repoDir,
      repoId: "repo-4100",
      skipMigration: false,
      namespace: NS,
      ...rest,
    },
  );
}

async function runSetup(
  repoDir: string,
  typeName: string,
  extra: SetupExtra = {},
): Promise<Extract<DatastoreSetupEvent, { kind: "completed" }>> {
  const events = await setupEvents(repoDir, typeName, extra);
  const completed = events[events.length - 1];
  assert(completed.kind === "completed", JSON.stringify(completed));
  return completed;
}

for (const hydrated of [true, false]) {
  const cache = hydrated ? "a cache an earlier pull left clean" : "a new cache";
  Deno.test(`datastoreSetupExtension: migration into ${cache} pushes the migrated files (swamp-club#4100)`, async () => {
    await withTempDir(async (dir) => {
      const remote = createInMemoryRemote();
      const { typeName, dispose } = registerTestDatastoreType(remote);
      try {
        const { repoDir } = await arrange(dir, remote, hydrated);

        const completed = await runSetup(repoDir, typeName);

        assertEquals(completed.data.errors, []);
        assertEquals(completed.data.filesCopied, 2);
        assertEquals(
          [...remote.files().keys()].sort(),
          [TEAMMATE_KEY, ...MIGRATED_KEYS].sort(),
        );
        // The source is removed only once its data reached the remote.
        assertEquals(await exists(join(repoDir, ".swamp", "data")), false);
        assertEquals(
          await exists(join(repoDir, ".swamp", "workflow-runs")),
          false,
        );
      } finally {
        dispose();
      }
    });
  });
}

Deno.test("datastoreSetupExtension: the source's _control reaches the remote's control plane, all but active-run records, never through the file push (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "approvals", "run-1.json"),
        '{"approved":true}',
      );
      await writeFile(
        join(repoDir, ".swamp", "_control", "active-runs", "run-2"),
        "owned-by-old-serve",
      );
      const completed = await runSetup(repoDir, typeName);
      assertEquals(completed.data.errors, []);
      const keys = [...remote.controlPlaneRecords().keys()];
      assert(
        keys.some((k) => k.endsWith("approvals/run-1.json")),
        JSON.stringify(keys),
      );
      assert(!keys.some((k) => k.includes("active-runs/")));
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: a control-plane key the remote holds with other bytes fails setup and leaves .swamp in place (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "approvals", "run-1.json"),
        '{"approved":true}',
      );
      // a teammate's setup already put the key, with other content
      const teammate = remote.connect(join(dir, "other-cache"), {
        instance: "other",
      });
      await teammate.pullChanged({ namespace: NS });
      await teammate.controlPlaneStore!().put(
        "approvals/run-1.json",
        new TextEncoder().encode('{"approved":false}'),
      );
      const completed = await runSetup(repoDir, typeName);
      assert(
        completed.data.errors.some((e) => e.includes("approvals/run-1.json")),
        JSON.stringify(completed.data.errors),
      );
      assertEquals(
        await exists(join(repoDir, ".swamp", "_control", "approvals")),
        true,
      );
      assertEquals(await exists(join(repoDir, ".swamp", "data")), true);
      assert(
        !(await Deno.readTextFile(join(repoDir, ".swamp.yaml")))
          .includes(typeName),
        "the repository still points at its old datastore",
      );
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: a namespaced source holding only _control still pushes, so its keys land in the namespace's plane and hydration runs (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      await Deno.remove(join(repoDir, ".swamp", "data"), { recursive: true });
      await Deno.remove(join(repoDir, ".swamp", "workflow-runs"), {
        recursive: true,
      });
      await writeFile(
        join(repoDir, ".swamp", "_control", "approvals", "run-1.json"),
        '{"approved":true}',
      );
      const completed = await runSetup(repoDir, typeName);
      assertEquals(completed.data.errors, []);
      const teammate = remote.connect(join(dir, "check-cache"), {
        instance: "check",
      });
      await teammate.pullChanged({ namespace: NS });
      const held = await teammate.controlPlaneStore!().get(
        "approvals/run-1.json",
      );
      assertEquals(new TextDecoder().decode(held!), '{"approved":true}');
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: a push that times out leaves the control plane uncopied and the repository on its old datastore (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "approvals", "run-1.json"),
        '{"approved":true}',
      );
      remote.failNext("push", new SyncTimeoutError(typeName, "push", 1_000));
      const completed = await runSetup(repoDir, typeName);
      assert(
        completed.data.errors.some((e) => e.includes("did not finish")),
        JSON.stringify(completed.data.errors),
      );
      assert(
        !(await Deno.readTextFile(join(repoDir, ".swamp.yaml")))
          .includes(typeName),
        "the repository still points at its old datastore",
      );
      assertEquals(
        await exists(join(repoDir, ".swamp", "_control", "approvals")),
        true,
      );
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: serve's plane in the repo's .swamp is carried when the data comes from a datastore elsewhere (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      const outgoing = join(dir, "external-datastore");
      await writeFile(join(outgoing, "data", "theirs", "b.json"), '{"b":1}');
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
        '{"queued":true}',
      );
      const completed = await runSetup(repoDir, typeName, {
        outgoingDatastorePath: outgoing,
      });
      assertEquals(completed.data.errors, []);
      const teammate = remote.connect(join(dir, "check-cache"), {
        instance: "check",
      });
      await teammate.pullChanged({ namespace: NS });
      assertEquals(
        new TextDecoder().decode(
          (await teammate.controlPlaneStore!().get("pending-runs/run-1.json"))!,
        ),
        '{"queued":true}',
      );
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: once the plane has moved, no later setup brings back what its serve deleted, to the same target or another (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const second = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    const two = registerTestDatastoreType(second);
    try {
      const { repoDir } = await arrange(dir, first, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
        '{"queued":true}',
      );
      assertEquals((await runSetup(repoDir, one.typeName)).data.errors, []);
      const checker = first.connect(join(dir, "check-1"), { instance: "c1" });
      await checker.pullChanged({ namespace: NS });
      await checker.controlPlaneStore!().delete("pending-runs/run-1.json");
      const outgoingCachePath = join(repoDir, ".test-cache");
      await runSetup(repoDir, one.typeName, { outgoingCachePath });
      assertEquals(
        await checker.controlPlaneStore!().get("pending-runs/run-1.json"),
        null,
        "a setup again to the same target does not bring it back",
      );
      await runSetup(repoDir, two.typeName, { outgoingCachePath });
      assert(
        ![...second.controlPlaneRecords().keys()].some((k) =>
          k.endsWith("pending-runs/run-1.json")
        ),
        "the stale local plane never reaches another target",
      );
    } finally {
      one.dispose();
      two.dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: waits kept under the datastore path are carried with the repo's plane (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      const outgoing = join(dir, "external-datastore");
      await writeFile(join(outgoing, "data", "theirs", "b.json"), '{"b":1}');
      await writeFile(join(outgoing, "_control", "waits", "w1.json"), "wait");
      const completed = await runSetup(repoDir, typeName, {
        outgoingDatastorePath: outgoing,
      });
      assertEquals(completed.data.errors, []);
      assert(
        [...remote.controlPlaneRecords().keys()].some((k) =>
          k.endsWith("waits/w1.json")
        ),
      );
    } finally {
      dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: --skip-migration with a control plane to carry, or a serve still running, refuses and switches nothing (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
        "{}",
      );
      const setup = (skipMigration: boolean) =>
        collect<DatastoreSetupEvent>(
          datastoreSetupExtension(
            createLibSwampContext(),
            createDatastoreSetupDeps(
              repoDir,
              () => Promise.resolve(undefined),
              (_repoDir, value) => Promise.resolve(value),
            ),
            {
              type: typeName,
              config: { bucket: "test-bucket" },
              repoDir,
              repoId: "repo-4100",
              skipMigration,
              namespace: NS,
            },
          ),
        );
      const skipped = await setup(true);
      assertEquals(
        skipped.at(-1)?.kind === "error" &&
          skipped.at(-1)!.kind === "error" &&
          (skipped.at(-1) as { error: { code: string } }).error.code,
        "datastore_control_plane_not_carried",
      );
      await Deno.writeTextFile(
        join(repoDir, ".swamp", "serve.pid"),
        String(Deno.ppid),
      );
      const running = await setup(false);
      assertEquals(
        (running.at(-1) as { error?: { code: string } }).error?.code,
        "datastore_serve_running",
      );
      assert(
        !(await Deno.readTextFile(join(repoDir, ".swamp.yaml")))
          .includes(typeName),
      );
    } finally {
      dispose();
    }
  });
});

Deno.test("datastore setup: filesystem to a bucket, back to filesystem, then another bucket carries the plane again (swamp-club#5574)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const second = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    const two = registerTestDatastoreType(second);
    try {
      const { repoDir } = await arrange(dir, first, false);
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
        "{}",
      );
      assertEquals((await runSetup(repoDir, one.typeName)).data.errors, []);
      const back = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath: join(repoDir, ".swamp"),
            repoDir,
            skipMigration: true,
          },
        ),
      );
      assertEquals(back.at(-1)?.kind, "completed", JSON.stringify(back.at(-1)));
      assertEquals(
        await exists(
          join(
            repoDir,
            ".swamp",
            "_control",
            "migration",
            "imported-to-datastore",
          ),
        ),
        false,
        "back on filesystem, the plane is the repo's own again",
      );
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "run-2.json"),
        "{}",
      );
      await runSetup(repoDir, two.typeName);
      assert(
        [...second.controlPlaneRecords().keys()].some((k) =>
          k.endsWith("pending-runs/run-2.json")
        ),
      );
    } finally {
      one.dispose();
      two.dispose();
    }
  });
});

const encodeText = (text: string) => new TextEncoder().encode(text);

async function planeOf(
  remote: ReturnType<typeof createInMemoryRemote>,
  dir: string,
  name: string,
) {
  const reader = remote.connect(join(dir, name), { instance: name });
  await reader.pullChanged({ namespace: NS });
  return reader.controlPlaneStore!();
}

/** a repo already on the first bucket, its plane carried there by setup */
async function onFirstBucket(
  dir: string,
  first: ReturnType<typeof createInMemoryRemote>,
  firstType: string,
): Promise<string> {
  const { repoDir } = await arrange(dir, first, false);
  await writeFile(
    join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
    '{"queued":true}',
  );
  assertEquals((await runSetup(repoDir, firstType)).data.errors, []);
  const plane = await planeOf(first, dir, "first-plane");
  await plane.put("waits/w1.json", encodeText("wait"));
  await plane.put("active-runs/old-serve/r1", encodeText("run"));
  return repoDir;
}

Deno.test("datastoreSetupExtension: bucket to bucket carries the outgoing bucket's plane, not the stale local one, and leaves active runs (swamp-club#5591)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const second = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    const two = registerTestDatastoreType(second);
    try {
      const repoDir = await onFirstBucket(dir, first, one.typeName);
      // written locally after the move: stale, and never the source
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "stale.json"),
        "{}",
      );
      const completed = await runSetup(repoDir, two.typeName, {
        outgoingCachePath: join(repoDir, ".test-cache"),
      });
      assertEquals(completed.data.errors, []);
      const plane = await planeOf(second, dir, "second-plane");
      assertEquals(
        new TextDecoder().decode((await plane.get("waits/w1.json"))!),
        "wait",
      );
      assert((await plane.get("pending-runs/run-1.json")) !== null);
      assertEquals(await plane.get("active-runs/old-serve/r1"), null);
      assertEquals(await plane.get("pending-runs/stale.json"), null);
    } finally {
      one.dispose();
      two.dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: bucket to bucket refuses on a conflicting key, a serve still beating on the old bucket, or token values with no key, and switches nothing (swamp-club#5591)", async () => {
  const cases: [
    string,
    (
      oldPlane: { put(k: string, v: Uint8Array): Promise<void> },
      newPlane: { put(k: string, v: Uint8Array): Promise<void> },
    ) => Promise<void>,
    string,
  ][] = [
    [
      "conflict",
      (_old, fresh) => fresh.put("waits/w1.json", encodeText("another wait")),
      "waits/w1.json",
    ],
    [
      "live serve",
      (old) =>
        old.put(
          "heartbeats/serve-1",
          encodeText(JSON.stringify({ heartbeatAt: new Date().toISOString() })),
        ),
      "for clock skew), or left one that cannot be read (serve-1)",
    ],
    [
      "keyless values",
      (old) => old.put("token-secrets/values/t1", encodeText("secret")),
      "Nothing was copied. To move without it, run setup with --skip-migration",
    ],
  ];
  for (const [name, seed, expected] of cases) {
    await withTempDir(async (dir) => {
      const first = createInMemoryRemote({ controlPlane: true });
      const second = createInMemoryRemote({ controlPlane: true });
      const one = registerTestDatastoreType(first);
      const two = registerTestDatastoreType(second);
      try {
        const repoDir = await onFirstBucket(dir, first, one.typeName);
        await seed(
          await planeOf(first, dir, "seed-old"),
          await planeOf(second, dir, "seed-new"),
        );
        const events = await collect<DatastoreSetupEvent>(
          datastoreSetupExtension(
            createLibSwampContext(),
            createDatastoreSetupDeps(
              repoDir,
              () => Promise.resolve(undefined),
              (_repoDir, value) => Promise.resolve(value),
            ),
            {
              type: two.typeName,
              config: { bucket: "test-bucket" },
              repoDir,
              repoId: "repo-4100",
              skipMigration: false,
              namespace: NS,
              outgoingCachePath: join(repoDir, ".test-cache"),
            },
          ),
        );
        const last = events.at(-1)!;
        const text = last.kind === "error"
          ? last.error.message
          : last.kind === "completed"
          ? last.data.errors.join("; ")
          : "";
        assert(text.includes(expected), `${name}: ${text}`);
        assert(
          (await Deno.readTextFile(join(repoDir, ".swamp.yaml")))
            .includes(one.typeName),
          `${name}: the repository stays on the first bucket`,
        );
      } finally {
        one.dispose();
        two.dispose();
      }
    });
  }
});

Deno.test("datastoreSetupFilesystem: bucket back to filesystem brings the bucket's plane down where a filesystem serve reads it, setting the stale local plane aside (swamp-club#5591)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    try {
      const repoDir = await onFirstBucket(dir, first, one.typeName);
      const fsDatastore = join(dir, "back-on-fs");
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath: fsDatastore,
            repoDir,
            skipMigration: false,
            outgoingCachePath: join(repoDir, ".test-cache"),
          },
        ),
      );
      const last = events.at(-1)!;
      assertEquals(last.kind, "completed", JSON.stringify(last));
      assert(
        events.some((e) =>
          e.kind === "warning" && e.data.code === "control_plane_set_aside"
        ),
        "the set-aside is reported",
      );
      assertEquals(
        await Deno.readTextFile(
          join(fsDatastore, "_control", "waits", "w1.json"),
        ),
        "wait",
      );
      assertEquals(
        await Deno.readTextFile(
          join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
        ),
        '{"queued":true}',
      );
      assertEquals(
        await exists(join(repoDir, ".swamp", "_control", "active-runs")),
        false,
      );
      const asides = [...Deno.readDirSync(join(repoDir, ".swamp"))]
        .filter((e) => e.name.startsWith("_control.set-aside-"));
      assertEquals(asides.length, 1, "the stale local plane is set aside");
    } finally {
      one.dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: --skip-migration leaves a bucket without reading its plane, the way off a bucket that cannot be read (swamp-club#5591)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const second = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    const two = registerTestDatastoreType(second);
    try {
      const repoDir = await onFirstBucket(dir, first, one.typeName);
      // read, this live heartbeat would refuse the move
      await (await planeOf(first, dir, "seed-old")).put(
        "heartbeats/serve-1",
        encodeText(JSON.stringify({ heartbeatAt: new Date().toISOString() })),
      );
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupExtension(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            type: two.typeName,
            config: { bucket: "test-bucket" },
            repoDir,
            repoId: "repo-4100",
            skipMigration: true,
            namespace: NS,
            outgoingCachePath: join(repoDir, ".test-cache"),
          },
        ),
      );
      const completed = events.at(-1)!;
      assert(completed.kind === "completed", JSON.stringify(completed));
      assertEquals(completed.data.errors, []);
      const notCarried = events.find((e) =>
        e.kind === "warning" && e.data.code === "control_plane_not_carried"
      );
      assert(
        notCarried?.kind === "warning" &&
          notCarried.data.message.includes(
            `leaves it on the ${one.typeName} datastore`,
          ),
        "a skipped plane is never silent",
      );
      assertEquals(
        await (await planeOf(second, dir, "check")).get("waits/w1.json"),
        null,
        "the plane stays on the first bucket",
      );
    } finally {
      one.dispose();
      two.dispose();
    }
  });
});

Deno.test("datastoreSetupFilesystem: from a bucket with an empty plane, the stale local plane is still set aside, never brought back (swamp-club#5591)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    try {
      const { repoDir } = await arrange(dir, first, false);
      assertEquals((await runSetup(repoDir, one.typeName)).data.errors, []);
      // written locally after the move, while the bucket's plane is empty
      await writeFile(
        join(repoDir, ".swamp", "_control", "pending-runs", "stale.json"),
        "{}",
      );
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath: join(dir, "back-on-fs"),
            repoDir,
            skipMigration: false,
            outgoingCachePath: join(repoDir, ".test-cache"),
          },
        ),
      );
      assertEquals(
        events.at(-1)?.kind,
        "completed",
        JSON.stringify(events.at(-1)),
      );
      assertEquals(
        await exists(
          join(repoDir, ".swamp", "_control", "pending-runs", "stale.json"),
        ),
        false,
        "the stale local plane is not live again",
      );
    } finally {
      one.dispose();
    }
  });
});

Deno.test("datastoreSetupFilesystem: an outside datastore path that already holds a control plane is refused, never renamed away from the repositories that read it (swamp-club#5591)", async () => {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    try {
      const repoDir = await onFirstBucket(dir, first, one.typeName);
      const shared = join(dir, "shared-fs");
      await writeFile(join(shared, "_control", "waits", "theirs.json"), "{}");
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath: shared,
            repoDir,
            skipMigration: false,
            outgoingCachePath: join(repoDir, ".test-cache"),
          },
        ),
      );
      const last = events.at(-1)!;
      const text = last.kind === "completed"
        ? last.data.errors.join("; ")
        : last.kind === "error"
        ? last.error.message
        : "";
      assertStringIncludes(text, "already holds a control plane");
      assertEquals(
        await Deno.readTextFile(
          join(shared, "_control", "waits", "theirs.json"),
        ),
        "{}",
      );
      assert(
        (await Deno.readTextFile(join(repoDir, ".swamp.yaml"))).includes(
          one.typeName,
        ),
      );
    } finally {
      one.dispose();
    }
  });
});

Deno.test("datastoreSetupExtension: moving off an empty v3 datastore carries .swamp/_control into the bucket's plane, byte for byte, and switches", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const repoDir = join(dir, "repo");
      const homeDir = join(dir, "home");
      await Deno.mkdir(repoDir, { recursive: true });
      await new RepoService(VERSION, {
        homeDir,
        configDir: join(homeDir, ".config", "swamp"),
      }).init(RepoPath.create(repoDir), { tools: [] });
      const v3 = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath: join(dir, "v3"),
            repoDir,
            skipMigration: false,
            format: 3,
          },
        ),
      );
      assertEquals(v3.at(-1)?.kind, "completed", JSON.stringify(v3.at(-1)));
      const plane = {
        "tokens/alice": '{"principal":"alice"}',
        "approvals/run-1.json": '{"approved":true}',
      };
      for (const [key, value] of Object.entries(plane)) {
        await writeFile(join(repoDir, ".swamp", "_control", key), value);
      }

      const completed = await runSetup(repoDir, typeName, { format: 2 });

      assertEquals(completed.data.errors, []);
      const records = remote.controlPlaneRecords();
      for (const [key, value] of Object.entries(plane)) {
        const found = [...records].find(([k]) => k.endsWith(key));
        assert(found !== undefined, `${key} was not carried`);
        assertEquals(new TextDecoder().decode(found[1]), value);
      }
      assertStringIncludes(
        await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
        typeName,
      );
    } finally {
      dispose();
    }
  });
});

function recordingLogger(lines: string[]): Logger {
  const record = (
    strings: TemplateStringsArray | string,
    ...values: unknown[]
  ) => {
    if (typeof strings === "string") return;
    lines.push(
      strings.reduce(
        (text, part, i) =>
          text + part + (i < values.length ? String(values[i]) : ""),
        "",
      ),
    );
  };
  const ignore = () => {};
  return {
    trace: ignore,
    debug: ignore,
    info: record,
    warn: ignore,
    warning: ignore,
    error: ignore,
    fatal: ignore,
  } as unknown as Logger;
}

Deno.test("datastoreSetupExtension: a large _audit plane is carried byte for byte, and the log names the datastore's pushConcurrency and how far it got", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir } = await arrange(dir, remote, false);
      const written = new Map<string, string>();
      for (let i = 0; i < 120; i++) {
        const key = `_audit/default/2026-12-01/${i}.json`;
        written.set(key, `{"event":${i}}`);
        await writeFile(
          join(repoDir, ".swamp", "_control", key),
          written.get(key)!,
        );
      }
      const lines: string[] = [];
      const completed = await runSetup(repoDir, typeName, {
        config: { bucket: "test-bucket", pushConcurrency: 7 },
        logger: recordingLogger(lines),
      });
      assertEquals(completed.data.errors, []);
      const records = remote.controlPlaneRecords();
      for (const [key, text] of written) {
        const held = [...records].find(([k]) => k.endsWith(key));
        assert(held !== undefined, key);
        assertEquals(new TextDecoder().decode(held[1]), text);
      }
      assert(
        lines.includes(
          `Carrying 120 control-plane keys to the ${typeName} datastore, 7 at a time`,
        ),
        JSON.stringify(lines),
      );
      assert(
        lines.includes("Carried 120 control-plane keys, 0 already there"),
        JSON.stringify(lines),
      );
      assert(
        lines.some((line) => line.startsWith("Reading the control plane in ")),
        JSON.stringify(lines),
      );
    } finally {
      dispose();
    }
  });
});

const RAW_KEY = `${NS}/data/command/shell/m1/log/1/raw`;
const ALL_KEYS = [TEAMMATE_KEY, RAW_KEY, ...MIGRATED_KEYS].sort();

interface Move {
  dir: string;
  repoDir: string;
  cache: string;
  first: ReturnType<typeof createInMemoryRemote>;
  second: ReturnType<typeof createInMemoryRemote>;
  firstType: string;
  secondType: string;
  move: (
    extra?: SetupExtra,
  ) => Promise<Extract<DatastoreSetupEvent, { kind: "completed" }>>;
}

async function withRepoOnBucket(fn: (move: Move) => Promise<void>) {
  await withTempDir(async (dir) => {
    const first = createInMemoryRemote({ controlPlane: true });
    const second = createInMemoryRemote({ controlPlane: true });
    const one = registerTestDatastoreType(first);
    const two = registerTestDatastoreType(second);
    try {
      const { repoDir, cachePath: cache } = await arrange(dir, first, false);
      await writeFile(
        join(repoDir, ".swamp", RAW_KEY.slice(NS.length + 1)),
        "raw content",
      );
      const placed = await runSetup(repoDir, one.typeName);
      assertEquals(placed.data.errors, []);
      assertEquals([...first.files().keys()].sort(), ALL_KEYS);
      await fn({
        dir,
        repoDir,
        cache,
        first,
        second,
        firstType: one.typeName,
        secondType: two.typeName,
        move: (extra) =>
          runSetup(repoDir, two.typeName, {
            outgoingCachePath: cache,
            ...extra,
          }),
      });
    } finally {
      one.dispose();
      two.dispose();
    }
  });
}

const markerOf = (repoDir: string) =>
  Deno.readTextFile(join(repoDir, ".swamp.yaml"));

async function assertCacheHolds(cache: string, keys: readonly string[]) {
  for (const key of keys) {
    assertEquals(await exists(join(cache, key)), true, key);
  }
}

/** a peer's commit moves the remote on, so the next pull compares every file */
async function leaveOutOfCache(m: Move, keys: readonly string[]) {
  for (const key of keys) await Deno.remove(join(m.cache, key));
  m.first.resetSidecar(m.cache);
  await m.first.connect(join(m.dir, "teammate-cache"), { instance: "teammate" })
    .pushChanged({ namespace: NS });
}

async function assertNothingSwitched(m: Move) {
  assert((await markerOf(m.repoDir)).includes(m.firstType));
  await assertCacheHolds(m.cache, ALL_KEYS);
  await assertNoCacheBeside(m);
}

async function assertNoCacheBeside(m: Move) {
  const names = (await Array.fromAsync(Deno.readDir(m.repoDir)))
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(".test-cache"));
  assertEquals(names, [".test-cache"]);
}

Deno.test("datastoreSetupExtension: bucket to bucket uploads every record with no control plane to carry", async () => {
  await withRepoOnBucket(async (m) => {
    const completed = await m.move();
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.filesCopied, ALL_KEYS.length);
    assertEquals(completed.data.sourcePath, undefined);
    assertEquals([...m.second.files().keys()].sort(), ALL_KEYS);
    assertEquals([...m.first.files().keys()].sort(), ALL_KEYS);
    assert((await markerOf(m.repoDir)).includes(m.secondType));
    await assertCacheHolds(m.cache, ALL_KEYS);
    await assertNoCacheBeside(m);
  });
});

Deno.test("datastoreSetupExtension: bucket to bucket keeps both sides' records when the target already holds some", async () => {
  await withRepoOnBucket(async (m) => {
    const theirs = `${NS}/data/theirs/x.json`;
    const other = join(m.dir, "other-cache");
    await writeFile(join(other, theirs), '{"x":1}');
    await m.second.connect(other, { instance: "other" })
      .pushChanged({ namespace: NS });

    assertEquals((await m.move()).data.errors, []);
    const both = [...ALL_KEYS, theirs].sort();
    assertEquals([...m.second.files().keys()].sort(), both);
    await assertCacheHolds(m.cache, both);
  });
});

Deno.test("datastoreSetupExtension: bucket to bucket brings records and content the cache never downloaded", async () => {
  await withRepoOnBucket(async (m) => {
    await leaveOutOfCache(m, [RAW_KEY, TEAMMATE_KEY]);

    assertEquals((await m.move()).data.errors, []);
    assertEquals([...m.second.files().keys()].sort(), ALL_KEYS);
    assertEquals(
      new TextDecoder().decode(m.second.files().get(RAW_KEY)),
      "raw content",
    );
  });
});

Deno.test("datastoreSetupExtension: bucket to bucket reads the resolved namespace, not the one .swamp.yaml spells, and can change it", async () => {
  await withRepoOnBucket(async (m) => {
    const marker = await markerOf(m.repoDir);
    const spelled = marker.replace(
      `namespace: ${NS}`,
      "namespace: '${env.NS}'",
    );
    assert(spelled !== marker);
    await Deno.writeTextFile(join(m.repoDir, ".swamp.yaml"), spelled);

    const completed = await m.move({
      outgoingNamespace: NS,
      namespace: "other",
    });
    assertEquals(completed.data.errors, []);
    assertEquals(
      [...m.second.files().keys()].filter((key) =>
        key.includes("/data/") ||
        key.includes("/workflow-runs/")
      ).sort(),
      ALL_KEYS.map((key) => key.replace(`${NS}/`, "other/")).sort(),
    );
  });
});

Deno.test("datastoreSetupExtension: a bucket that cannot be pulled, or was not resolved, refuses the move and changes nothing", async () => {
  await withRepoOnBucket(async (m) => {
    m.first.failNext("pull", new Error("access denied"));
    const unreadable = await setupEvents(m.repoDir, m.secondType, {
      outgoingCachePath: m.cache,
    });
    const unresolved = await setupEvents(m.repoDir, m.secondType);
    for (const events of [unreadable, unresolved]) {
      const last = events.at(-1);
      assert(last?.kind === "error", JSON.stringify(last));
      assertEquals(last.error.code, "datastore_records_not_carried");
      assertStringIncludes(last.error.message, "--skip-migration");
    }
    assertEquals(m.second.files().size, 0);
    await assertNothingSwitched(m);
  });
});

Deno.test("datastoreSetupExtension: a failed push leaves a bucket's repository and cache as they were", async () => {
  await withRepoOnBucket(async (m) => {
    m.second.failNext("push", new Error("access denied"));
    assertEquals((await m.move()).data.errors.length, 1);
    await assertNothingSwitched(m);
    assertEquals((await m.move()).data.errors, []);
    assertEquals([...m.second.files().keys()].sort(), ALL_KEYS);
  });
});

Deno.test("datastoreSetupExtension: a push that times out still switches buckets, with every record in the cache for the next push", async () => {
  await withRepoOnBucket(async (m) => {
    m.second.failNext("push", new SyncTimeoutError("t", "push", 1_000));
    assertEquals((await m.move()).data.errors.length, 1);
    assert((await markerOf(m.repoDir)).includes(m.secondType));
    await assertCacheHolds(m.cache, ALL_KEYS);
    await m.second.connect(m.cache, { instance: "resume" })
      .pushChanged({ namespace: NS });
    assertEquals([...m.second.files().keys()].sort(), ALL_KEYS);
  });
});

Deno.test("datastoreSetupExtension: a .swamp.yaml that cannot be written puts the old bucket's cache back", async () => {
  await withRepoOnBucket(async (m) => {
    const before = await Deno.readTextFile(join(m.cache, RAW_KEY));
    await assertRejects(
      () =>
        m.move({
          deps: { updateRepoConfig: () => Promise.reject(new Error("full")) },
        }),
      Error,
      "full",
    );
    assertEquals(await Deno.readTextFile(join(m.cache, RAW_KEY)), before);
    await assertNothingSwitched(m);
  });
});

Deno.test("datastoreSetupExtension: setup again onto the current bucket moves nothing", async () => {
  await withRepoOnBucket(async (m) => {
    let rootReads = 0;
    const completed = await runSetup(m.repoDir, m.firstType, {
      outgoingCachePath: m.cache,
      outgoingNamespace: NS,
      deps: {
        hydrateOutgoingCache: () => Promise.reject(new Error("not a move")),
        readOutgoingRootPlane: () => {
          rootReads++;
          return Promise.resolve(undefined);
        },
      },
    });
    assertEquals(rootReads, 0);
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.filesCopied, 0);
    await assertNothingSwitched(m);
  });
});

for (const slowPush of [false, true]) {
  const push = slowPush ? "times out" : "succeeds";
  Deno.test(`datastoreSetupExtension: when the push ${push}, a local config file that loses to the target's stays readable where the warning says, and the move is complete by then`, async () => {
    await withRepoOnBucket(async (m) => {
      // at the root, since the fake's subdirs filter ignores namespaces
      const key = "config/models/m.yaml";
      await writeFile(join(m.cache, NS, key), "mine");
      const other = join(m.dir, "other-cache");
      await writeFile(join(other, key), "theirs");
      await m.second.connect(other, { instance: "other" }).pushChanged();
      if (slowPush) {
        m.second.failNext("push", new SyncTimeoutError("t", "push", 1_000));
      }

      let localConfigPath: string | undefined;
      const stream = setupStream(m.repoDir, m.secondType, {
        outgoingCachePath: m.cache,
        namespace: undefined,
        deps: {
          inspectManagedConfigTier: () =>
            Promise.resolve({
              managed: true,
              tierPath: join(m.cache, NS, "config"),
              populated: true,
            }),
        },
      });
      for await (const event of stream) {
        if (
          event.kind === "warning" &&
          event.data.code === "remote_config_tier_kept"
        ) {
          localConfigPath = event.data.localConfigPath;
          break;
        }
      }
      assert(localConfigPath !== undefined);
      assertEquals(
        await Deno.readTextFile(join(localConfigPath, "models", "m.yaml")),
        "mine",
      );
      assert((await markerOf(m.repoDir)).includes(m.secondType));
      await assertCacheHolds(
        m.cache,
        ALL_KEYS.map((k) => k.slice(NS.length + 1)),
      );
    });
  });
}

Deno.test("datastoreSetupFilesystem: from an empty namespace of a bucket, nothing arrives, never what .swamp/ holds", async () => {
  await withRepoOnBucket(async (m) => {
    await writeFile(join(m.repoDir, ".swamp", "data", "stale"), "stale");
    const datastorePath = join(m.dir, "shared");
    const events = await collect<DatastoreSetupEvent>(
      datastoreSetupFilesystem(
        createLibSwampContext(),
        createDatastoreSetupDeps(
          m.repoDir,
          () => Promise.resolve(undefined),
          (_repoDir, value) => Promise.resolve(value),
        ),
        {
          datastorePath,
          repoDir: m.repoDir,
          skipMigration: false,
          outgoingCachePath: m.cache,
          outgoingNamespace: "empty",
        },
      ),
    );
    const completed = events.at(-1);
    assert(completed?.kind === "completed", JSON.stringify(completed));
    assertEquals(completed.data.filesCopied, 0);
    assertEquals(await exists(join(datastorePath, "data", "stale")), false);
  });
});

Deno.test("datastoreSetupFilesystem: from a bucket, a namespace's records and content the cache lacks arrive, or setup refuses", async () => {
  await withRepoOnBucket(async (m) => {
    await leaveOutOfCache(m, [RAW_KEY]);
    const datastorePath = join(m.dir, "shared");
    const run = () =>
      collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(
          createLibSwampContext(),
          createDatastoreSetupDeps(
            m.repoDir,
            () => Promise.resolve(undefined),
            (_repoDir, value) => Promise.resolve(value),
          ),
          {
            datastorePath,
            repoDir: m.repoDir,
            skipMigration: false,
            outgoingCachePath: m.cache,
            outgoingNamespace: NS,
          },
        ),
      );
    m.first.failNext("pull", new Error("access denied"));
    const refused = (await run()).at(-1);
    assert(refused?.kind === "error", JSON.stringify(refused));
    assertEquals(refused.error.code, "datastore_records_not_carried");
    assert((await markerOf(m.repoDir)).includes(m.firstType));

    const completed = (await run()).at(-1);
    assert(completed?.kind === "completed", JSON.stringify(completed));
    assertEquals(completed.data.errors, []);
    assertEquals(completed.data.filesCopied, ALL_KEYS.length);
    await assertCacheHolds(
      datastorePath,
      ALL_KEYS.map((key) => key.slice(NS.length + 1)),
    );
  });
});

Deno.test("datastoreSetupExtension: bucket to bucket carries records a namespace set but not yet migrated left outside it, and warns when the namespace holds some too (swamp-club#6581)", async () => {
  for (const both of [false, true]) {
    await withTempDir(async (dir) => {
      const first = createInMemoryRemote({ controlPlane: true });
      const second = createInMemoryRemote({ controlPlane: true });
      const one = registerTestDatastoreType(first);
      const two = registerTestDatastoreType(second);
      try {
        const { repoDir, cachePath } = await arrange(dir, first, false);
        const placed = await runSetup(repoDir, one.typeName, {
          namespace: undefined,
        });
        assertEquals(placed.data.errors, []);
        // emptied, so only the bucket's root holds records
        if (!both) {
          await first.connect(join(dir, "teammate-cache"), {
            instance: "teammate-2",
          }).pullChanged({ namespace: NS });
          await Deno.remove(join(dir, "teammate-cache", TEAMMATE_KEY));
          await first.connect(join(dir, "teammate-cache"), {
            instance: "teammate-3",
          }).pushChanged({ namespace: NS });
          await Deno.remove(join(cachePath, NS), { recursive: true })
            .catch((error) => {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
            });
        }
        const before = [...first.files().keys()].sort();
        const events = await setupEvents(repoDir, two.typeName, {
          outgoingCachePath: cachePath,
          outgoingNamespace: NS,
        });
        const last = events.at(-1)!;
        assert(last.kind === "completed", JSON.stringify(last));
        assertEquals(last.data.errors, []);
        assertEquals(
          [...second.files().keys()].sort(),
          both ? [TEAMMATE_KEY] : MIGRATED_KEYS,
        );
        assertEquals([...first.files().keys()].sort(), before);
        assertEquals(
          events.flatMap((e) =>
            e.kind === "warning" && e.data.code === "records_outside_namespace"
              ? [e.data.moved]
              : []
          ),
          [both ? "namespace" : "root"],
        );
      } finally {
        one.dispose();
        two.dispose();
      }
    });
  }
});

Deno.test("datastoreSetupFilesystem: a checkout without the records of a namespace never migrated is told they stay at the bucket's root (swamp-club#6581)", async () => {
  await withTempDir(async (dir) => {
    const remote = createInMemoryRemote({ controlPlane: true });
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      const { repoDir, cachePath } = await arrange(dir, remote, false);
      await runSetup(repoDir, typeName, { namespace: undefined });
      await Deno.remove(cachePath, { recursive: true });
      const events = await collect<DatastoreSetupEvent>(
        datastoreSetupFilesystem(createLibSwampContext(), setupDeps(repoDir), {
          datastorePath: join(dir, "fs"),
          repoDir,
          skipMigration: false,
          outgoingCachePath: cachePath,
          outgoingNamespace: "never-migrated",
        }),
      );
      const last = events.at(-1)!;
      assert(last.kind === "completed", JSON.stringify(last));
      const codes = events.flatMap((e) =>
        e.kind === "warning" ? [e.data.code] : []
      );
      assert(codes.includes("records_outside_namespace"), codes.join());
    } finally {
      dispose();
    }
  });
});

async function spellNamespaceAsExpression(repoDir: string): Promise<void> {
  const path = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(path);
  assertStringIncludes(marker, `namespace: ${NS}`);
  await Deno.writeTextFile(
    path,
    marker.replace(`namespace: ${NS}`, 'namespace: "${{ env.SETUP_TEAM }}"'),
  );
}

const setupDeps = (repoDir: string) =>
  createDatastoreSetupDeps(
    repoDir,
    () => Promise.resolve(undefined),
    resolveSetupConfigExpressions,
  );

Deno.test("datastoreSetupExtension: a re-run on a namespace expression syncs under the resolved name and keeps the expression (swamp-club#6581)", async () => {
  await withMockedEnv({ SETUP_TEAM: NS }, async () => {
    await withTempDir(async (dir) => {
      const remote = createInMemoryRemote({ controlPlane: true });
      const { typeName, dispose } = registerTestDatastoreType(remote);
      try {
        const repoDir = await onFirstBucket(dir, remote, typeName);
        await spellNamespaceAsExpression(repoDir);
        await writeFile(join(repoDir, ".swamp", "data", "new", "b.json"), "{}");
        const events = await collect<DatastoreSetupEvent>(
          datastoreSetupExtension(createLibSwampContext(), setupDeps(repoDir), {
            type: typeName,
            config: { bucket: "test-bucket" },
            repoDir,
            repoId: "repo-4100",
            skipMigration: false,
            namespace: "${{ env.SETUP_TEAM }}",
            namespaceAlreadyBound: true,
            outgoingCachePath: join(repoDir, ".test-cache"),
          }),
        );
        const last = events.at(-1)!;
        assert(last.kind === "completed", JSON.stringify(last));
        assertEquals(last.data.errors, []);
        assert(remote.files().has(`${NS}/data/new/b.json`));
        assertEquals(
          [...remote.files().keys()].filter((key) => !key.startsWith(`${NS}/`)),
          [],
        );
        assertStringIncludes(
          await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
          "${{ env.SETUP_TEAM }}",
        );
      } finally {
        dispose();
      }
    });
  });
});

for (const spelling of ["literal", "expression"]) {
  Deno.test(`datastoreSetupFilesystem: off a namespaced bucket, records and control plane come down with the namespace as ${spelling} text, and the bucket keeps its copy (swamp-club#6581, swamp-club#6584)`, async () => {
    await withMockedEnv({ SETUP_TEAM: NS }, async () => {
      await withTempDir(async (dir) => {
        const remote = createInMemoryRemote({ controlPlane: true });
        const { typeName, dispose } = registerTestDatastoreType(remote);
        try {
          const repoDir = await onFirstBucket(dir, remote, typeName);
          if (spelling === "expression") {
            await spellNamespaceAsExpression(repoDir);
          }
          const before = [...remote.files().keys()].sort();
          const target = join(dir, "fs");
          const events = await collect<DatastoreSetupEvent>(
            datastoreSetupFilesystem(
              createLibSwampContext(),
              setupDeps(repoDir),
              {
                datastorePath: target,
                repoDir,
                skipMigration: false,
                outgoingCachePath: join(repoDir, ".test-cache"),
              },
            ),
          );
          const last = events.at(-1)!;
          assert(last.kind === "completed", JSON.stringify(last));
          assertEquals(last.data.errors, []);
          assertEquals(
            await Deno.readTextFile(join(target, "data", "mine", "a.json")),
            '{"a":1}',
          );
          assertEquals(
            await Deno.readTextFile(
              join(target, "_control", "waits", "w1.json"),
            ),
            "wait",
          );
          assertEquals(
            await Deno.readTextFile(
              join(repoDir, ".swamp", "_control", "pending-runs", "run-1.json"),
            ),
            '{"queued":true}',
          );
          assertEquals([...remote.files().keys()].sort(), before);
        } finally {
          dispose();
        }
      });
    });
  });
}

Deno.test("datastoreSetupExtension: bucket to bucket carries the secret of a token minted before the namespace was set, and leaves another project's token of the same name (swamp-club#6596)", async () => {
  for (const minted of ["ours", "theirs"]) {
    await withTempDir(async (dir) => {
      const first = createInMemoryRemote({ controlPlane: true });
      const second = createInMemoryRemote({ controlPlane: true });
      const one = registerTestDatastoreType(first);
      const two = registerTestDatastoreType(second);
      try {
        const { repoDir, cachePath } = await arrange(dir, first, false);
        await writeFile(
          join(
            repoDir,
            ...".swamp/data/swamp/server-token/id/token-main/1/raw".split("/"),
          ),
          JSON.stringify({
            name: "t1",
            state: "active",
            principalId: "user:bob",
            principalEmail: "bob@example.com",
            createdAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2027-12-01T00:00:00.000Z",
            vaultName: TOKEN_SECRETS_VAULT_NAME,
            secretKey: "server-token-t1",
            secretFingerprint: await serverTokenSecretFingerprint("ours"),
          }),
        );
        assertEquals((await runSetup(repoDir, one.typeName)).data.errors, []);
        const root = new ControlPlaneVaultProvider(
          first.connect(join(dir, "root"), { instance: "root" })
            .controlPlaneStore!(),
        );
        await root.initialize();
        await root.put("server-token-t1", minted);
        const before = [...first.controlPlaneRecords().keys()].sort();

        const events = await setupEvents(repoDir, two.typeName, {
          outgoingCachePath: cachePath,
          outgoingNamespace: NS,
        });
        const last = events.at(-1)!;
        assert(last.kind === "completed", JSON.stringify(last));
        assertEquals(last.data.errors, []);

        const plane = await planeOf(second, dir, "check");
        const carried = await plane.get("token-secrets/values/server-token-t1");
        assertEquals(carried !== null, minted === "ours");
        if (minted === "ours") {
          const vault = new ControlPlaneVaultProvider(plane);
          await vault.initialize();
          assertEquals(await vault.get("server-token-t1"), "ours");
        }
        const left = events.find((e) =>
          e.kind === "warning" && e.data.code === "control_plane_left_behind"
        );
        assertEquals(left !== undefined, minted === "theirs");
        if (left?.kind === "warning") {
          assertStringIncludes(
            left.data.message,
            "If they are this repository's, they are still there",
          );
        }
        assertEquals([...first.controlPlaneRecords().keys()].sort(), before);
      } finally {
        one.dispose();
        two.dispose();
      }
    });
  }
});
