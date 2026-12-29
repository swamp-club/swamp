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
import { walk } from "@std/fs";
import { join } from "@std/path";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

import {
  assertKilled,
  effectsOf,
  execution,
  MINTED,
  PLAIN,
  preamble,
  replicated,
  run,
  serveContinuation,
  serveRun,
  src,
  STORED,
  takeOver,
  workload,
} from "./serve_v3_killed_run_helpers.ts";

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
