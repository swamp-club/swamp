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

// each case runs serve's own services in a process that is killed, and a second
// checkout, as another machine, takes over

import { assert, assertEquals } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  assertKilled,
  effectsOf,
  type Fixture,
  preamble,
  replicated,
  run,
  src,
  stopSidecars,
  workload,
} from "./serve_v3_killed_run_helpers.ts";

await initializeLogging({});

/** what serve builds: one set of entries, its trigger sources and the replay */
function serve(instanceId: string): string {
  return `
const { v3ServeControlPlaneAt, confirmV3Replicated } = await import(${
    src("src/infrastructure/datastore_v3/v3_repo_context.ts")
  });
const { resolveSignalWaitSupport } = await import(${
    src("src/cli/repo_context.ts")
  });
const { PendingRunEntries } = await import(${
    src("src/serve/pending_run_entries.ts")
  });
const { WebhookService } = await import(${src("src/serve/webhook.ts")});
const { ScheduledExecutionService } = await import(${
    src("src/libswamp/workflows/scheduled_execution.ts")
  });
const { replayPendingRuns } = await import(${
    src("src/serve/boot_reconciliation.ts")
  });
const { runRecordFinder } = await import(${
    src("src/domain/workflows/orphaned_run_reaper.ts")
  });
const { ActiveRunRegistry } = await import(${
    src("src/serve/active_run_registry.ts")
  });
const starts = await import(${src("src/serve/signal_start.ts")});
const claims = await import(${
    src("src/domain/workflows/signal_start_claim.ts")
  });
const cp = v3ServeControlPlaneAt(datastoreConfig);
const owner = { instanceId: ${JSON.stringify(instanceId)}, pid: Deno.pid };
const tracker = RunTrackerStore.fromSwampDir(swampPath(REPO_DIR));
const confirm = () => confirmV3Replicated(datastoreConfig.path);
repoContext.signalWaits = resolveSignalWaitSupport(datastoreConfig, undefined, {
  namespaceBound: true,
  runsInDatastore: true,
});
const waits = repoContext.signalWaits.store;
const entries = new PendingRunEntries({ runTracker: tracker, controlPlaneStore: cp });
const webhooks = new WebhookService({
  repoDir: REPO_DIR, repoContext, datastoreConfig, syncGate: undefined,
  endpoints: [{ route: "/h", workflowIdOrName: "flow", secret: "x", verifier: { scheme: "github" } }],
  runTracker: tracker, controlPlaneStore: cp, pendingRunOwner: owner,
  pendingRuns: entries, keepsUntilSaved: true,
});
const schedules = new ScheduledExecutionService({
  workflowRepo: repoContext.workflowRepo,
  repoDir: REPO_DIR,
  triggerOverrides: new Map([["flow", { schedule: "* * * * * *" }]]),
  heldPendingIds: entries.held,
  keepsUntilSaved: true,
  executeWorkflow: (input, signal, onEvent, onAccepted) =>
    executeWorkflowWithLocks(REPO_DIR, repoContext, datastoreConfig, input, signal,
      onEvent, undefined, tracker, { syncGate: undefined, triggerSource: "schedule", onAccepted }),
  pendingRunHook: {
    enqueue: async (entry) => { await entries.write({ ...entry, owner }); },
    delete: (id) => entries.forget(id),
  },
});
const ctx = {
  repoDir: REPO_DIR, repoContext, datastoreConfig, authConfig: { mode: "none" },
  instanceId: owner.instanceId, signalStartOwner: owner,
  activeRunRegistry: new ActiveRunRegistry(), controlPlaneStore: cp,
  runTracker: tracker, confirmReplicated: confirm,
};
await runInRootUnitOfWork(repoContext, { flush: undefined }, () =>
  repoContext.workflowRepo.save(Workflow.fromData({
    ...workflows[0].toData(), trigger: { signal: { key: "go" } },
  })));
const at = { workflowId: IDS.flow, key: "go" };
const sendWebhook = async () => {
  const body = "{}";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("x"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const response = await webhooks.handleRequest(new Request("http://x/h", {
    method: "POST", body, headers: { "x-hub-signature-256": "sha256=" + mac.toHex() },
  }));
  console.log("ANSWER " + response.status);
  console.log("ID " + response.headers.get("X-Swamp-Run-Id"));
};
const sendSignal = async () => {
  const runId = crypto.randomUUID();
  const claim = await claims.claimSignalStart(waits, {
    ...at, workflowName: "flow", runId, receiptId: crypto.randomUUID(),
    receivedAt: new Date().toISOString(), submittedBy: "user:x", owner,
  }, new Date());
  await waits.saveSignalStartPayload({ start: claim.start, payload: { n: 1 } });
  console.log("ID " + runId);
  await starts.createSignalRunStarter(ctx, { principal: undefined, sourceIp: "t" })({
    workflow: await repoContext.workflowRepo.findByName("flow"),
    start: claim.start, inputs: {},
  });
};
const findRun = runRecordFinder(repoContext.workflowRunRepo, repoContext.workflowRepo);
const replay = () => replayPendingRuns({
  runTracker: tracker, webhookService: webhooks, scheduledExecution: schedules,
  controlPlaneStore: cp, claimAs: owner, replayedRuns: new Set(),
  configuredWebhookWorkflows: new Set(["flow"]),
  configuredWebhookRoutes: new Set(["/h"]),
  configuredCronWorkflows: new Set(["flow"]),
  ownerAlive: (other) => Promise.resolve(other.instanceId === owner.instanceId),
  pendingRuns: entries, confirmSaved: confirm,
  isRecorded: async ({ id, workflowIdOrName }) =>
    await findRun({ id, workflowName: workflowIdOrName }) !== null,
});
const left = async () => ({
  entries: (await cp.list("pending-runs/")).length,
  payloads: (await waits.listSignalStartPayloads()).length,
  runs: (await repoContext.workflowRunRepo.findAllGlobal()).map(({ run }) => [run.id, run.status]),
});
`;
}

/** dies as the run is recorded here, before a published head covers it */
const DIE_BEFORE_PUBLISH = `
const save = repoContext.workflowRunRepo.recordChange.bind(repoContext.workflowRunRepo);
repoContext.workflowRunRepo.recordChange = async (...args) => {
  const change = await save(...args);
  setTimeout(() => Deno.kill(Deno.pid, "SIGKILL"), 0);
  return change;
};
`;

const SENDS = {
  webhook: "await sendWebhook();",
  "scheduled fire": "await schedules.start();",
  signal: "await sendSignal();",
};

async function killed(
  fixture: Fixture,
  before: string,
  send: string,
  at: string,
): Promise<string[]> {
  const first = await run(
    fixture,
    `${preamble(fixture, fixture.repoA)}${workload(fixture, "sequence", at)}
${serve("first")}
await confirm();
${before}
${send}
await pause(60_000);
`,
  );
  assertKilled(first);
  await stopSidecars(fixture);
  return [...first.stdout.matchAll(/^ID (.*)$/gm)].map((match) => match[1]);
}

interface Left {
  readonly entries: number;
  readonly payloads: number;
  readonly runs: readonly (readonly [string, string])[];
}

/** the next serve on another machine: its replay and its signal sweep */
async function takeOver(
  fixture: Fixture,
  repoDir = fixture.repoB,
): Promise<{ before: Left; after: Left }> {
  const second = await run(
    fixture,
    `${preamble(fixture, repoDir)}${workload(fixture, "sequence", "")}
${serve("second")}
console.log("BEFORE " + JSON.stringify(await left()));
await replay();
for (let pass = 0; pass < 2; pass++) {
  await starts.sweepSignalStarts(ctx, new Date(), {
    ownerAlive: (other) => Promise.resolve(other.instanceId === owner.instanceId),
  });
}
// long enough for a second start to show
const until = Date.now() + 30_000;
const done = async () =>
  entries.held.size === 0 && ctx.activeRunRegistry.list().length === 0;
while (Date.now() < until && !await done()) await pause(50);
await replay();
await pause(200);
while (Date.now() < until && !await done()) await pause(50);
console.log("AFTER " + JSON.stringify(await left()));
await closeV3Datastores();
Deno.exit(0);
`,
  );
  const read = (what: string): Left => {
    const line = second.stdout.split("\n").find((l) =>
      l.startsWith(`${what} `)
    );
    assert(line !== undefined, `${second.stdout}\n${second.stderr}`);
    return JSON.parse(line.slice(what.length + 1));
  };
  return { before: read("BEFORE"), after: read("AFTER") };
}

for (const [source, send] of Object.entries(SENDS)) {
  replicated(
    `a ${source} whose serve is killed before its run is saved is started by the next serve, once and under its id`,
    async (fixture) => {
      const [id] = await killed(fixture, DIE_BEFORE_PUBLISH, send, "");
      const { before, after } = await takeOver(fixture);
      assertEquals(before.runs, []);
      assert(before.entries + before.payloads >= 1, "what started it is kept");
      assert(after.runs.length >= 1);
      if (id !== undefined) assertEquals(after.runs, [[id, "succeeded"]]);
      else assertEquals(after.runs.length, before.entries);
      assertEquals([after.entries, after.payloads], [0, 0]);
      const steps = (await effectsOf(fixture)).map(({ name }) => name);
      for (const step of ["s1", "s2", "s3"]) {
        assertEquals(
          steps.filter((name) => name === step).length,
          after.runs.length,
          steps.join(),
        );
      }
    },
  );
}

for (const worked of [true, false]) {
  replicated(
    worked
      ? "a signal's run that fails for good after its steps worked, with no record, frees its item and is never started again"
      : "a signal's run that fails for good before a step worked frees its item and is started again by the sweep",
    async (replicatedFixture) => {
      const fixture = { ...replicatedFixture, unreplicated: true as const };
      const { stdout, stderr } = await run(
        fixture,
        `${preamble(fixture, fixture.repoA)}${workload(fixture, "sequence", "")}
${serve("only")}
const log = repoContext.commitLog;
const { checkpointOpenUnit, appendToOpenUnit, runRoot } = log;
// a fault of the run's own, not an outage: its record is never taken
log.checkpointOpenUnit = () => Promise.resolve("refused");
log.appendToOpenUnit = () => Promise.resolve("unsupported");
const runs = repoContext.workflowRunRepo;
const save = runs.save;
runs.save = () => Promise.resolve();
log.runRoot = async (options, fn) => {
  if (${worked}) await runRoot.call(log, options, fn);
  throw new Error("the record is refused");
};
const state = async () => ({
  ...await left(),
  item: (await claims.currentSignalStart(waits, at)).kind,
  lost: (await Promise.all(
    (await waits.listSignalStartPayloads()).map((kept) => waits.findSignalStartPayload(kept)),
  )).some((kept) => kept.record.lost === true),
});
const settled = async () => {
  for (let wait = 0; wait < 400; wait++) {
    if (ctx.activeRunRegistry.list().length === 0) break;
    await pause(50);
  }
  // the item is released just after the run leaves the registry
  for (let wait = 0; wait < 100 && (await state()).item !== "free"; wait++) await pause(50);
};
await sendSignal();
await settled();
console.log("ENDED " + JSON.stringify(await state()));
Object.assign(log, { checkpointOpenUnit, appendToOpenUnit, runRoot });
runs.save = save;
for (let pass = 0; pass < 2; pass++) {
  await starts.sweepSignalStarts(ctx, new Date(), { ownerAlive: () => Promise.resolve(true) });
  await settled();
}
console.log("SWEPT " + JSON.stringify(await state()));
await closeV3Datastores();
Deno.exit(0);
`,
      );
      const said = (what: string) => {
        const line = stdout.split("\n").find((l) => l.startsWith(`${what} `));
        assert(line !== undefined, `${stdout}\n${stderr}`);
        return JSON.parse(line.slice(what.length + 1));
      };
      const id = stdout.match(/^ID (.*)$/m)?.[1];
      const none = { entries: 0, payloads: 0, runs: [] };
      assertEquals(
        said("ENDED"),
        worked
          ? { ...none, item: "free", lost: false }
          : { ...none, payloads: 1, item: "free", lost: true },
      );
      assertEquals(said("SWEPT"), {
        ...none,
        runs: worked ? [] : [[id, "succeeded"]],
        item: "free",
        lost: false,
      });
      assert(await startedOnce(fixture));
    },
  );
}

const startedOnce = async (fixture: Fixture): Promise<boolean> => {
  const steps = (await effectsOf(fixture)).map(({ name }) => name);
  return steps.join() === "s1,s2,s3";
};

replicated(
  "a webhook killed before its run is saved is started once by a restart on the same machine, whose run history knows the id",
  async (fixture) => {
    const [id] = await killed(fixture, DIE_BEFORE_PUBLISH, SENDS.webhook, "");
    const { before, after } = await takeOver(fixture, fixture.repoA);
    assertEquals(before.entries, 1);
    assertEquals(after.entries, 0);
    // its own copy may hold the run, which is then recovery's
    if (before.runs.length > 0) assertEquals(after.runs, [[id, "running"]]);
    else {
      assertEquals(after.runs, [[id, "succeeded"]]);
      assert(await startedOnce(fixture));
    }
  },
);

replicated(
  "a webhook whose run waits for a replica that is away is kept when serve is killed, and started once by the next serve",
  async (fixture) => {
    const [id] = await killed(
      fixture,
      `
const change = repoContext.workflowRunRepo.recordChange.bind(repoContext.workflowRunRepo);
repoContext.workflowRunRepo.recordChange = async (...args) => {
  await Deno.rename(REPLICA, REPLICA + ".away");
  await Deno.writeTextFile(REPLICA, "");
  setTimeout(() => Deno.kill(Deno.pid, "SIGKILL"), 1_500);
  return await change(...args);
};
`,
      SENDS.webhook,
      "",
    );
    const { replicaRoot } = fixture.env;
    await Deno.remove(replicaRoot);
    await Deno.rename(`${replicaRoot}.away`, replicaRoot);
    const { before, after } = await takeOver(fixture);
    assertEquals([before.entries, before.runs], [1, []]);
    assertEquals([after.entries, after.runs], [0, [[id, "succeeded"]]]);
    assert(await startedOnce(fixture));
  },
);

replicated(
  "on a folder nothing replicates, an entry goes once its run is recorded, and a crash then leaves the run to recovery",
  async (replicatedFixture) => {
    const fixture = { ...replicatedFixture, unreplicated: true as const };
    const [id] = await killed(fixture, "", SENDS.webhook, "await die();");
    const { before, after } = await takeOver(fixture);
    assertEquals([before.entries, before.runs], [0, [[id, "running"]]]);
    assertEquals([after.entries, after.runs], [0, [[id, "running"]]]);
    assertEquals((await effectsOf(fixture)).map(({ name }) => name), ["s1"]);
  },
);

for (const source of ["webhook", "signal"] as const) {
  replicated(
    `a ${source} whose serve is killed after its run is saved and before it is forgotten is not started again`,
    async (fixture) => {
      const [id] = await killed(
        fixture,
        // a delete that never lands
        `cp.delete = () => new Promise(() => {});
waits.removeSignalStartPayload = () => new Promise(() => {});`,
        SENDS[source],
        "await die();",
      );
      const { before, after } = await takeOver(fixture);
      assertEquals(before.entries + before.payloads, 1);
      // recovery, not the replay, carries on a run that is recorded
      assertEquals(after.runs, [[id, "running"]]);
      assertEquals([after.entries, after.payloads], [0, 0]);
      const steps = (await effectsOf(fixture)).map(({ name }) => name);
      assertEquals(steps, ["s1"]);
    },
  );
}
