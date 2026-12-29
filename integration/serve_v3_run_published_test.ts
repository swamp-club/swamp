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

// no process here probes in the background, so only a run publishes itself

import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { exists, walk } from "@std/fs";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import {
  readPresence,
  replicationPathsFor,
} from "../src/infrastructure/datastore_v3/litestream/replication_files.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  type ReplicationEnv,
  SIDECAR_TESTS_IGNORED,
  stopSidecarsAtTeardown,
  TEST_TIMINGS,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";
import { onThisHost } from "./killed_writer_host.ts";

await initializeLogging({});

const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));

function src(path: string): string {
  return JSON.stringify(toFileUrl(join(REPO_ROOT, ...path.split("/"))).href);
}

// a value kept as it is, which shows that a search finds what is stored, and
// two that must not be: one from a vault and one a method mints
const PLAIN = "-plain-7c1f0e";
const STORED = "stored-secret-93ab51d2";
const MINTED = "minted-secret-40e7c6fb";

interface Fixture {
  readonly env: ReplicationEnv;
  readonly repoA: string;
  readonly repoB: string;
  /** what each step did outside the datastore, one line per execution */
  readonly effects: string;
}

function preamble({ env }: Fixture, repoDir: string): string {
  return `
import ${src("src/domain/models/models.ts")};
import { z } from "zod";
import { initializeLogging } from ${
    src("src/infrastructure/logging/logger.ts")
  };
import { modelRegistry } from ${src("src/domain/models/model.ts")};
import { ModelType } from ${src("src/domain/models/model_type.ts")};
import { Definition } from ${src("src/domain/definitions/definition.ts")};
import { Workflow } from ${src("src/domain/workflows/workflow.ts")};
import { Job } from ${src("src/domain/workflows/job.ts")};
import { Step } from ${src("src/domain/workflows/step.ts")};
import { StepTask } from ${src("src/domain/workflows/step_task.ts")};
import { TriggerCondition } from ${
    src("src/domain/workflows/trigger_condition.ts")
  };
import { requireInitializedRepoUnlocked } from ${
    src("src/cli/repo_context.ts")
  };
import { runInRootUnitOfWork } from ${
    src("src/infrastructure/persistence/repo_unit_of_work.ts")
  };
import { swampPath } from ${src("src/infrastructure/persistence/paths.ts")};
import { RunTrackerStore } from ${
    src("src/infrastructure/persistence/run_tracker_store.ts")
  };
import { executeWorkflowWithLocks } from ${src("src/serve/deps.ts")};
import { VaultService } from ${src("src/domain/vaults/vault_service.ts")};
import { VaultConfig } from ${src("src/domain/vaults/vault_config.ts")};
import { YamlVaultConfigRepository } from ${
    src("src/infrastructure/persistence/yaml_vault_config_repository.ts")
  };
import { setV3ReplicationForTesting } from ${
    src("src/infrastructure/datastore_v3/litestream/v3_replication.ts")
  };
import { closeV3Datastores } from ${
    src("src/infrastructure/datastore_v3/v3_repo_context.ts")
  };
setV3ReplicationForTesting({
  privateRoot: ${JSON.stringify(env.privateRoot)},
  timings: ${JSON.stringify(TEST_TIMINGS)},
}, { syncDeadlineMs: 20_000 });
await initializeLogging({});
${onThisHost()}
const REPO_DIR = ${JSON.stringify(repoDir)};
const { repoContext, datastoreConfig } = await requireInitializedRepoUnlocked({
  repoDir: REPO_DIR,
  outputMode: "json",
  // as serve boots
  retakeLostV3Lease: true,
  followV3Lease: true,
  v3OwnerCheck: { as: "serve" },
});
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

type Shape = "sequence" | "beside" | "nested" | "secrets";

/**
 * a workflow whose steps append their name to the effects file; `at` is
 * JavaScript run as each step begins, with its `name` and the helper `die`
 */
function workload(fixture: Fixture, shape: Shape, at: string): string {
  return `
const EFFECTS = ${JSON.stringify(fixture.effects)};
const REPLICA = ${JSON.stringify(fixture.env.replicaRoot)};
const die = async () => {
  Deno.kill(Deno.pid, "SIGKILL");
  await new Promise(() => {});
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SHAPE = ${JSON.stringify(shape)};
const PLAIN = ${JSON.stringify(PLAIN)};
const STORED = ${JSON.stringify(STORED)};
const MINTED = ${JSON.stringify(MINTED)};
const type = ModelType.create("test/published-run");
modelRegistry.register({
  type,
  version: "2026.12.28.1",
  resources: {
    out: {
      description: "What a step writes",
      schema: z.object({
        value: z.string(),
        ...(SHAPE === "secrets"
          ? { token: z.string().meta({ sensitive: true }).optional() }
          : {}),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    work: {
      description: "Do something that leaves a trace outside",
      kind: "update",
      arguments: z.object({
        name: z.string(),
        secret: z.string().meta({ sensitive: true }).optional(),
      }),
      execute: async ({ name, secret }, context) => {
        await Deno.writeTextFile(EFFECTS, name + " " + Date.now() + "\\n", { append: true });
        ${at}
        const handle = await context.writeResource("out", name, {
          value: name + PLAIN,
          ...(secret === undefined ? {} : { token: MINTED }),
        });
        return { dataHandles: [handle] };
      },
    },
  },
});
const VAULT_REF = "\${{ vault.get('v', 'k') }}";
if (SHAPE === "secrets") {
  await new YamlVaultConfigRepository(REPO_DIR).save(
    VaultConfig.create(crypto.randomUUID(), "v", "local_encryption", {
      auto_generate: true,
      base_dir: REPO_DIR,
    }),
  );
  await (await VaultService.fromRepository(REPO_DIR)).put("v", "k", STORED);
}
// the same in every checkout that runs it
const IDS = {
  flow: "6d1f2c1e-0d5b-4c0e-9a55-3f6d2f0a6492",
  inner: "0b7a4f52-7a0e-4f0f-8c69-5b1c9d3e6492",
};
const work = (name, dependsOn = [], options = {}) =>
  Step.create({
    name,
    // safe to repeat, so another serve continues the run by itself
    guard: "\${{ false }}",
    ...(options.allowFailure ? { allowFailure: true } : {}),
    task: StepTask.modelMethod(name, "work", { name, ...options.inputs }),
    dependsOn: dependsOn.map((step) => ({ step, condition: TriggerCondition.succeeded() })),
  });
const flow = (name, steps) =>
  Workflow.create({ id: IDS[name], name, jobs: [Job.create({ name: "main", steps })] });
const workflows = SHAPE === "nested"
  ? [
    flow("inner", [work("s1")]),
    flow("flow", [
      Step.create({ name: "call", task: StepTask.workflow("inner") }),
      work("s2", ["call"]),
    ]),
  ]
  : SHAPE === "secrets"
  ? [flow("flow", [
    work("s1", [], { inputs: { secret: VAULT_REF } }),
    work("s2", ["s1"], { inputs: { secret: VAULT_REF }, allowFailure: true }),
    Step.create({
      name: "s3",
      task: StepTask.modelMethod("s3", "work", { name: "s3" }),
      dependsOn: [{ step: "s2", condition: TriggerCondition.completed() }],
    }),
  ])]
  : SHAPE === "beside"
  ? [flow("flow", [work("quick"), work("long")])]
  : [flow("flow", [work("s1"), work("s2", ["s1"]), work("s3", ["s2"])])];
await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
  for (const name of ["s1", "s2", "s3", "quick", "long"]) {
    await repoContext.definitionRepo.save(
      type,
      Definition.create({ name, globalArguments: {} }),
    );
  }
  for (const workflow of workflows) await repoContext.workflowRepo.save(workflow);
});
`;
}

function execution(): string {
  return `await executeWorkflowWithLocks(
  REPO_DIR,
  repoContext,
  datastoreConfig,
  { workflowIdOrName: "flow" },
  new AbortController().signal,
  (event) => {
    if (event.kind === "step_failed") console.log("FAILED STEP", event.stepId, event.error);
  },
  undefined,
  RunTrackerStore.fromSwampDir(swampPath(REPO_DIR)),
  { syncGate: undefined, triggerSource: "webhook" },
);`;
}

async function serveRun(
  fixture: Fixture,
  shape: Shape,
  at: string,
  after = "",
): Promise<{ stdout: string; stderr: string; signal: Deno.Signal | null }> {
  return await run(
    fixture,
    `${preamble(fixture, fixture.repoA)}${workload(fixture, shape, at)}
${execution()}
${after}
await closeV3Datastores();
Deno.exit(0);
`,
  );
}

/** another machine's serve continues the interrupted run as its boot does */
async function serveContinuation(
  fixture: Fixture,
  shape: Shape,
  at: string,
): Promise<{ stdout: string; stderr: string; signal: Deno.Signal | null }> {
  await stopSidecars(fixture);
  return await run(
    fixture,
    `import { startDetachedResume } from ${src("src/serve/resume_launcher.ts")};
import { ActiveRunRegistry } from ${src("src/serve/active_run_registry.ts")};
${preamble(fixture, fixture.repoB)}${workload(fixture, shape, at)}
const [{ workflowId, run }] = await repoContext.workflowRunRepo.findAllGlobal();
run.interruptOrphaned("server_crash",
  await repoContext.workflowRunRepo.findStepStarts(workflowId, run.id));
await runInRootUnitOfWork(repoContext, { flush: undefined }, () =>
  repoContext.workflowRunRepo.save(workflowId, run));
const registry = new ActiveRunRegistry();
const ended = Promise.withResolvers();
const launched = await startDetachedResume({
  repoDir: REPO_DIR,
  repoContext,
  datastoreConfig,
  authConfig: { mode: "none" },
  instanceId: "second",
  activeRunRegistry: registry,
  runTracker: RunTrackerStore.fromSwampDir(swampPath(REPO_DIR)),
}, registry, {
  workflowIdOrName: workflowId,
  byId: true,
  runId: run.id,
  recoverInterrupted: { holder: "second" },
  principalId: null,
  onTerminal: (terminal) => ended.resolve(terminal),
});
console.log("LAUNCHED " + JSON.stringify(launched.ok ? "ok" : launched));
if (launched.ok) console.log("ENDED " + JSON.stringify(await ended.promise));
await closeV3Datastores();
Deno.exit(0);
`,
  );
}

type Steps = Record<string, string>;

/** each run as a serve taking over on another machine settles it, by workflow */
async function takeOver(
  fixture: Fixture,
  repoDir = fixture.repoB,
): Promise<Record<string, { status: string; steps: Steps }[]>> {
  // another machine has none of this one's sidecars
  await stopSidecars(fixture);
  const result = await run(
    fixture,
    `${preamble(fixture, repoDir)}
const found = {};
for (const { workflowId, run } of await repoContext.workflowRunRepo.findAllGlobal()) {
  const status = run.status;
  if (status === "running") {
    run.interruptOrphaned("server_crash",
      await repoContext.workflowRunRepo.findStepStarts(workflowId, run.id));
  }
  (found[run.workflowName] ??= []).push({
    status,
    steps: Object.fromEntries(run.jobs.flatMap((job) =>
      job.steps.map((step) => [step.stepName, step.status]))),
  });
}
console.log("RESULT " + JSON.stringify(found));
await closeV3Datastores();
Deno.exit(0);
`,
  );
  const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert(line !== undefined, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice(7));
}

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

async function effectsOf(
  { effects }: Fixture,
): Promise<{ name: string; at: number }[]> {
  return (await Deno.readTextFile(effects)).trim().split("\n").map((line) => {
    const [name, at] = line.split(" ");
    return { name, at: Number(at) };
  });
}

function replicated(
  name: string,
  fn: (fixture: Fixture) => Promise<void>,
): void {
  Deno.test({
    name: `serve's runs while replicating: ${name}`,
    ignore: SIDECAR_TESTS_IGNORED,
    fn: () =>
      withReplicationEnv(async (env) => {
        const fixture: Fixture = {
          env,
          repoA: join(env.root, "a"),
          repoB: join(env.root, "b"),
          effects: join(env.root, "effects.log"),
        };
        await initCheckout(fixture.repoA, env.datastorePath);
        await initCheckout(fixture.repoB, env.datastorePath);
        try {
          await fn(fixture);
        } finally {
          await stopSidecars(fixture);
        }
      }),
  });
}

function assertKilled(
  result: { signal: Deno.Signal | null; stdout: string; stderr: string },
): void {
  assertEquals(result.signal, "SIGKILL", `${result.stdout}\n${result.stderr}`);
}

replicated(
  "the first webhook straight after boot runs, since serve holds the lease from its boot on",
  async (fixture) => {
    const { stdout, stderr } = await run(
      fixture,
      `import { v3WriterFence } from ${
        src("src/infrastructure/datastore_v3/v3_writer_lock.ts")
      };
${preamble(fixture, fixture.repoA)}
console.log("FENCE " + v3WriterFence(datastoreConfig.path));
${workload(fixture, "sequence", "")}
${execution()}
console.log("FENCE " + v3WriterFence(datastoreConfig.path));
await closeV3Datastores();
Deno.exit(0);
`,
    );
    const fences = [...stdout.matchAll(/^FENCE (.*)$/gm)].map((m) => m[1]);
    assertEquals(fences, ["1", "1"], `${stdout}\n${stderr}`);
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow.map((run) => run.status), ["succeeded"]);
  },
);

replicated(
  "killed as its first step begins, the run is there and knows the step may have run",
  async (fixture) => {
    assertKilled(await serveRun(fixture, "sequence", "await die();"));
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow.length, 1);
    assertEquals(flow[0].status, "running");
    assertEquals(flow[0].steps.s1, "unknown");
  },
);

replicated(
  "killed as a later step begins, every step finished before it is known to be",
  async (fixture) => {
    assertKilled(
      await serveRun(fixture, "sequence", `if (name === "s3") await die();`),
    );
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow, [{
      status: "running",
      steps: { s1: "succeeded", s2: "succeeded", s3: "unknown" },
    }]);
  },
);

replicated(
  "a step that ended beside a longer one is known to have ended",
  async (fixture) => {
    assertKilled(
      await serveRun(
        fixture,
        "beside",
        `if (name === "long") { await pause(3_000); await die(); }`,
      ),
    );
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow[0].steps, { quick: "succeeded", long: "unknown" });
  },
);

replicated(
  "a nested run that finished before the next step is finished in both records",
  async (fixture) => {
    assertKilled(
      await serveRun(fixture, "nested", `if (name === "s2") await die();`),
    );
    const { flow = [], inner = [] } = await takeOver(fixture);
    assertEquals(flow[0].steps, { call: "succeeded", s2: "unknown" });
    assertEquals(inner.map((run) => run.status), ["succeeded"]);
  },
);

replicated(
  "a webhook's run that ended is there when the serve dies right after",
  async (fixture) => {
    assertKilled(await serveRun(fixture, "sequence", "", "await die();"));
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow.map((run) => run.status), ["succeeded"]);
  },
);

replicated(
  "while the replica cannot be written no step starts, and the run goes on once it can",
  async (fixture) => {
    const result = await serveRun(
      fixture,
      "sequence",
      `if (name === "s1") {
        await Deno.rename(REPLICA, REPLICA + ".away");
        await Deno.writeTextFile(REPLICA, "");
        setTimeout(async () => {
          await Deno.remove(REPLICA);
          await Deno.rename(REPLICA + ".away", REPLICA);
          console.log("BACK " + Date.now());
        }, 4_000);
      }`,
    );
    const back = Number(result.stdout.match(/BACK (\d+)/)?.[1]);
    assert(back > 0, `${result.stdout}\n${result.stderr}`);
    const effects = await effectsOf(fixture);
    assertEquals(effects.map((effect) => effect.name), ["s1", "s2", "s3"]);
    assert(effects[1].at >= back, `s2 began ${back - effects[1].at} ms early`);
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow.map((run) => run.status), ["succeeded"]);
  },
);

replicated(
  "a continued run killed again keeps what it finished both times",
  async (fixture) => {
    assertKilled(
      await serveRun(fixture, "sequence", `if (name === "s2") await die();`),
    );
    assertKilled(
      await serveContinuation(
        fixture,
        "sequence",
        `if (name === "s3") await die();`,
      ),
    );
    assertEquals(
      (await effectsOf(fixture)).map((effect) => effect.name),
      ["s1", "s2", "s2", "s3"],
    );
    const { flow = [] } = await takeOver(fixture, fixture.repoA);
    assertEquals(flow, [{
      status: "running",
      steps: { s1: "succeeded", s2: "succeeded", s3: "unknown" },
    }]);
  },
);

/** every text the restored log holds, inline contents decoded */
function textsOfLog(path: string): string[] {
  using db = new DatabaseSync(path, { readOnly: true });
  const texts: string[] = [];
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all() as { name: string }[];
  for (const { name } of tables) {
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
      for (const value of Object.values(row)) {
        const text = value instanceof Uint8Array
          ? new TextDecoder("latin1").decode(value)
          : String(value);
        texts.push(text);
        for (const [, inline] of text.matchAll(/"inline":"([^"]+)"/g)) {
          texts.push(atob(inline));
        }
      }
    }
  }
  return texts;
}

async function filesHolding(
  roots: readonly string[],
  marker: string,
): Promise<string[]> {
  const holding: string[] = [];
  for (const root of roots) {
    for await (const entry of walk(root, { includeDirs: false })) {
      if (!entry.isFile) continue;
      const text = new TextDecoder("latin1").decode(
        await Deno.readFile(entry.path),
      );
      if (text.includes(marker)) holding.push(entry.path);
    }
  }
  return holding;
}

replicated(
  "a step's journalled end says what the run's record says, and no secret reaches the replica or the journal",
  async (fixture) => {
    const killed = await serveRun(
      fixture,
      "secrets",
      `if (name === "s2") throw new Error("cannot use " + secret + PLAIN);
      if (name === "s3") {
        const repo = repoContext.workflowRunRepo;
        const [{ workflowId, run }] = await repo.findAllGlobal();
        console.log("COMPARE " + JSON.stringify({
          record: run.toData().jobs[0].steps,
          ends: (await repo.findStepStarts(workflowId, run.id))
            .flatMap((start) => start.end === undefined ? [] : [start.end.step]),
          vaultRead: secret === undefined,
        }));
        await die();
      }`,
    );
    assertKilled(killed);
    const line = killed.stdout.split("\n").find((l) =>
      l.startsWith("COMPARE ")
    );
    assert(line !== undefined, `${killed.stdout}\n${killed.stderr}`);
    const { record, ends } = JSON.parse(line.slice(8)) as {
      record: { stepName: string; status: string; error?: string }[];
      ends: { stepName: string }[];
    };
    for (const end of ends) {
      assertEquals(end, record.find((step) => step.stepName === end.stepName));
    }
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow[0].steps, {
      s1: "succeeded",
      s2: "failed",
      s3: "unknown",
    });
    const copy = v3CommitsDbPath(fixture.env.datastorePath, fixture.repoB);
    const log = textsOfLog(copy);
    const roots = [
      fixture.env.datastorePath,
      fixture.env.replicaRoot,
      join(fixture.repoA, ".swamp"),
      join(fixture.repoB, ".swamp"),
    ];
    assert(
      log.some((text) => text.includes(PLAIN)) &&
        (await filesHolding(roots, PLAIN)).length > 0,
      "the search does not find what is stored in the open",
    );
    for (const secret of [STORED, MINTED]) {
      assertEquals(log.filter((text) => text.includes(secret)), []);
      assertEquals(await filesHolding(roots, secret), []);
    }
  },
);

replicated(
  "once a run's last record is committed its journalled ends are removed, and the run reads the same",
  async (fixture) => {
    const result = await serveRun(
      fixture,
      "sequence",
      `if (name === "s3") {
        const [{ workflowId, run }] = await repoContext.workflowRunRepo.findAllGlobal();
        console.log("ENDS " + (await repoContext.workflowRunRepo.findStepStarts(workflowId, run.id))
          .filter((start) => start.end !== undefined).length);
      }`,
      `for (const { workflowId, run } of await repoContext.workflowRunRepo.findAllGlobal()) {
        console.log("LEFT " + (await repoContext.workflowRunRepo.findStepStarts(workflowId, run.id))
          .filter((start) => start.end !== undefined).length);
      }`,
    );
    assertEquals(
      [
        result.stdout.match(/ENDS (\d+)/)?.[1],
        result.stdout.match(/LEFT (\d+)/)?.[1],
      ],
      ["2", "0"],
      `${result.stdout}\n${result.stderr}`,
    );
    const { flow = [] } = await takeOver(fixture);
    assertEquals(flow, [{
      status: "succeeded",
      steps: { s1: "succeeded", s2: "succeeded", s3: "succeeded" },
    }]);
    const starts = join(
      fixture.repoB,
      ".swamp",
    );
    const holding = (await filesHolding([starts], "attempt:"))
      .filter((path) => path.includes("/starts/"));
    assertEquals(holding, []);
  },
);

for (const releases of [true, false]) {
  replicated(
    `a start that another machine's takeover dropped never counts as published, and that machine ${
      releases ? "has let the lease go again" : "keeps the lease"
    }`,
    async (fixture) => {
      const { env, repoA, repoB } = fixture;
      const file = (name: string) => JSON.stringify(join(env.root, name));
      const datastore = JSON.stringify(env.datastorePath);
      const helpers = `
import { existsSync } from "@std/fs";
import {
  acquireV3WriterLock,
  holdsCurrentV3WriterLease,
  v3WriterFence,
  v3WriterLockHandle,
} from ${src("src/infrastructure/datastore_v3/v3_writer_lock.ts")};
import { confirmV3Replicated, startV3ReplicationUpkeep } from ${
        src("src/infrastructure/datastore_v3/v3_repo_context.ts")
      };
import { serveRunPublisher } from ${src("src/serve/run_publisher.ts")};
import { WorkflowRun } from ${src("src/domain/workflows/workflow_run.ts")};
const until = async (is) => {
  while (!await is()) await new Promise((resolve) => setTimeout(resolve, 50));
};
const there = (path) => Deno.stat(path).then(() => true, () => false);
const saveRun = (name) => {
  const workflow = Workflow.create({
    name,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "s", task: StepTask.modelMethod("m", "work") })],
    })],
  });
  return runInRootUnitOfWork(repoContext, { flush: undefined }, () =>
    repoContext.workflowRunRepo.save(workflow.id, WorkflowRun.create(workflow)));
};
const runs = async () =>
  (await repoContext.workflowRunRepo.findAllGlobal())
    .map(({ run }) => run.workflowName).sort();
`;
      const [a, b] = await Promise.all([
        run(
          fixture,
          `${helpers}
await acquireV3WriterLock(${datastore}, { ttlMs: 1_500, retakeLost: true });
${preamble(fixture, repoA)}
await saveRun("before");
await confirmV3Replicated(datastoreConfig.path);
if (${releases}) {
  // serve's own, which restores the copy after a retake; it never publishes here
  startV3ReplicationUpkeep(REPO_DIR, datastoreConfig, { probeIntervalMs: 60_000 });
}
const publisher = await serveRunPublisher(REPO_DIR, repoContext, datastoreConfig);
const fence = v3WriterFence(${datastore});
await saveRun("start");
Deno.writeTextFileSync(${file("committed")}, "");
// blocks the thread: a renewal would retake the released lease before the other machine has it
const idle = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(${file("taken")})) Atomics.wait(idle, 0, 0, 50);
if (${releases}) {
  await until(() => v3WriterFence(${datastore}) !== fence);
  await until(async () => (await runs().catch(() => [])).includes("other"));
} else {
  await until(() => !holdsCurrentV3WriterLease(${datastore}));
}
const outcome = await publisher.published()
  .then(() => "published", (error) => error.name);
console.log("OUTCOME " + JSON.stringify({ outcome, runs: await runs() }));
await Deno.writeTextFile(${file("answered")}, "");
Deno.exit(0);
`,
        ),
        run(
          fixture,
          `${helpers}
await until(() => there(${file("committed")}));
const lease = v3WriterLockHandle(${datastore});
await lease.forceRelease((await lease.inspect()).nonce);
${preamble(fixture, repoB)}
console.log("FOUND " + JSON.stringify(await runs()));
await saveRun("other");
await confirmV3Replicated(datastoreConfig.path);
if (${releases}) await closeV3Datastores();
await Deno.writeTextFile(${file("taken")}, "");
await until(() => there(${file("answered")}));
Deno.exit(0);
`,
        ),
      ]);
      const all = [a, b].map((r) => `${r.stdout}\n${r.stderr}`).join("\n");
      const answer = all.match(/^OUTCOME (.*)$/m)?.[1];
      assert(answer !== undefined, all);
      // the takeover never saw the start
      assertEquals(all.match(/^FOUND (.*)$/m)?.[1], '["before"]', all);
      assertEquals(JSON.parse(answer).outcome, "WriterFencedError", all);
    },
  );
}
