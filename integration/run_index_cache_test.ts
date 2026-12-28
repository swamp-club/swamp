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

import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { basename, dirname, join } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { trace } from "@opentelemetry/api";
import { waitFor } from "@swamp-club/swamp-testing";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../src/domain/workflows/workflow_id.ts";
import {
  compactRunIndex,
  getIndexPath,
  readRunIndex,
  RUNS_INDEX_REPAIR_FILENAME,
  withIndexQueue,
} from "../src/infrastructure/persistence/workflow_run_index.ts";
import { withCapturedSpans } from "../src/infrastructure/tracing/span_test_helpers.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createWorkflowApprovalsDeps,
  workflowApprovals,
} from "../src/libswamp/workflows/approvals.ts";
import {
  workflowRunSearch,
  type WorkflowRunSearchDeps,
  type WorkflowRunSearchEvent,
  type WorkflowRunSearchInput,
} from "../src/libswamp/workflows/run_search.ts";
import {
  workflowRunSummary,
  type WorkflowRunSummaryData,
  type WorkflowRunSummaryEvent,
} from "../src/libswamp/workflows/run_summary.ts";
import type { RunIndexSnapshot } from "../src/domain/workflows/run_index_snapshot.ts";
import { RunIndexWarmup } from "../src/serve/run_index_warmup.ts";
import { RUN_INDEX_CACHE_MAX_RUNS } from "../src/infrastructure/persistence/run_index_cache.ts";
import "../src/domain/models/models.ts";

async function withRepoDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-run-index-cache-" });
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

function workflowNamed(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

/**
 * its run index cache judges file times by a clock a minute ahead: settle sets
 * mtimes back, but Deno.utime moves ctimes to now, and a recent ctime is not
 * trusted; an aheadMs of 0 judges them as production does
 */
function processOn(dir: string, clock = { aheadMs: 60_000 }) {
  const workflowRepo = new YamlWorkflowRepository(dir);
  const runRepo = new YamlWorkflowRunRepository(
    dir,
    undefined,
    undefined,
    undefined,
    () => Date.now() + clock.aheadMs,
  );
  const deps: WorkflowRunSearchDeps = {
    findAllWorkflows: () => workflowRepo.findAllListings(),
    runIndexOf: (id) => runRepo.runIndexSnapshot(createWorkflowId(id)),
    runInputsOf: (workflowId, runId) =>
      runRepo.findPersistedInputs(
        createWorkflowId(workflowId),
        createWorkflowRunId(runId),
      ),
  };
  return {
    workflowRepo,
    runRepo,
    async search(input: WorkflowRunSearchInput) {
      for await (
        const event of workflowRunSearch(createLibSwampContext(), deps, input)
      ) {
        if (event.kind === "completed") {
          return event as Extract<
            WorkflowRunSearchEvent,
            { kind: "completed" }
          >;
        }
      }
      throw new Error("run search did not complete");
    },
    async summary(): Promise<WorkflowRunSummaryData> {
      for await (
        const event of workflowRunSummary(createLibSwampContext(), deps, {})
      ) {
        if (event.kind === "completed") {
          return (event as Extract<
            WorkflowRunSummaryEvent,
            { kind: "completed" }
          >).data;
        }
      }
      throw new Error("run summary did not complete");
    },
  };
}

async function settle(dir: string, workflow: Workflow) {
  const runsDir = join(dir, ".swamp", "workflow-runs", workflow.id);
  const when = new Date(Date.now() - 60_000);
  await Deno.utime(getIndexPath(runsDir), when, when);
  await Deno.utime(runsDir, when, when);
}

async function startRun(
  repo: YamlWorkflowRunRepository,
  workflow: Workflow,
): Promise<WorkflowRun> {
  const run = WorkflowRun.create(workflow);
  run.start();
  await repo.save(workflow.id, run);
  return run;
}

Deno.test("run index cache: the reader follows runs another process saves, updates and adds", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const reader = processOn(dir);
    const deploy = workflowNamed("deploy");
    const other = workflowNamed("other");
    await writer.workflowRepo.save(deploy);
    await writer.workflowRepo.save(other);
    const first = await startRun(writer.runRepo, deploy);
    await startRun(writer.runRepo, other);
    await settle(dir, deploy);
    await settle(dir, other);

    const before = await reader.search({ workflow: "deploy", limit: 20 });
    assertEquals(before.data.results.map((r) => r.runId), [first.id]);
    assertEquals(before.total, 1);
    assertEquals((await reader.summary()).totals.running, 2);

    first.interruptOrphaned("test", []);
    await writer.runRepo.save(deploy.id, first);
    assertEquals(
      (await reader.search({ workflow: "deploy" })).data.results[0].status,
      "interrupted",
    );
    await settle(dir, deploy);
    assertEquals((await reader.summary()).totals.failed, 1);

    const second = await startRun(writer.runRepo, deploy);
    const after = await reader.search({ workflow: "deploy", limit: 20 });
    assertEquals(after.total, 2);
    assertEquals(after.data.results[0].runId, second.id);
    assertEquals((await reader.summary()).totals.runs, 3);
  });
});

async function wholeIndexReads(fn: () => Promise<unknown>): Promise<number> {
  const { readFile } = Deno;
  let reads = 0;
  Deno.readFile = (...args: Parameters<typeof readFile>) => {
    if (basename(String(args[0])) === ".runs-index.json") reads++;
    return readFile(...args);
  };
  try {
    await fn();
  } finally {
    Deno.readFile = readFile;
  }
  return reads;
}

function shapeOf(snapshot: RunIndexSnapshot) {
  return snapshot.runs.map((run) => ({
    id: run.summary.id,
    status: run.summary.status,
    startMs: run.startMs,
  }));
}

Deno.test("run index cache: after another process appends, the reader applies only the new lines, and a compaction or a torn line reads whole, always as a fresh reader sees it", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const reader = processOn(dir);
    const deploy = workflowNamed("deploy");
    await writer.workflowRepo.save(deploy);
    const first = await startRun(writer.runRepo, deploy);
    await startRun(writer.runRepo, deploy);
    await settle(dir, deploy);
    const snapshot = () => reader.runRepo.runIndexSnapshot(deploy.id);
    const fresh = async () =>
      shapeOf(await processOn(dir).runRepo.runIndexSnapshot(deploy.id));
    await snapshot();

    await startRun(writer.runRepo, deploy);
    first.interruptOrphaned("test", []);
    await writer.runRepo.save(deploy.id, first);
    let followed: RunIndexSnapshot | undefined;
    assertEquals(
      await wholeIndexReads(async () => {
        followed = await snapshot();
      }),
      0,
    );
    assertEquals(followed!.size, 3);
    assertEquals(shapeOf(followed!), await fresh());

    assertStrictEquals(await snapshot(), followed);

    await compactRunIndex(join(dir, ".swamp", "workflow-runs", deploy.id));
    await startRun(writer.runRepo, deploy);
    assertEquals(await wholeIndexReads(snapshot), 1);
    assertEquals(shapeOf(await snapshot()), await fresh());

    await startRun(writer.runRepo, deploy);
    await Deno.writeTextFile(
      getIndexPath(join(dir, ".swamp", "workflow-runs", deploy.id)),
      "{not a line}\n",
      { append: true },
    );
    const afterTorn = await snapshot();
    assertEquals(afterTorn.size, 5);
    assertEquals(shapeOf(afterTorn), await fresh());
  });
});

Deno.test("run index cache: suspended lookups read no index when nothing changed, see another process suspend and resume, and find a hand-copied suspended record at once", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const readerClock = { aheadMs: 60_000 };
    const reader = processOn(dir, readerClock);
    const deploy = workflowNamed("deploy");
    await writer.workflowRepo.save(deploy);
    const gated = WorkflowRun.create(deploy);
    gated.start();
    gated.suspend();
    await writer.runRepo.save(deploy.id, gated);
    await startRun(writer.runRepo, deploy);
    await settle(dir, deploy);
    const suspended = async () =>
      (await reader.runRepo.findGlobalByStatus("suspended"))
        .map(({ run }) => run.id).sort();

    assertEquals(await suspended(), [gated.id]);
    assertEquals(await wholeIndexReads(suspended), 0);

    const second = WorkflowRun.create(deploy);
    second.start();
    second.suspend();
    await writer.runRepo.save(deploy.id, second);
    let found: string[] = [];
    assertEquals(
      await wholeIndexReads(async () => {
        found = await suspended();
      }),
      0,
    );
    assertEquals(found, [gated.id, second.id].sort());

    // a copy in the tick of the last save leaves the stamp unchanged, which
    // only the racy window of a real clock catches
    readerClock.aheadMs = 0;
    gated.resumeFromSuspended({ pid: 1 });
    await writer.runRepo.save(deploy.id, gated);
    assertEquals(await suspended(), [second.id]);

    const runsDir = join(dir, ".swamp", "workflow-runs", deploy.id);
    const copied = crypto.randomUUID();
    const text = await Deno.readTextFile(
      join(runsDir, `workflow-run-${second.id}.yaml`),
    );
    await Deno.writeTextFile(
      join(runsDir, `workflow-run-${copied}.yaml`),
      text.replaceAll(second.id, copied),
    );
    assertEquals(await suspended(), [second.id, copied].sort());
  });
});

Deno.test({
  name:
    "run index cache: a record edited in place is seen while the index cannot be repaired",
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withRepoDir(async (dir) => {
      const writer = processOn(dir);
      const reader = processOn(dir);
      const deploy = workflowNamed("deploy");
      await writer.workflowRepo.save(deploy);
      const edited = await startRun(writer.runRepo, deploy);
      const other = await startRun(writer.runRepo, deploy);
      const runsDir = join(dir, ".swamp", "workflow-runs", deploy.id);
      // a record the index does not list, added where the reader cannot write
      // its repaired index
      const extra = crypto.randomUUID();
      const otherText = await Deno.readTextFile(
        join(runsDir, `workflow-run-${other.id}.yaml`),
      );
      await Deno.writeTextFile(
        join(runsDir, `workflow-run-${extra}.yaml`),
        otherText.replaceAll(other.id, extra),
      );
      await Deno.chmod(runsDir, 0o555);
      try {
        assertEquals(
          (await reader.search({ workflow: "deploy", limit: 20 })).total,
          3,
        );

        const path = join(runsDir, `workflow-run-${edited.id}.yaml`);
        const text = await Deno.readTextFile(path);
        await Deno.writeTextFile(
          path,
          text.replace("status: running", "status: failed"),
        );
        const found = await reader.search({
          workflow: "deploy",
          query: edited.id,
        });
        assertEquals(found.data.results[0].status, "failed");
      } finally {
        await Deno.chmod(runsDir, 0o755);
      }
    });
  },
});

Deno.test("run index cache: a full run id finds its run, and paging reports the total", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const reader = processOn(dir);
    const deploy = workflowNamed("deploy");
    await writer.workflowRepo.save(deploy);
    const runs: WorkflowRun[] = [];
    for (let i = 0; i < 5; i++) {
      runs.push(await startRun(writer.runRepo, deploy));
    }
    await settle(dir, deploy);

    const target = runs[2];
    const found = await reader.search({
      workflow: "deploy",
      query: target.id.toUpperCase(),
      limit: 1,
    });
    assertEquals(found.data.results.map((r) => r.runId), [target.id]);
    assertEquals(found.total, 1);

    const page = await reader.search({ offset: 1, limit: 2 });
    assertEquals(page.total, 5);
    assertEquals(page.data.results.length, 2);
  });
});

Deno.test("run index cache: deleting a workflow's runs empties its results", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const reader = processOn(dir);
    const deploy = workflowNamed("deploy");
    await writer.workflowRepo.save(deploy);
    await startRun(writer.runRepo, deploy);
    await settle(dir, deploy);
    assertEquals((await reader.search({})).total, 1);

    await writer.runRepo.deleteAllByWorkflowId(deploy.id);
    assertEquals((await reader.search({})).total, 0);
    assertEquals((await reader.summary()).totals.runs, 0);
  });
});

Deno.test("run index cache: renamed and deleted workflows are seen through the workflow listings", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const reader = processOn(dir);
    const deploy = workflowNamed("deploy");
    const doomed = workflowNamed("doomed");
    await writer.workflowRepo.save(deploy);
    await writer.workflowRepo.save(doomed);
    const oldRun = await startRun(writer.runRepo, deploy);
    await startRun(writer.runRepo, doomed);
    await settle(dir, deploy);
    await settle(dir, doomed);
    assertEquals((await reader.search({})).total, 2);

    const renamed = Workflow.fromData({ ...deploy.toData(), name: "shipped" });
    await writer.workflowRepo.delete(deploy.id, deploy.name);
    await writer.workflowRepo.save(renamed);
    const newRun = await startRun(writer.runRepo, renamed);
    assertEquals(
      (await reader.search({ workflow: "deploy" })).data.results.map((r) =>
        r.runId
      ),
      [oldRun.id],
    );
    assertEquals(
      (await reader.search({ workflows: ["shipped"] })).data.results.map((r) =>
        r.runId
      ),
      [newRun.id],
    );

    await writer.workflowRepo.delete(doomed.id, doomed.name);
    const remaining = await reader.search({});
    assertEquals(remaining.total, 2);
    assertEquals(
      remaining.data.results.every((r) => r.workflowId === deploy.id),
      true,
    );
  });
});

Deno.test("run index cache: the serve warm-up leaves each snapshot cached for the first request", async () => {
  await withRepoDir(async (dir) => {
    const writer = processOn(dir);
    const workflows = [workflowNamed("alpha"), workflowNamed("beta")];
    for (const workflow of workflows) {
      await writer.workflowRepo.save(workflow);
      await startRun(writer.runRepo, workflow);
      await settle(dir, workflow);
    }

    const serve = processOn(dir);
    const warmed = new Map<string, RunIndexSnapshot>();
    const warmup = new RunIndexWarmup({
      listWorkflowIds: async () =>
        (await serve.workflowRepo.findAllListings()).map((w) => w.id),
      countRunRecords: (id, signal) =>
        serve.runRepo.countRunRecords(createWorkflowId(id), signal),
      maxRuns: RUN_INDEX_CACHE_MAX_RUNS,
      directRuns: {
        refresh: () => Promise.resolve(),
        stop: () => {},
        settled: () => Promise.resolve(),
      },
      warm: async (id) => {
        warmed.set(
          id,
          await serve.runRepo.runIndexSnapshot(createWorkflowId(id)),
        );
      },
    });
    warmup.start();
    const during = await serve.search({});
    // waited on, not disposed: a stopped warm-up lets go of the load in flight
    // rather than waiting for it
    await warmup.finished();

    assertEquals(during.total, 2);
    assertEquals(warmed.size, 2);
    for (const workflow of workflows) {
      assertStrictEquals(
        await serve.runRepo.runIndexSnapshot(workflow.id),
        warmed.get(workflow.id),
      );
    }
  });
});

for (
  const scenario of ["queued", "rebuilding", "writer", "recent-stamp"] as const
) {
  Deno.test(`run index repair: concurrent search, summary, two approvals and two running-run scans, ${scenario} (swamp-club#3857)`, async () => {
    await withRepoDir(async (dir) => {
      const workflowRepo = new YamlWorkflowRepository(dir);
      const startedAt = Date.now();
      const runRepo = new YamlWorkflowRunRepository(
        dir,
        undefined,
        undefined,
        undefined,
        // stopped, so the records' stamps stay recent however slow the host is
        scenario === "recent-stamp"
          ? () => startedAt
          : () => Date.now() + 60_000,
      );
      const workflow = workflowNamed(`cohort-${crypto.randomUUID()}`);
      await workflowRepo.save(workflow);
      const runs: WorkflowRun[] = [];
      for (let i = 0; i < 4; i++) runs.push(await startRun(runRepo, workflow));
      const runsDir = join(dir, ".swamp", "workflow-runs", workflow.id);
      const indexPath = getIndexPath(runsDir);
      const parkedPath = join(runsDir, RUNS_INDEX_REPAIR_FILENAME);
      const changedPath = runRepo.getPath(workflow.id, runs[0].id);
      await Deno.remove(indexPath);
      const deps = {
        findAllWorkflows: () => workflowRepo.findAllListings(),
        runIndexOf: (id: string) =>
          runRepo.runIndexSnapshot(createWorkflowId(id)),
        runInputsOf: (workflowId: string, runId: string) =>
          runRepo.findPersistedInputs(
            createWorkflowId(workflowId),
            createWorkflowRunId(runId),
          ),
      };
      const approvalDeps = createWorkflowApprovalsDeps(workflowRepo, runRepo);
      const ctx = createLibSwampContext();
      const release = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const held = scenario === "queued"
        ? withIndexQueue(runsDir, () => release.promise)
        : Promise.resolve();
      const originalRead = Deno.readTextFile;
      const originalReadFile = Deno.readFile;
      const originalStat = Deno.stat;
      const originalRename = Deno.rename;
      const statsBySpan = new Map<string, number>();
      let indexReads = 0;
      let blocked = false;
      let writerApplied = false;
      const isRecord = (path: string | URL) =>
        dirname(String(path)) === runsDir &&
        /^workflow-run-.*\.yaml$/.test(basename(String(path)));
      Deno.readTextFile = async (...args: Parameters<typeof originalRead>) => {
        if (scenario !== "queued" && isRecord(args[0]) && !blocked) {
          blocked = true;
          entered.resolve();
          await release.promise;
        }
        return await originalRead(...args);
      };
      Deno.readFile = async (...args: Parameters<typeof originalReadFile>) => {
        try {
          return await originalReadFile(...args);
        } finally {
          // a reader's last file access before it joins a repair
          if (String(args[0]) === parkedPath) indexReads++;
        }
      };
      Deno.stat = async (...args: Parameters<typeof originalStat>) => {
        if (isRecord(args[0])) {
          const id = trace.getActiveSpan()?.spanContext().spanId ?? "none";
          statsBySpan.set(id, (statsBySpan.get(id) ?? 0) + 1);
        }
        return await originalStat(...args);
      };
      Deno.rename = async (...args: Parameters<typeof originalRename>) => {
        await originalRename(...args);
        if (
          scenario === "writer" && String(args[1]) === indexPath &&
          !writerApplied
        ) {
          writerApplied = true;
          // A foreign writer bypasses the process-local queue. Its index copy
          // has the same count and even the same contents, but the record moved.
          const staleIndex = await originalRead(indexPath);
          const record = parseYaml(await originalRead(changedPath)) as Record<
            string,
            unknown
          >;
          record.status = "interrupted";
          await Deno.writeTextFile(changedPath, stringifyYaml(record));
          const when = new Date("2030-01-01T00:00:00Z");
          await Deno.utime(changedPath, when, when);
          const temporary = join(runsDir, `.${crypto.randomUUID()}.tmp`);
          await Deno.writeTextFile(temporary, staleIndex);
          await originalRename(temporary, indexPath);
        }
      };
      const reading: Promise<unknown>[] = [];
      try {
        await withCapturedSpans(async (spans) => {
          const search = collect(workflowRunSearch(ctx, deps, {}));
          reading.push(search);
          if (scenario !== "queued") await entered.promise;
          const summary = collect(workflowRunSummary(ctx, deps, {}));
          // approvals share the snapshot's load; running-run scans validate
          // the index themselves, so each queues its own repair
          const approvals = [
            collect(workflowApprovals(ctx, approvalDeps)),
            collect(workflowApprovals(ctx, approvalDeps)),
          ];
          const scans = [
            runRepo.findGlobalByStatus("running"),
            runRepo.findGlobalByStatus("running"),
          ];
          reading.push(summary, ...approvals, ...scans);
          // One initial index read per uncached consumer, plus the repair's
          // read once its queue is acquired. A settled snapshot shares search,
          // summary and approvals; a recent one is loaded by each.
          const expectedReads = scenario === "queued"
            ? 3
            : scenario === "recent-stamp"
            ? 7
            : 4;
          await waitFor(
            () => Promise.resolve(indexReads >= expectedReads),
            "all readers to observe the invalid index",
          );
          release.resolve();
          await Promise.all(scans);
          const [searchEvents, summaryEvents, ...approvalEvents] = await Promise
            .all([search, summary, ...approvals]);
          const searched = searchEvents.find((e) => e.kind === "completed");
          const summarized = summaryEvents.find((e) => e.kind === "completed");
          assert(searched?.kind === "completed" && "total" in searched);
          assert(
            summarized?.kind === "completed" && "totals" in summarized.data,
          );
          assertEquals(searched.total, 4);
          assertEquals(summarized.data.totals.runs, 4);
          for (const events of approvalEvents) {
            const result = events.find((e) => e.kind === "completed");
            assert(result?.kind === "completed");
            assertEquals(result.data, { approvals: [], expired: [] });
          }
          const repairs = spans.filter((s) =>
            s.name === "swamp.workflow_runs.index.repair"
          );
          assertEquals(repairs.length, scenario === "queued" ? 1 : 2);
          assertEquals(
            spans.filter((s) => s.name === "swamp.workflow_runs.index.rebuild")
              .length,
            1,
          );
          const stats = repairs.map((s) =>
            statsBySpan.get(s.spanContext().spanId) ?? 0
          ).sort((a, b) => a - b);
          // On the real clock the rebuild's entries are still racy, so the
          // later repair reads each of its four records once.
          assertEquals(
            stats,
            scenario === "queued"
              ? [0]
              : scenario === "writer"
              ? [0, 7]
              : scenario === "recent-stamp"
              ? [0, 16]
              : [0, 4],
          );
          assertEquals(
            repairs.reduce(
              (sum, s) =>
                sum + Number(s.attributes["workflow_runs.records_read"]),
              0,
            ),
            scenario === "writer" ? 1 : scenario === "recent-stamp" ? 4 : 0,
          );
          if (scenario === "writer") {
            assert(writerApplied);
            assertEquals(
              (await readRunIndex(runsDir))!.entries[runs[0].id].status,
              "interrupted",
            );
          }
        });
      } finally {
        release.resolve();
        await held;
        await Promise.allSettled(reading);
        Deno.readTextFile = originalRead;
        Deno.readFile = originalReadFile;
        Deno.stat = originalStat;
        Deno.rename = originalRename;
      }
    });
  });
}
