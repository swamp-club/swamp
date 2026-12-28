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


import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import type { CommitLogUnitOfWork } from "../src/domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  AutoDefinitionChanges,
  recordKeyOf,
  RunChanges,
  RunStartChanges,
} from "../src/domain/datastore_v3/repository_changes.ts";
import {
  appendNowFrom,
  checkpointFrom,
} from "../src/infrastructure/datastore_v3/commit_log_unit_of_work.ts";
import { StepStart } from "../src/domain/workflows/step_start.ts";
import {
  initializeV3Datastore,
  openV3Datastore,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { runInUnitOfWork } from "../src/infrastructure/persistence/unit_of_work_scope.ts";
import { RUN_CHECKPOINT_INTERVAL_MS } from "../src/infrastructure/persistence/workflow_run_checkpointer.ts";

const RECORD_BYTES_PER_STEP = 4_500;
const RECORD_BASE_BYTES = 1_500;

const dir = await Deno.makeTempDir({ prefix: "swamp-v3-checkpoint-bench-" });
const datastorePath = join(dir, "datastore");
await initializeV3Datastore(datastorePath, "bench");
// compaction keeps the last day, so what a day frees is measured a day on
let daysOn = 0;
const handle = openV3Datastore({
  repoDir: join(dir, "repo"),
  datastorePath,
  writerFence: () => 1,
  clock: () => new Date(Date.now() + daysOn * 25 * 60 * 60 * 1000),
});
await handle.raiseWriterFence(1);
const engine = handle.engineFor(() => Promise.resolve(), () => {
  throw new Error("no run repository needed");
});

async function simulateRun(steps: number, checkpoint: boolean): Promise<void> {
  const workflowId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const run = new RunChanges(workflowId, runId);
  const recordKey = recordKeyOf([
    "workflow-runs",
    workflowId,
    `workflow-run-${runId}.yaml`,
  ]);
  await engine.runRoot({}, async () => {
    const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
    await runInUnitOfWork(unit, async () => {
      const save = async (kind: "run.create" | "run.update", size: number) => {
        // A real save stages a stream of the file it wrote, so the unit
        // elides a save superseded before it is read.
        const bytes = new Uint8Array(size).fill(size % 251);
        await unit.stageOps([
          run.write(kind, recordKey, () => ReadableStream.from([bytes])),
        ]);
        if (checkpoint) await checkpointFrom(unit);
      };
      await save("run.create", RECORD_BASE_BYTES);
      for (let step = 0; step < steps; step++) {
        const size = RECORD_BASE_BYTES + step * RECORD_BYTES_PER_STEP;
        await save("run.update", size);
        const id = crypto.randomUUID();
        await unit.stageOps([
          new AutoDefinitionChanges(id).write(
            recordKeyOf(["auto-definitions", `${id}.yaml`]),
            new Uint8Array(512).fill(step % 251),
          ),
        ]);
        await save("run.update", size + RECORD_BYTES_PER_STEP);
      }
    });
    await unit.commit();
  });
}

// WorkflowRunCheckpointer's pacing on a simulated clock; journal-ends also
// journals each step's end
type StartMode = "paced" | "whole-record" | "journal" | "journal-ends";

async function simulatePacedRun(
  steps: number,
  stepMs: number,
  mode: StartMode,
  onEnd: (key: string[]) => void = () => {},
): Promise<number> {
  const workflowId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const run = new RunChanges(workflowId, runId);
  const starts = new RunStartChanges(workflowId, runId);
  const recordKey = recordKeyOf([
    "workflow-runs",
    workflowId,
    `workflow-run-${runId}.yaml`,
  ]);
  const salted = (size: number) => {
    const bytes = new Uint8Array(size).fill(size % 251);
    bytes.set(new TextEncoder().encode(runId).subarray(0, size));
    return bytes;
  };
  // Random, as the outputs of a real step do not repeat.
  const stepEnd = (step: number) => {
    const bytes = crypto.getRandomValues(new Uint8Array(RECORD_BYTES_PER_STEP));
    bytes[0] = step % 251;
    return bytes;
  };
  const endKey = (startFile: string) => {
    const name = createHash("sha256").update(startFile).digest("hex");
    const key = ["workflow-runs", workflowId, "starts", runId, `${name}.yaml`];
    onEnd(key);
    return key;
  };
  let checkpoints = 0;
  await engine.runRoot({}, async () => {
    const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
    await runInUnitOfWork(unit, async () => {
      let lastStarted = Number.NEGATIVE_INFINITY;
      let trailingAt: number | undefined;
      const commit = async (at: number) => {
        lastStarted = at;
        checkpoints++;
        await checkpointFrom(unit);
      };
      const save = async (
        kind: "run.create" | "run.update",
        size: number,
        at: number,
        atOnce: boolean,
      ) => {
        if (trailingAt !== undefined && trailingAt <= at) {
          await commit(trailingAt);
          trailingAt = undefined;
        }
        // Salted per run: the chunk store keeps one copy of equal content.
        const bytes = new Uint8Array(size).fill(size % 251);
        bytes.set(new TextEncoder().encode(runId).subarray(0, size));
        await unit.stageOps([
          run.write(kind, recordKey, () => ReadableStream.from([bytes])),
        ]);
        if (atOnce || at - lastStarted >= RUN_CHECKPOINT_INTERVAL_MS) {
          trailingAt = undefined;
          await commit(at);
        } else {
          trailingAt ??= lastStarted + RUN_CHECKPOINT_INTERVAL_MS;
        }
      };
      let now = 0;
      await save("run.create", RECORD_BASE_BYTES, now, false);
      if (mode === "journal") {
        // the run's move into running commits its own record, once
        await appendNowFrom(unit, [
          run.write("run.update", recordKey, salted(RECORD_BASE_BYTES)),
        ]);
      }
      for (let step = 0; step < steps; step++) {
        const size = RECORD_BASE_BYTES + step * RECORD_BYTES_PER_STEP;
        await save("run.update", size, now, mode === "whole-record");
        if (mode === "journal" || mode === "journal-ends") {
          const start = StepStart.create({
            workflowId,
            runId,
            jobName: "main",
            stepName: `step-${step}`,
            startedAt: now,
          });
          await appendNowFrom(unit, [
            starts.write(
              recordKeyOf([
                "workflow-runs",
                workflowId,
                "starts",
                runId,
                start.fileName,
              ]),
              new TextEncoder().encode(start.toYaml()),
            ),
            ...(mode === "journal-ends" && step > 0
              ? [starts.write(recordKeyOf(endKey(start.fileName)), stepEnd(step),
              )]
              : []),
          ]);
        }
        const id = crypto.randomUUID();
        await unit.stageOps([
          new AutoDefinitionChanges(id).write(
            recordKeyOf(["auto-definitions", `${id}.yaml`]),
            new Uint8Array(512).fill(step % 251),
          ),
        ]);
        now += stepMs;
        await save("run.update", size + RECORD_BYTES_PER_STEP, now, false);
      }
      await save(
        "run.update",
        RECORD_BASE_BYTES + steps * RECORD_BYTES_PER_STEP,
        now,
        true,
      );
    });
    await unit.commit();
  });
  return checkpoints;
}

async function bytesUnder(path: string): Promise<number> {
  let total = 0;
  for await (const entry of Deno.readDir(path)) {
    const child = join(path, entry.name);
    if (entry.isDirectory) total += await bytesUnder(child);
    else if (entry.isFile) total += (await Deno.stat(child)).size;
  }
  return total;
}

async function stored(): Promise<{ chunks: number; log: number }> {
  let log = 0;
  for (const name of ["commits.db", "commits.db-wal"]) {
    try {
      log += (await Deno.stat(join(datastorePath, name))).size;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return { chunks: await bytesUnder(join(datastorePath, "_blobs")), log };
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
for (const steps of [10, 50, 200]) {
  for (const checkpoint of [false, true]) {
    const before = await stored();
    await simulateRun(steps, checkpoint);
    const after = await stored();
    console.log(
      `${steps} steps, ${checkpoint ? "checkpointed" : "end only"}: ` +
        `${mib(after.chunks - before.chunks)} of chunks, ` +
        `commit log grew ${mib(after.log - before.log)}`,
    );
  }
}

for (const steps of [10, 50, 200, 1_000]) {
  for (const stepMs of steps === 1_000 ? [0] : [0, 100, 500, 2_000]) {
    const sizes: string[] = [];
    for (const mode of ["paced", "whole-record", "journal"] as const) {
      const before = await stored();
      const checkpoints = await simulatePacedRun(steps, stepMs, mode);
      const after = await stored();
      sizes.push(
        `${mib(after.chunks - before.chunks)} of chunks, log ` +
          `${mib(after.log - before.log)} (${checkpoints} checkpoints)`,
      );
    }
    console.log(
      `${steps} steps of ${stepMs} ms: paced ${sizes[0]}; ` +
        `whole record at each start ${sizes[1]}; journal ${sizes[2]}`,
    );
  }
}

// What a published step start needs committed first: its own start and the end
// of every step before it.
for (const steps of [10, 100, 500]) {
  for (const mode of ["journal", "whole-record", "journal-ends"] as const) {
    const before = await stored();
    const startedAt = performance.now();
    await simulatePacedRun(steps, 0, mode);
    const ms = (performance.now() - startedAt) / steps;
    const after = await stored();
    console.log(
      `published starts, ${steps} steps, ${mode}: ` +
        `${mib(after.chunks - before.chunks)} of chunks, log ` +
        `${mib(after.log - before.log)}, ${ms.toFixed(1)} ms a step`,
    );
  }
}

/** what commits.db holds, without the pages it keeps for reuse */
function usedBytes(): number {
  using db = new DatabaseSync(join(datastorePath, "commits.db"), {
    readOnly: true,
  });
  const read = (name: string) =>
    Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
  return (read("page_count") - read("freelist_count")) * read("page_size");
}

/** the retention pass: the due one always keeps the newest 2,500 commits */
async function compactADayOn(): Promise<void> {
  daysOn++;
  await handle.compactBefore(
    new Date(Date.now() + daysOn * 25 * 60 * 60 * 1000),
    AbortSignal.timeout(30_000),
  );
}

// What a run's journalled ends leave behind: they are removed once its last
// record is committed, and compaction folds their commits away.
for (const mode of ["journal", "journal-ends"] as const) {
  await compactADayOn();
  await compactADayOn();
  const before = usedBytes();
  const ends: string[][] = [];
  await simulatePacedRun(500, 0, mode, (key) => ends.push(key));
  const run = usedBytes();
  for (let at = 0; at < ends.length; at += 256) {
    await engine.runRoot({}, async () => {
      const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
      const [, workflowId, , runId] = ends[at];
      await appendNowFrom(
        unit,
        ends.slice(at, at + 256).map((key) =>
          new RunStartChanges(workflowId, runId).remove(recordKeyOf(key))
        ),
      );
      await unit.commit();
    });
  }
  const removed = usedBytes();
  await compactADayOn();
  const folded = usedBytes();
  await compactADayOn();
  console.log(
    `after a 500-step run, ${mode}: commits.db holds ${mib(run - before)} ` +
      `more, ${mib(removed - before)} once ${ends.length} ends are removed, ` +
      `${mib(folded - before)} a day later, ${mib(usedBytes() - before)} ` +
      `the day after`,
  );
}

for (const steps of [10, 50]) {
  Deno.bench(`${steps} steps, end only`, async () => {
    await simulateRun(steps, false);
  });
  Deno.bench(`${steps} steps, checkpointed (A)`, async () => {
    await simulateRun(steps, true);
  });
  Deno.bench(`${steps} steps, checkpointed (A/A control)`, async () => {
    await simulateRun(steps, true);
  });
}
