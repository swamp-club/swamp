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
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { exists } from "@std/fs";
import { DatabaseSync } from "node:sqlite";
import {
  createModelLock,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { DatastoreOwner } from "../src/domain/datastore_v3/datastore_owner.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import {
  readPresence,
  replicationPathsFor,
} from "../src/infrastructure/datastore_v3/litestream/replication_files.ts";
import { listWriterMarkerFiles } from "../src/infrastructure/datastore_v3/interrupted_writer_recovery.ts";
import { v3CatalogPath } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  holdV3Writer,
  v3ClaimCommitLog,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  type ReplicationEnv,
  SIDECAR_TESTS_IGNORED,
  stopSidecarsAtTeardown,
  TEST_TIMINGS,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";
import { dataOf, json } from "./serve_upstream_fixtures.ts";
import { onThisHost } from "./killed_writer_host.ts";

await initializeLogging({});

const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));
const TYPE = ModelType.create("test/finished");

function src(path: string): string {
  return JSON.stringify(toFileUrl(join(REPO_ROOT, ...path.split("/"))).href);
}

interface Fixture {
  readonly env: ReplicationEnv;
  readonly modelId: string;
  readonly repoA: string;
  readonly repoB: string;
}

/** a swamp process of its own, replicating as the test's process does */
function program(
  { env, modelId }: Fixture,
  repoDir: string,
  body: string,
): string {
  return `
import ${src("src/domain/models/models.ts")};
import { initializeLogging } from ${
    src("src/infrastructure/logging/logger.ts")
  };
import { ModelType } from ${src("src/domain/models/model_type.ts")};
import {
  acquireModelLocks,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from ${src("src/cli/repo_context.ts")};
import { runInRootUnitOfWork } from ${
    src("src/infrastructure/persistence/repo_unit_of_work.ts")
  };
import { setV3ReplicationForTesting } from ${
    src("src/infrastructure/datastore_v3/litestream/v3_replication.ts")
  };
import {
  closeV3Datastores,
  enableV3ServeTeamMode,
  setV3CopyRefreshForTesting,
} from ${src("src/infrastructure/datastore_v3/v3_repo_context.ts")};
import { makeV3CopyCurrent } from ${
    src("src/infrastructure/datastore_v3/litestream/v3_copy.ts")
  };
import { v3WriterLeaseHolder } from ${
    src("src/infrastructure/datastore_v3/v3_writer_lock.ts")
  };
import { dataOf, json, latestOf } from ${
    src("integration/serve_upstream_fixtures.ts")
  };
const PRIVATE_ROOT = ${JSON.stringify(env.privateRoot)};
const TIMINGS = ${JSON.stringify(TEST_TIMINGS)};
setV3ReplicationForTesting({
  privateRoot: PRIVATE_ROOT,
  timings: TIMINGS,
}, { syncDeadlineMs: 20_000 });
await initializeLogging({});
${onThisHost()}
const type = ModelType.create(${JSON.stringify(TYPE.normalized)});
const modelId = ${JSON.stringify(modelId)};
const repoDir = ${JSON.stringify(repoDir)};
const datastorePath = ${JSON.stringify(env.datastorePath)};
${body}
`;
}

async function run(
  { env }: Fixture,
  text: string,
): Promise<{ signal: Deno.Signal | null; stdout: string; stderr: string }> {
  const process = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    cwd: REPO_ROOT,
    env: {
      [V3_REPLICA_ENV]: JSON.stringify({ type: "file", path: env.replicaRoot }),
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    // a hang guard, not a timing assertion
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const output = process.output();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(text));
  await writer.close();
  const { signal, stdout, stderr } = await output;
  return {
    signal,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

/** a method run as the CLI runs one: it holds its behavior's lock when killed */
async function killWriter(fixture: Fixture, body: string): Promise<void> {
  const killed = await run(
    fixture,
    program(
      fixture,
      fixture.repoA,
      `
const ctx = await requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
await acquireModelLocks(
  ctx.datastoreConfig,
  [{ modelType: type.normalized, modelId }],
  repoDir,
  ctx.syncService,
  ctx.repoContext.catalogStore,
  () => {},
  { repoContext: ctx.repoContext },
);
const repo = ctx.repoContext.unifiedDataRepo;
const save = (name, value) => repo.save(type, modelId, dataOf(name), json(value));
await runInRootUnitOfWork(ctx.repoContext, { flush: undefined }, async () => {
${body}
  Deno.kill(Deno.pid, "SIGKILL");
  await new Promise(() => {});
});
`,
    ),
  );
  assertEquals(killed.signal, "SIGKILL", `${killed.stdout}\n${killed.stderr}`);
}

interface ReadResult {
  readonly found: Record<string, { version: number; content: string } | null>;
  readonly leaseHeldAfterOpen: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** a read-only command in a process of its own */
async function read(
  fixture: Fixture,
  repoDir: string,
  names: readonly string[],
  fault = "",
): Promise<ReadResult> {
  const result = await run(
    fixture,
    program(
      fixture,
      repoDir,
      `
${fault}
const { repoContext } = await requireInitializedRepoReadOnly({ repoDir, outputMode: "json" });
const holder = await v3WriterLeaseHolder(datastorePath);
const found = {};
for (const name of ${JSON.stringify(names)}) {
  found[name] = await latestOf(repoContext, type, modelId, name);
}
await closeV3Datastores();
console.log("RESULT " + JSON.stringify({ found, leaseHeldAfterOpen: holder?.state === "held" }));
Deno.exit(0);
`,
    ),
  );
  const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert(line !== undefined, `${result.stdout}\n${result.stderr}`);
  return {
    ...JSON.parse(line.slice(7)),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** acts at the write of a matching control-plane record, before it is there */
function atRecord(pattern: string, action: string): string {
  return `
const record = new RegExp(${JSON.stringify(pattern)});
const { writeFile, rename } = Deno;
Deno.writeFile = async (path, data, options) => {
  if (record.test(String(path))) { ${action} }
  return await writeFile(path, data, options);
};
Deno.rename = async (from, to) => {
  if (record.test(String(to))) { ${action} }
  return await rename(from, to);
};
`;
}

const HEAD = "head-\\d+\\.json";
const LEASE = "_control/writer/";
const LEASE_WRITTEN = "LEASE WRITTEN";
const LEASE_WATCH = atRecord(LEASE, `console.error("${LEASE_WRITTEN}");`);
const REFUSE = 'throw new Deno.errors.PermissionDenied("refused");';
const DIE = 'Deno.kill(Deno.pid, "SIGKILL"); await new Promise(() => {});';

async function initCheckout(
  repoDir: string,
  datastorePath: string,
): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    `${marker.trimEnd()}\ndatastore:\n  type: filesystem\n  path: ${
      JSON.stringify(datastorePath)
    }\n  format: 3\n`,
  );
}

async function save(
  { modelId }: Fixture,
  repoDir: string,
  name: string,
  value: unknown,
): Promise<number> {
  try {
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    const saved = await runInRootUnitOfWork(
      repoContext,
      { flush: undefined },
      () =>
        repoContext.unifiedDataRepo.save(
          TYPE,
          modelId,
          dataOf(name),
          json(value),
        ),
    );
    return saved.version;
  } finally {
    await closeV3Datastores();
  }
}

function finishedRows(repoDir: string): number {
  using db = new DatabaseSync(v3CatalogPath(repoDir));
  return (db.prepare(
    "SELECT COUNT(DISTINCT key) AS n FROM catalog_finished_writes",
  ).get() as { n: number }).n;
}

/** each checkout's sidecar, whichever process started it */
async function stopSidecars(fixture: Fixture): Promise<void> {
  const pids = new Set(fixture.env.launchedSupervisors());
  for (const repoDir of [fixture.repoA, fixture.repoB]) {
    const copy = v3CommitsDbPath(fixture.env.datastorePath, repoDir);
    if (!await exists(copy)) continue;
    const presence = await readPresence(
      await replicationPathsFor(copy, fixture.env.privateRoot),
    );
    if (presence.kind === "found") pids.add(presence.record.supervisorPid);
  }
  await stopSidecarsAtTeardown(pids);
}

function replicated(
  name: string,
  fn: (fixture: Fixture) => Promise<void>,
): void {
  Deno.test({
    name: `finished writes while replicating: ${name}`,
    ignore: SIDECAR_TESTS_IGNORED,
    fn: () =>
      withReplicationEnv(async (env) => {
        const fixture: Fixture = {
          env,
          modelId: crypto.randomUUID(),
          repoA: env.repoDir,
          repoB: join(env.root, "other"),
        };
        await initCheckout(fixture.repoA, env.datastorePath);
        await initCheckout(fixture.repoB, env.datastorePath);
        try {
          await save(fixture, fixture.repoA, "seed", { n: 0 });
          await fn(fixture);
        } finally {
          await closeV3Datastores().catch(() => {});
          await stopSidecars(fixture);
        }
      }),
  });
}

/** longer than any run, and odd enough to tell a sync deadline's timer by */
const EXPIRED_BY_HAND_MS = 600_007;

const V1 = { version: 1, content: '{"n":1}' };
const V2 = { version: 2, content: '{"n":2}' };

replicated(
  "a read-only command commits what a killed method run finished, and another checkout reads the same",
  async (fixture) => {
    const { repoA, repoB } = fixture;
    await killWriter(
      fixture,
      `await save("a", { n: 1 }); await save("a", { n: 2 }); await save("b", { n: 1 });
  await save("torn", { n: 1 });
  await Deno.writeTextFile(repo.getContentPath(type, modelId, "torn", 1), "half", { append: true });`,
    );
    const names = ["a", "b", "torn"];
    const onA = await read(fixture, repoA, names);
    assertEquals(onA.found, { a: V2, b: V1, torn: null }, onA.stderr);
    assertEquals(onA.leaseHeldAfterOpen, false);
    assertEquals((await read(fixture, repoB, names)).found, onA.found);
    assertEquals(finishedRows(repoA), 0);
    assertEquals(await listWriterMarkerFiles(repoA), []);
    assertEquals(await save(fixture, repoB, "a", { n: 3 }), 3);
  },
);

replicated(
  "a commit another checkout made since the kill is kept beside them",
  async (fixture) => {
    await killWriter(fixture, `await save("a", { n: 1 });`);
    await save(fixture, fixture.repoB, "elsewhere", { n: 1 });
    const names = ["a", "elsewhere", "seed"];
    const onA = await read(fixture, fixture.repoA, names);
    assertEquals(onA.found.a, V1, onA.stderr);
    assertEquals(onA.found.elsewhere, V1);
    assertEquals((await read(fixture, fixture.repoB, names)).found, onA.found);
  },
);

for (
  const [what, fault] of [
    ["the lease cannot be written", atRecord(LEASE, REFUSE)],
    ["the replicated state cannot be published", atRecord(HEAD, REFUSE)],
  ] as const
) {
  replicated(
    `when ${what}, the read still answers and the next one commits them`,
    async (fixture) => {
      const { repoA, repoB } = fixture;
      await killWriter(fixture, `await save("a", { n: 1 });`);
      const refused = await read(fixture, repoA, ["a"], fault);
      assertEquals(refused.found.a, V1, refused.stderr);
      assertEquals(finishedRows(repoA) > 0, true);
      assertEquals((await listWriterMarkerFiles(repoA)).length, 1);
      assertEquals((await read(fixture, repoB, ["a"])).found.a, null);

      const next = await read(fixture, repoA, ["a"]);
      assertEquals(next.found.a, V1, next.stderr);
      assertEquals((await read(fixture, repoB, ["a"])).found.a, V1);
      assertEquals(finishedRows(repoA), 0);
    },
  );
}

replicated(
  "a reader killed between the commit and its confirm leaves the next one to confirm it",
  async (fixture) => {
    const { repoA, repoB } = fixture;
    await killWriter(fixture, `await save("a", { n: 1 });`);
    const killed = await run(
      fixture,
      program(
        fixture,
        repoA,
        `${atRecord(HEAD, DIE)}
await requireInitializedRepoReadOnly({ repoDir, outputMode: "json" });`,
      ),
    );
    assertEquals(killed.signal, "SIGKILL", killed.stderr);
    assertEquals((await read(fixture, repoB, ["a"])).found.a, null);

    const next = await read(fixture, repoA, ["a"]);
    assertEquals(next.found.a, V1, next.stderr);
    assertEquals((await read(fixture, repoB, ["a"])).found.a, V1);
  },
);

replicated(
  "a live writer elsewhere keeps the lease, and the read leaves them for later",
  async (fixture) => {
    const { env, repoA, repoB } = fixture;
    await killWriter(fixture, `await save("a", { n: 1 });`);
    await holdV3Writer(env.config, repoB);
    const busy = await read(fixture, repoA, ["a"]);
    assertEquals(busy.found.a, V1, busy.stderr);
    assert(finishedRows(repoA) > 0);
    await closeV3Datastores();

    assertEquals((await read(fixture, repoA, ["a"])).found.a, V1);
    assertEquals((await read(fixture, repoB, ["a"])).found.a, V1);
  },
);

replicated(
  "a serve team's node takes no lease for them",
  async (fixture) => {
    await killWriter(fixture, `await save("a", { n: 1 });`);
    const node = await read(
      fixture,
      fixture.repoA,
      ["a"],
      `enableV3ServeTeamMode(datastorePath, () => undefined);
${LEASE_WATCH}`,
    );
    assertEquals(node.found.a, V1, node.stderr);
    assertEquals(node.stderr.includes(LEASE_WRITTEN), false, node.stderr);
    assert(finishedRows(fixture.repoA) > 0);
  },
);

replicated(
  "a behavior a live run holds costs no lease, and a later read commits them",
  async (fixture) => {
    const { env, modelId, repoA, repoB } = fixture;
    await killWriter(fixture, `await save("a", { n: 1 });`);
    const lock = await createModelLock(
      { type: "filesystem", path: env.datastorePath, format: 3 },
      TYPE.normalized,
      modelId,
    );
    await lock.acquire();
    try {
      const held = await read(fixture, repoA, ["a"], LEASE_WATCH);
      assertEquals(held.found.a, V1, held.stderr);
      assertEquals(held.stderr.includes(LEASE_WRITTEN), false, held.stderr);
      assert(finishedRows(repoA) > 0);
    } finally {
      await lock.release();
    }
    assertEquals((await read(fixture, repoA, ["a"])).found.a, V1);
    assertEquals((await read(fixture, repoB, ["a"])).found.a, V1);
  },
);

replicated(
  "a datastore a serve claimed since takes no direct commit from a read",
  async (fixture) => {
    const { env, repoA, repoB } = fixture;
    await killWriter(fixture, `await save("a", { n: 1 });`);
    await holdV3Writer(env.config, repoB, { ownerCheck: { as: "claimer" } });
    const log = v3ClaimCommitLog(repoB, env.config);
    await log.claim(
      DatastoreOwner.create({
        address: "https://swamp.example.com",
        claimedAt: new Date().toISOString(),
        claimedAtCursor: log.highWaterCursor(),
      }),
    );
    await closeV3Datastores();

    const claimed = await read(fixture, repoA, ["a"], LEASE_WATCH);
    assertEquals(claimed.found.a, V1, claimed.stderr);
    assertEquals(claimed.stderr.includes(LEASE_WRITTEN), false, claimed.stderr);
    assert(finishedRows(repoA) > 0);
  },
);

for (
  const [what, fault, said] of [
    [
      "a landing outlasts the sync deadline",
      `
setV3ReplicationForTesting({
  privateRoot: PRIVATE_ROOT,
  timings: TIMINGS,
}, { syncDeadlineMs: ${EXPIRED_BY_HAND_MS} });
let expire = () => {};
const { setTimeout: startTimer } = globalThis;
globalThis.setTimeout = (done, ms, ...args) => {
  if (ms === ${EXPIRED_BY_HAND_MS}) expire = () => done(...args);
  return startTimer(done, ms, ...args);
};
const { readFile } = Deno;
Deno.readFile = async (path, options) => {
  if (String(path).endsWith("metadata.yaml")) expire();
  return await readFile(path, options);
};
`,
      "did not finish within",
    ],
    [
      "a restore under the lease fails and closes the store",
      `
let failed = false;
setV3CopyRefreshForTesting(async (copy, options) => {
  if (options.mode === "write" && !failed) {
    failed = true;
    await options.openStore.close();
    throw new Error("install failed");
  }
  return await makeV3CopyCurrent(copy, options);
});
`,
      "install failed",
    ],
  ] as const
) {
  replicated(
    `when ${what}, the read still answers and the next one commits them`,
    async (fixture) => {
      const { repoA, repoB } = fixture;
      await killWriter(fixture, `await save("a", { n: 1 });`);
      const cut = await read(fixture, repoA, ["a"], fault);
      assertEquals(cut.found.a, V1, cut.stderr);
      const output = cut.stderr + cut.stdout;
      assert(output.includes(said), `no "${said}" in:\n${output}`);
      assert(finishedRows(repoA) > 0);

      assertEquals((await read(fixture, repoA, ["a"])).found.a, V1);
      assertEquals((await read(fixture, repoB, ["a"])).found.a, V1);
    },
  );
}
