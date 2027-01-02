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
import { assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { RetentionPolicy } from "../src/domain/retention/retention_policy.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ControlPlaneRetentionWatermarkRepository } from "../src/infrastructure/persistence/control_plane_retention_watermark_repository.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { consumeStream } from "../src/libswamp/stream.ts";
import {
  createRunGcDeps,
  runGc,
  type RunGcData,
  runGcInputFromPolicy,
  runGcPreview,
} from "../src/libswamp/data/run_gc.ts";
import { runRepoRetention } from "../src/libswamp/retention/run.ts";
import { mayDeclareRunOverrides } from "../src/libswamp/retention/run_overrides.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { noteRetentionCandidate } from "../src/cli/retention_candidate.ts";
import { runRetentionAtCommandEnd } from "../src/cli/retention_teardown.ts";
import {
  DAY_MS,
  fixtureWorkflow,
  pathExists,
  saveAgedRun,
} from "../src/libswamp/retention/retention_fixture_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { getLogger } from "@logtape/logtape";

await initializeLogging({});

const AGES_IN_DAYS = [3, 10, 20, 40] as const;

interface Fixture {
  repoDir: string;
  runs: YamlWorkflowRunRepository;
  workflows: YamlWorkflowRepository;
  target: Workflow;
  other: Workflow;
  targetRuns: Map<number, string>;
  otherRuns: Map<number, string>;
}

async function withFixture(fn: (fixture: Fixture) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-run-retention-" });
  try {
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    const homeDir = join(dir, "home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const workflows = new YamlWorkflowRepository(repoDir);
    const target = Workflow.fromData({
      ...fixtureWorkflow("reconciler").toData(),
      garbageCollection: "14d",
    });
    const other = fixtureWorkflow("deploy");
    await workflows.save(target);
    await workflows.save(other);
    const runs = new YamlWorkflowRunRepository(repoDir);
    const targetRuns = new Map<number, string>();
    const otherRuns = new Map<number, string>();
    for (const days of AGES_IN_DAYS) {
      targetRuns.set(
        days,
        (await saveAgedRun(runs, target, "succeeded", days * DAY_MS)).runId,
      );
      otherRuns.set(
        days,
        (await saveAgedRun(runs, other, "succeeded", days * DAY_MS)).runId,
      );
    }
    targetRuns.set(
      -1,
      (await saveAgedRun(runs, target, "running", 40 * DAY_MS)).runId,
    );
    await fn({
      repoDir,
      runs,
      workflows,
      target,
      other,
      targetRuns,
      otherRuns,
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function remaining(
  runs: YamlWorkflowRunRepository,
  ids: Map<number, string>,
): Promise<number[]> {
  const present = await runs.listRunIds();
  return [...ids].filter(([, id]) => present.has(id)).map(([days]) => days)
    .sort((a, b) => a - b);
}

async function collect(
  fixture: Fixture,
  input: Parameters<typeof runGc>[2],
): Promise<RunGcData> {
  const ctx = createLibSwampContext({ logger: getLogger(["test"]) });
  const deps = createRunGcDeps(
    fixture.repoDir,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fixture.workflows,
  );
  let data: RunGcData | undefined;
  await consumeStream(runGc(ctx, deps, input), {
    collecting: () => {},
    completed: (e) => {
      data = e.data;
    },
    error: (e) => {
      throw new Error(e.error.message);
    },
  });
  return data!;
}

Deno.test("run gc: a workflow's 14d override applies to it alone under a 30d repository default", async () => {
  await withFixture(async (fixture) => {
    const input = runGcInputFromPolicy(false, { workflowRuns: "30d" });
    const result = await collect(fixture, input);

    assertEquals(result.workflowRunsDeleted, 3);
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
    ]);
    assertEquals(await remaining(fixture.runs, fixture.otherRuns), [3, 10, 20]);
  });
});

Deno.test("run gc --workflow: the preview and the collection touch only the target's eligible runs", async () => {
  await withFixture(async (fixture) => {
    const ctx = createLibSwampContext({ logger: getLogger(["test"]) });
    const scoped = {
      ...runGcInputFromPolicy(true, { workflowRuns: "30d" }),
      workflow: { id: fixture.target.id, name: fixture.target.name },
    };
    const deps = createRunGcDeps(
      fixture.repoDir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fixture.workflows,
    );
    const preview = await runGcPreview(ctx, deps, scoped);
    assertEquals(preview.workflowRunsToDelete, 2);
    assertEquals(preview.workflow, "reconciler");
    assertEquals((await fixture.runs.listRunIds()).size, 9);

    const result = await collect(fixture, { ...scoped, dryRun: false });
    assertEquals(result.workflowRunsDeleted, 2);
    assertEquals(result.outputsDeleted, 0);
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
    ]);
    assertEquals(
      await remaining(fixture.runs, fixture.otherRuns),
      [3, 10, 20, 40],
    );
  });
});

Deno.test("run gc --older-than: a one-off retention applies to every workflow, overrides included", async () => {
  await withFixture(async (fixture) => {
    await collect(
      fixture,
      runGcInputFromPolicy(false, { workflowRuns: "30d" }, 5),
    );
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [-1, 3]);
    assertEquals(await remaining(fixture.runs, fixture.otherRuns), [3]);
  });
});

Deno.test("automatic pass: honours the override, records its cutoff, and with only overrides collects only that workflow", async () => {
  await withFixture(async (fixture) => {
    const watermarks = new ControlPlaneRetentionWatermarkRepository(
      new FileSystemControlPlaneStore(join(fixture.repoDir, "..", "control")),
    );
    const deps = {
      repoDir: fixture.repoDir,
      workflowRepo: fixture.workflows,
      watermarks,
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    };

    const onlyOverrides = await runRepoRetention(deps, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        versionLimits: false,
      }),
    });
    assertEquals(onlyOverrides.kinds.map((k) => k.kind), ["workflowRuns"]);
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
    ]);
    assertEquals(
      await remaining(fixture.runs, fixture.otherRuns),
      [3, 10, 20, 40],
    );
    assertEquals(await watermarks.get("workflowRuns"), null);

    await runRepoRetention(deps, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        workflowRuns: "30d",
        versionLimits: false,
      }),
    });
    assertEquals(await remaining(fixture.runs, fixture.otherRuns), [3, 10, 20]);
    const watermark = await watermarks.get("workflowRuns");
    const own = watermark?.workflowCutoffs?.[fixture.target.id.toLowerCase()];
    const ownAgeDays = (Date.parse(watermark!.lastPassAt) - Date.parse(own!)) /
      DAY_MS;
    assertEquals(Math.round(ownAgeDays), 14);
  });
});

Deno.test("automatic pass: an override on a pulled extension's workflow is not applied", async () => {
  await withFixture(async (fixture) => {
    const extensionOnly = {
      ...fixture.workflows,
      findById: fixture.workflows.findById.bind(fixture.workflows),
      findByName: fixture.workflows.findByName.bind(fixture.workflows),
      findAll: fixture.workflows.findAll.bind(fixture.workflows),
      save: fixture.workflows.save.bind(fixture.workflows),
      create: fixture.workflows.create.bind(fixture.workflows),
      delete: fixture.workflows.delete.bind(fixture.workflows),
      nextId: fixture.workflows.nextId.bind(fixture.workflows),
      getPath: fixture.workflows.getPath.bind(fixture.workflows),
      scanOwned: () =>
        Promise.resolve({ workflows: [fixture.other], unreadable: [] }),
    };
    await runRepoRetention({
      repoDir: fixture.repoDir,
      workflowRepo: extensionOnly,
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    }, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        workflowRuns: "30d",
        versionLimits: false,
      }),
    });
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
      20,
    ]);
  });
});

function withUnreadable(
  workflows: YamlWorkflowRepository,
  unreadable: { path: string; id?: string }[],
): YamlWorkflowRepository {
  return Object.assign(Object.create(workflows), {
    scanOwned: async () => ({
      workflows: await workflows.findAll(),
      unreadable,
    }),
  });
}

Deno.test("automatic pass: a definition it cannot attribute skips runs this pass, other kinds still run", async () => {
  await withFixture(async (fixture) => {
    const policy = RetentionPolicy.fromConfig({
      automatic: true,
      workflowRuns: "30d",
      audit: "30d",
      versionLimits: false,
    });
    const deps = {
      repoDir: fixture.repoDir,
      workflowRepo: withUnreadable(fixture.workflows, [
        { path: "workflows/workflow-garbled.yaml" },
      ]),
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    };

    const implicit = await runRepoRetention(deps, { policy });
    assertEquals(implicit.kinds.some((k) => k.kind === "workflowRuns"), false);
    assertEquals(implicit.kinds.some((k) => k.kind === "audit"), true);

    const explicit = await runRepoRetention(deps, {
      policy,
      kinds: ["workflowRuns", "audit"],
    });
    assertEquals(explicit.kinds.map((k) => k.kind), ["audit"]);
    assertEquals(
      await remaining(fixture.runs, fixture.otherRuns),
      [3, 10, 20, 40],
    );
  });
});

Deno.test("automatic pass: a definition it cannot read but can attribute keeps all of that workflow's runs", async () => {
  await withFixture(async (fixture) => {
    await runRepoRetention({
      repoDir: fixture.repoDir,
      workflowRepo: withUnreadable(fixture.workflows, [
        { path: "workflows/workflow-deploy.yaml", id: fixture.other.id },
      ]),
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    }, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        workflowRuns: "30d",
        versionLimits: false,
      }),
    });
    assertEquals(
      await remaining(fixture.runs, fixture.otherRuns),
      [3, 10, 20, 40],
    );
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
    ]);
  });
});

Deno.test("automatic pass: given kinds without runs, a declared override adds the runs kind", async () => {
  await withFixture(async (fixture) => {
    const result = await runRepoRetention({
      repoDir: fixture.repoDir,
      workflowRepo: fixture.workflows,
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    }, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        audit: "30d",
        versionLimits: false,
      }),
      kinds: ["audit"],
    });
    assertEquals(result.kinds.map((k) => k.kind), ["workflowRuns", "audit"]);
    assertEquals(await remaining(fixture.runs, fixture.targetRuns), [
      -1,
      3,
      10,
    ]);
  });
});

async function setGarbageCollection(
  repoDir: string,
  garbageCollection: Record<string, unknown>,
): Promise<void> {
  const markers = new RepoMarkerRepository();
  const repoPath = RepoPath.create(repoDir);
  const marker = await markers.read(repoPath);
  await markers.write(repoPath, { ...marker!, garbageCollection });
}

Deno.test("automatic pass: a broken workflow file that never names garbageCollection changes nothing", async () => {
  await withFixture(async (fixture) => {
    const workflowsDir = dirname(fixture.workflows.getPath(fixture.other.id));
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-broken.yaml"),
      `id: ${fixture.other.id}\nname: broken\njobs: oops\n`,
    );
    await runRepoRetention({
      repoDir: fixture.repoDir,
      workflowRepo: fixture.workflows,
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    }, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        workflowRuns: "30d",
        versionLimits: false,
      }),
    });
    assertEquals(await remaining(fixture.runs, fixture.otherRuns), [3, 10, 20]);
  });
});

Deno.test("automatic pass: a broken workflow file naming garbageCollection keeps its workflow's runs", async () => {
  await withFixture(async (fixture) => {
    const workflowsDir = dirname(fixture.workflows.getPath(fixture.other.id));
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-broken.yaml"),
      `id: ${fixture.other.id}\nname: broken\ngarbageCollection: 365d\njobs: oops\n`,
    );
    await runRepoRetention({
      repoDir: fixture.repoDir,
      workflowRepo: fixture.workflows,
      runBatch: <T>(fn: () => Promise<T>) => fn(),
    }, {
      policy: RetentionPolicy.fromConfig({
        automatic: true,
        workflowRuns: "30d",
        versionLimits: false,
      }),
    });
    assertEquals(
      await remaining(fixture.runs, fixture.otherRuns),
      [3, 10, 20, 40],
    );
  });
});

Deno.test("mayDeclareRunOverrides: true only when a workflow file names garbageCollection", async () => {
  await withFixture(async (fixture) => {
    assertEquals(await mayDeclareRunOverrides(fixture.repoDir), true);
    await fixture.workflows.save(
      Workflow.fromData({
        ...fixture.target.toData(),
        garbageCollection: undefined,
      }),
    );
    assertEquals(await mayDeclareRunOverrides(fixture.repoDir), false);
  });
});

Deno.test("runRetentionAtCommandEnd: with automatic on and no retention, a repo without overrides is never opened", async () => {
  await withFixture(async (fixture) => {
    await fixture.workflows.save(
      Workflow.fromData({
        ...fixture.target.toData(),
        garbageCollection: undefined,
      }),
    );
    await setGarbageCollection(fixture.repoDir, {
      automatic: true,
      versionLimits: false,
    });
    const gatePath = join(
      fixture.repoDir,
      ".swamp",
      "retention-last-attempt.json",
    );
    noteRetentionCandidate(fixture.repoDir);
    assertEquals(await runRetentionAtCommandEnd(), undefined);
    assertEquals(await pathExists(gatePath), false);
  });
});
