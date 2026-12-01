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
import { basename, dirname, join } from "@std/path";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createWorkflowRunId } from "../src/domain/workflows/workflow_id.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import {
  BULK_SCAN_SHARE,
  withScanPermit,
} from "../src/infrastructure/persistence/scan_permits.ts";
import {
  MAX_RECORD_CHECKS,
  SUSPENDED_RUNS_REVALIDATE_MS,
} from "../src/infrastructure/persistence/suspended_run_cache.ts";
import {
  appendRunIndexLines,
  compactRunIndex,
  dropRunIndexEntries,
  getIndexPath,
  markRunIndexesForRepair,
  readRunIndex,
} from "../src/infrastructure/persistence/workflow_run_index.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import "../src/domain/models/models.ts";
import { startProcessHost } from "./process_host.ts";

function workflowOf(): Workflow {
  return Workflow.create({
    name: `followed-${crypto.randomUUID()}`,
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

interface Work {
  listings: number;
  indexReads: number;
  recordReads: number;
}

async function workOf(fn: () => Promise<unknown>): Promise<Work> {
  const work: Work = { listings: 0, indexReads: 0, recordReads: 0 };
  const { readDir, readFile, readTextFile } = Deno;
  Deno.readDir = (...args: Parameters<typeof readDir>) => {
    work.listings++;
    return readDir(...args);
  };
  Deno.readFile = (...args: Parameters<typeof readFile>) => {
    work.indexReads++;
    return readFile(...args);
  };
  Deno.readTextFile = (...args: Parameters<typeof readTextFile>) => {
    if (basename(String(args[0])).endsWith(".yaml")) work.recordReads++;
    return readTextFile(...args);
  };
  try {
    await fn();
  } finally {
    Object.assign(Deno, { readDir, readFile, readTextFile });
  }
  return work;
}

async function withCheckout(
  layout: "beside" | "elsewhere",
  fn: (checkout: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-suspended-runs-" });
  try {
    await fn(open(dir, layout));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function open(dir: string, layout: "beside" | "elsewhere") {
  const base = layout === "elsewhere"
    ? join(dir, "datastore", "workflow-runs")
    : undefined;
  const workflow = workflowOf();
  // ahead of the file times, so a stat taken after a write is not racy
  const clock = { aheadMs: 60_000 };
  const reader = new YamlWorkflowRunRepository(
    dir,
    undefined,
    base,
    undefined,
    () => Date.now() + clock.aheadMs,
  );
  const writer = new YamlWorkflowRunRepository(dir, undefined, base);
  const done = new Map<string, PromiseWithResolvers<void>>();
  type Request = { id: string; run: WorkflowRun };
  type Reply = { id: string; error?: unknown };
  const other = startProcessHost<Request, Reply>(
    "run-writer",
    (post) => ({ id, run }) => {
      writer.save(workflow.id, run).then(
        () => post({ id }),
        (error) => post({ id, error }),
      );
    },
    ({ id, error }) =>
      error ? done.get(id)!.reject(error) : done.get(id)!.resolve(),
  );
  let moves = 0;
  return {
    dir,
    workflow,
    clock,
    // two writes within one clock tick leave the directory's mtime as it was
    async moveRecordsDir(): Promise<void> {
      const at = new Date(Date.now() - 3_600_000 + 1_000 * moves++);
      const runsDir = dirname(
        reader.getPath(workflow.id, createWorkflowRunId(crypto.randomUUID())),
      );
      await Deno.utime(runsDir, at, at);
    },
    reader,
    writer,
    indexDir: join(dir, ".swamp", "workflow-runs", workflow.id),
    async save(run: WorkflowRun): Promise<WorkflowRun> {
      const id = crypto.randomUUID();
      done.set(id, Promise.withResolvers());
      other.postMessage({ id, run });
      await done.get(id)!.promise;
      return run;
    },
    async suspended(): Promise<string[]> {
      return (await reader.findSummariesByStatus(workflow.id, "suspended"))
        .map((s) => s.id).sort();
    },
    recordKey: (run: WorkflowRun) =>
      `workflow-runs/${workflow.id}/workflow-run-${run.id}.yaml`,
  };
}

function started(workflow: Workflow): WorkflowRun {
  const run = WorkflowRun.create(workflow);
  run.start();
  return run;
}

function suspendedRun(workflow: Workflow): WorkflowRun {
  const run = started(workflow);
  run.suspend();
  return run;
}

for (const layout of ["beside", "elsewhere"] as const) {
  Deno.test(`suspended runs (${layout}): an idle pass reads no directory, index or record, and a save costs its own line`, async () => {
    await withCheckout(layout, async (c) => {
      const run = await c.save(suspendedRun(c.workflow));
      assertEquals(await c.suspended(), [run.id]);
      assertEquals(
        await workOf(async () => {
          assertEquals(await c.suspended(), [run.id]);
        }),
        { listings: 0, indexReads: 0, recordReads: 0 },
      );

      const ended = suspendedRun(c.workflow);
      await c.save(ended);
      ended.resumeFromSuspended({ pid: 1 });
      ended.complete();
      await c.save(ended);
      await c.moveRecordsDir();
      assertEquals(
        await workOf(async () => {
          assertEquals(await c.suspended(), [run.id]);
        }),
        {
          listings: layout === "beside" ? 0 : 1,
          indexReads: 0,
          recordReads: 0,
        },
      );
    });
  });

  Deno.test(`suspended runs (${layout}): follows another process through a suspend, a resume, a compaction, a pull and a parked index`, async () => {
    await withCheckout(layout, async (c) => {
      const first = await c.save(suspendedRun(c.workflow));
      assertEquals(await c.suspended(), [first.id]);

      const second = await c.save(started(c.workflow));
      assertEquals(await c.suspended(), [first.id]);
      second.suspend();
      await c.save(second);
      assertEquals(await c.suspended(), [first.id, second.id].sort());

      first.resumeFromSuspended({ pid: 1 });
      await c.save(first);
      assertEquals(await c.suspended(), [second.id]);

      await compactRunIndex(c.indexDir);
      const third = await c.save(suspendedRun(c.workflow));
      assertEquals(await c.suspended(), [second.id, third.id].sort());

      await dropRunIndexEntries(c.dir, [c.recordKey(third)]);
      assertEquals(await c.suspended(), [second.id, third.id].sort());

      await markRunIndexesForRepair(c.dir);
      assertEquals(await c.suspended(), [second.id, third.id].sort());

      await Deno.writeTextFile(getIndexPath(c.indexDir), '{"id":"torn\n', {
        append: true,
      });
      assertEquals(await c.suspended(), [second.id, third.id].sort());

      await c.writer.deleteAllByWorkflowId(c.workflow.id);
      assertEquals(await c.suspended(), []);
    });
  });

  Deno.test(`suspended runs (${layout}): a suspended run whose line says running is found and its line corrected`, async () => {
    await withCheckout(layout, async (c) => {
      const run = await c.save(started(c.workflow));
      const stale = (await readRunIndex(c.indexDir))!.entries[run.id];
      assertEquals(await c.suspended(), []);
      run.suspend();
      await c.save(run);
      await appendRunIndexLines(c.indexDir, [{ id: run.id, entry: stale }], {
        create: false,
      });

      assertEquals(await c.suspended(), []);
      assertEquals(await c.suspended(), [run.id]);
      assertEquals(
        (await readRunIndex(c.indexDir))!.entries[run.id].status,
        "suspended",
      );
    });
  });
}

Deno.test("suspended runs: many stale lines are corrected with one whole read of the index", async () => {
  await withCheckout("beside", async (c) => {
    const runs: WorkflowRun[] = [];
    for (let i = 0; i < 10; i++) runs.push(await c.save(started(c.workflow)));
    const stale = (await readRunIndex(c.indexDir))!.entries;
    for (const run of runs) {
      run.suspend();
      await c.save(run);
    }
    await appendRunIndexLines(
      c.indexDir,
      runs.map((run) => ({ id: run.id, entry: stale[run.id] })),
      { create: false },
    );
    assertEquals(await c.suspended(), []);
    assertEquals(await c.suspended(), []);
    const expected = runs.map((run) => run.id as string).sort();
    const work = await workOf(async () => {
      assertEquals(await c.suspended(), expected);
    });
    assertEquals(work.indexReads, 1);
  });
});

type Checkout = ReturnType<typeof open>;

/** more unchecked interrupted runs than one pass reads, then one stale line */
async function saveBacklog(c: Checkout): Promise<WorkflowRun> {
  for (let i = 0; i < MAX_RECORD_CHECKS + 6; i++) {
    const run = started(c.workflow);
    run.interrupt("test");
    await c.save(run);
  }
  const run = await c.save(started(c.workflow));
  const entry = (await readRunIndex(c.indexDir))!.entries[run.id];
  run.suspend();
  await c.save(run);
  await appendRunIndexLines(c.indexDir, [{ id: run.id, entry }], {
    create: false,
  });
  return run;
}

async function withRecordStats(
  around: (stat: () => Promise<Deno.FileInfo>) => Promise<Deno.FileInfo>,
  fn: () => Promise<unknown>,
): Promise<void> {
  const { stat } = Deno;
  Deno.stat = (path) =>
    basename(String(path)).endsWith(".yaml")
      ? around(() => stat(path))
      : stat(path);
  try {
    await fn();
  } finally {
    Deno.stat = stat;
  }
}

Deno.test("suspended runs: a stale line is found on the third pass behind a backlog of interrupted runs", async () => {
  await withCheckout("beside", async (c) => {
    const run = await saveBacklog(c);
    assertEquals(await c.suspended(), []);
    assertEquals(await c.suspended(), []);
    assertEquals(await c.suspended(), [run.id]);
  });
});

Deno.test("suspended runs: a repair with a backlog half checked finds the stale line, and the passes after it read no record", async () => {
  await withCheckout("beside", async (c) => {
    const run = await saveBacklog(c);
    assertEquals(await c.suspended(), []);
    assertEquals(await c.suspended(), []);
    await Deno.writeTextFile(getIndexPath(c.indexDir), '{"id":"torn\n', {
      append: true,
    });
    assertEquals(await c.suspended(), [run.id]);
    const work = await workOf(async () => {
      for (let i = 0; i < 4; i++) assertEquals(await c.suspended(), [run.id]);
    });
    assertEquals(work.recordReads, 0);
  });
});

Deno.test("suspended runs: a pass stats records under the bulk share of the scan permits", async () => {
  await withCheckout("beside", async (c) => {
    await saveBacklog(c);
    await c.suspended();
    let open = 0;
    let peak = 0;
    await withRecordStats(async (stat) => {
      peak = Math.max(peak, ++open);
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return await stat();
      } finally {
        open--;
      }
    }, () => c.suspended());
    assert(peak > 1 && peak <= BULK_SCAN_SHARE, `${peak} open at once`);
  });
});

Deno.test("suspended runs: a pass aborted while its stats wait for a permit rejects with the reason and stats no more", async () => {
  await withCheckout("beside", async (c) => {
    const run = await saveBacklog(c);
    await c.suspended();
    const release = Promise.withResolvers<void>();
    const held = Array.from(
      { length: BULK_SCAN_SHARE - 1 },
      () => withScanPermit("bulk", () => release.promise),
    );
    try {
      const abort = new AbortController();
      let stats = 0;
      await withRecordStats((stat) => {
        stats++;
        abort.abort(new DOMException("stopping", "AbortError"));
        return stat();
      }, () =>
        assertRejects(
          () =>
            c.reader.findSummariesByStatus(
              c.workflow.id,
              "suspended",
              abort.signal,
            ),
          DOMException,
          "stopping",
        ));
      assertEquals(stats, 1);
    } finally {
      release.resolve();
      await Promise.all(held);
    }
    await c.suspended();
    assertEquals(await c.suspended(), [run.id]);
  });
});

Deno.test({
  name:
    "suspended runs: lines that cannot be written are tried again after the next whole read",
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withCheckout("beside", async (c) => {
      const run = await c.save(started(c.workflow));
      const entry = (await readRunIndex(c.indexDir))!.entries[run.id];
      run.suspend();
      await c.save(run);
      await appendRunIndexLines(c.indexDir, [{ id: run.id, entry }], {
        create: false,
      });
      const path = getIndexPath(c.indexDir);
      await Deno.chmod(path, 0o444);
      for (let i = 0; i < 4; i++) assertEquals(await c.suspended(), []);
      await Deno.chmod(path, 0o644);
      c.clock.aheadMs += SUSPENDED_RUNS_REVALIDATE_MS;
      await c.suspended();
      await c.suspended();
      assertEquals(await c.suspended(), [run.id]);
    });
  },
});

Deno.test("suspended runs: a record with no line is found at once where records are kept elsewhere, and once the interval has passed beside the index", async () => {
  for (const layout of ["beside", "elsewhere"] as const) {
    await withCheckout(layout, async (c) => {
      const run = await c.save(suspendedRun(c.workflow));
      assertEquals(await c.suspended(), [run.id]);
      assertEquals(await c.suspended(), [run.id]);
      const copy = crypto.randomUUID();
      const record = c.reader.getPath(c.workflow.id, run.id);
      await Deno.writeTextFile(
        record.replace(run.id, copy),
        (await Deno.readTextFile(record)).replaceAll(run.id, copy),
      );
      await c.moveRecordsDir();
      const both = [run.id as string, copy].sort();
      assertEquals(
        await c.suspended(),
        layout === "beside" ? [run.id] : both,
      );
      c.clock.aheadMs += SUSPENDED_RUNS_REVALIDATE_MS;
      assertEquals(await c.suspended(), both);
    });
  }
});
