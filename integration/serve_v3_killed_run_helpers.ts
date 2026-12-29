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
import { exists } from "@std/fs";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import {
  readPresence,
  replicationPathsFor,
} from "../src/infrastructure/datastore_v3/litestream/replication_files.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  type ReplicationEnv,
  SIDECAR_TESTS_IGNORED,
  stopSidecarsAtTeardown,
  TEST_TIMINGS,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";
import { onThisHost } from "./killed_writer_host.ts";

export const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));

export function src(path: string): string {
  return JSON.stringify(toFileUrl(join(REPO_ROOT, ...path.split("/"))).href);
}

// a value kept as it is, which shows that a search finds what is stored, and
// two that must not be: one from a vault and one a method mints
export const PLAIN = "-plain-7c1f0e";
export const STORED = "stored-secret-93ab51d2";
export const MINTED = "minted-secret-40e7c6fb";

export interface Fixture {
  readonly env: ReplicationEnv;
  readonly repoA: string;
  readonly repoB: string;
  /** what each step did outside the datastore, one line per execution */
  readonly effects: string;
  /** the datastore is a plain folder: no replica, no publish */
  readonly unreplicated?: true;
}

export function preamble({ env }: Fixture, repoDir: string): string {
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

export async function run(
  { env, unreplicated }: Fixture,
  text: string,
): Promise<{ signal: Deno.Signal | null; stdout: string; stderr: string }> {
  const process = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    cwd: REPO_ROOT,
    env: unreplicated ? { [V3_REPLICA_ENV]: "" } : {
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

export type Shape = "sequence" | "beside" | "nested" | "secrets";

/**
 * a workflow whose steps append their name to the effects file; `at` is
 * JavaScript run as each step begins, with its `name` and the helper `die`
 */
export function workload(fixture: Fixture, shape: Shape, at: string): string {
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

export function execution(): string {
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

export async function serveRun(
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
export async function serveContinuation(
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

export type Steps = Record<string, string>;

/** each run as a serve taking over on another machine settles it, by workflow */
export async function takeOver(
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

export async function initCheckout(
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

export async function stopSidecars(fixture: Fixture): Promise<void> {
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

export async function effectsOf(
  { effects }: Fixture,
): Promise<{ name: string; at: number }[]> {
  return (await Deno.readTextFile(effects)).trim().split("\n").map((line) => {
    const [name, at] = line.split(" ");
    return { name, at: Number(at) };
  });
}

export function replicated(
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

export function assertKilled(
  result: { signal: Deno.Signal | null; stdout: string; stderr: string },
): void {
  assertEquals(result.signal, "SIGKILL", `${result.stdout}\n${result.stderr}`);
}
