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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { sweepSignalStarts } from "../src/serve/signal_start.ts";
import { runWorker } from "../src/worker/connect.ts";
import {
  eventServe,
  eventSettings,
  orderWorkflow,
  runsOf,
} from "./event_source_serve_harness.ts";
import { onThisHost, runChildAndKill, src } from "./killed_writer_host.ts";
import {
  acknowledgedAll,
  heldRecords,
  listsSources,
  type PlacedSource,
  SLOW,
  withPlacedSource,
  withRepoAt,
} from "./placed_event_source_harness.ts";
import {
  remoteStepRequest,
  startOrchestrator,
  TEST_RUNNER_COMMAND,
} from "./remote_execution_harness.ts";
import "./remote_execution_test_model.ts";
import {
  processRuns,
  sourceBundle,
  sourcePlacements,
  startUpstream,
} from "./worker_event_source_harness.ts";

await initializeLogging({});

const BY_LABEL = { labels: { tier: "it" } };

const NAME = "orders";

const stops = ({ serve }: PlacedSource) =>
  serve.audit.filter((event) => event.action === "workflow.event_source.stop")
    .map((event) => event.detail!.replace(/^.* reason=/, ""));

/** a source with one event sent and not answered, and the process that sent it */
async function withPendingEmit(
  fn: (placed: PlacedSource, pid: number) => Promise<void>,
  options: Parameters<typeof withPlacedSource>[2] = {},
): Promise<void> {
  const records = heldRecords();
  await withPlacedSource(BY_LABEL, async (placed) => {
    const { rig, runs, running } = placed;
    await running("it-worker");
    rig.upstream.queue.publish({ total: 1 }, { orderId: "o-1" });
    await waitFor(() => records.state.held > 0, "an emit is pending", SLOW);
    const [pid] = rig.upstream.pids;
    try {
      await fn(placed, pid);
      await waitFor(() => !processRuns(pid), "the process is gone", SLOW);
      await waitFor(
        () => rig.orchestrator.sourceRuns.size === 0,
        "serve is done with the run",
        SLOW,
      );
      assertEquals(rig.upstream.queue.acknowledged(), 0);
    } finally {
      records.release();
      placed.starts.held = false;
    }
    await acknowledgedAll(rig.upstream, 1);
    assertEquals((await runs()).map((run) => run.inputs), [{
      order: "o-1",
      total: 1,
    }]);
  }, { ...options, adjust: records.adjust });
}

Deno.test("event source failover: a dropped connection with an emit pending loses nothing, and the source starts again once the worker is back and its old process is gone", async () => {
  await withPendingEmit(({ rig }) => {
    rig.orchestrator.dropConnections();
    return Promise.resolve();
  });
});

Deno.test("event source failover: after a dropped connection the same worker gets the source back long before the hold runs out", async () => {
  await withPlacedSource(BY_LABEL, async (placed) => {
    const { rig, running, status } = placed;
    const { pids } = rig.upstream;
    await running("it-worker");
    await waitFor(() => pids.length === 1, "the first process", SLOW);
    rig.orchestrator.dropConnections();
    await waitFor(() => pids.length === 2, "the second process", SLOW);
    assertEquals(processRuns(pids[0]), false);
    await running("it-worker");
    assertEquals(stops(placed), ["worker_gone worker=it-worker"]);
    assertEquals(status().restarts, 1);
  });
});

Deno.test("event source failover: a worker killed with an emit pending holds the source until the hold runs out, and another then runs it", async () => {
  await withPendingEmit(async ({ rig }) => {
    await rig.startWorker("w-2");
    await rig.worker.stop();
  }, { holdMs: 1_500 });
});

Deno.test("event source failover: while a lost worker may still run it, a source waits though another worker matches", async () => {
  await withPlacedSource(BY_LABEL, async ({ rig, running, status }) => {
    await running("it-worker");
    await rig.startWorker("w-2");
    await rig.worker.stop();
    await waitFor(() => status().state === "unplaced", "it waits", SLOW);
    assertStringIncludes(status().waitingFor!, "worker 'it-worker'");
    await listsSources(rig, { "it-worker": [], "w-2": [] });
    await running("w-2");
    await listsSources(rig, { "it-worker": [], "w-2": [NAME] });
  }, { holdMs: 3_000 });
});

Deno.test("event source failover: a draining worker ends its source, which starts on another without a wait for the hold", async () => {
  await withPlacedSource(BY_LABEL, async (placed) => {
    const { rig, runs, running } = placed;
    await running("it-worker");
    await rig.startWorker("w-2");
    await listsSources(rig, { "it-worker": [NAME], "w-2": [] });
    rig.worker.drain();
    await running("w-2");
    await listsSources(rig, { "it-worker": [], "w-2": [NAME] });
    await rig.worker.done;
    assertEquals(stops(placed), ["worker_gone worker=it-worker"]);
    rig.upstream.queue.publish({ total: 1 }, { orderId: "o-1" });
    await acknowledgedAll(rig.upstream, 1);
    assertEquals((await runs()).length, 1);
  });
});

Deno.test("event source failover: a killed child process with an emit pending loses nothing, and the worker's other work goes on", async () => {
  await withPendingEmit(async (placed, pid) => {
    const { rig, starts } = placed;
    starts.held = true;
    Deno.kill(pid, "SIGKILL");
    const result = await rig.orchestrator.dispatchService.executeRemote(
      remoteStepRequest(),
    );
    assertEquals(result.workerName, "it-worker");
    await listsSources(rig, { "it-worker": [] });
  }, { worker: { runnerCommand: TEST_RUNNER_COMMAND } });
});

for (const cause of ["revoked", "expired"] as const) {
  Deno.test(`event source failover: a token that is ${cause} ends the source at once, and another worker runs it without a wait for the hold`, async () => {
    await withPendingEmit(async ({ rig, starts }) => {
      await rig.startWorker("w-2");
      starts.held = true;
      await rig.orchestrator.gateway.revokeToken("it-worker", cause);
      await listsSources(rig, { "it-worker": [], "w-2": [] });
    });
  });
}

/** serve and its workers' gateway in a process of its own, killed with one event under way */
function servingChild(
  options: { repoDir: string; port: number; type: string; workflow: string },
  url: string,
  dieAt: "claimed" | "recorded",
): string {
  const load = (names: string, path: string) =>
    `import { ${names} } from ${JSON.stringify(src(path))};`;
  return `
import ${JSON.stringify(src("src/domain/models/models.ts"))};
${load("initializeLogging", "src/infrastructure/logging/logger.ts")}
${
    load(
      "eventSourceTypeRegistry",
      "src/domain/event_sources/event_source_type_registry.ts",
    )
  }
${
    load(
      "eventServe, eventSettings",
      "integration/event_source_serve_harness.ts",
    )
  }
${load("withRepoAt", "integration/placed_event_source_harness.ts")}
${load("startOrchestrator", "integration/remote_execution_harness.ts")}
${
    load(
      "sourceBundle, sourcePlacements",
      "integration/worker_event_source_harness.ts",
    )
  }
// A pending promise alone lets Deno exit; only the parent's SIGKILL may end this.
setInterval(() => {}, 1000);
await initializeLogging({});
${onThisHost()}
const { repoDir, port, type, workflow } = ${JSON.stringify(options)};
const DIE_AT = ${JSON.stringify(dieAt)};
const ready = () => {
  console.log("READY {}");
  return new Promise(() => {});
};
eventSourceTypeRegistry.register({
  type,
  name: "Orders",
  description: "Emits orders",
  create: () => { throw new Error("created in serve"); },
  origin: { kind: "pulled", extensionName: type },
  bundleSourceFactory: () => Promise.resolve(sourceBundle(type)),
});
const orchestrator = await startOrchestrator(repoDir, { skipInit: true, port });
const runs = orchestrator.sourceRuns;
const open = runs.open.bind(runs);
runs.open = (request) =>
  open({
    ...request,
    emit: async (event) => {
      await request.emit(event);
      await ready();
    },
  });
await withRepoAt(repoDir, repoDir + "/../config", async (repo) => {
  const settings = await eventSettings(repo.repoDir, [{
    type,
    workflow,
    config: { url: ${JSON.stringify(url)}, mode: "known" },
    labels: { tier: "it" },
  }]);
  const serve = eventServe(repo, settings, {
    placements: sourcePlacements(orchestrator),
    adjust: (ctx) => {
      if (DIE_AT !== "claimed") return;
      const of = ctx.repoContext.workflowRunRepo;
      ctx.repoContext.workflowRunRepo = new Proxy(of, {
        get(target, name) {
          const member = Reflect.get(target, name, target);
          if (typeof member !== "function") return member;
          return name === "save" ? ready : member.bind(target);
        },
      });
    },
  });
  serve.host.lead();
  await new Promise(() => {});
});
`;
}

for (const dieAt of ["claimed", "recorded"] as const) {
  Deno.test({
    name:
      `event source failover: a serve killed after its event's run was ${dieAt} leaves one run once its successor places the source again (POSIX)`,
    ignore: Deno.build.os === "windows",
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const dir = await Deno.realPath(
        await Deno.makeTempDir({ prefix: "swamp-source-serve-crash-" }),
      );
      const type = `@acme/orders-${crypto.randomUUID().slice(0, 8)}`;
      const repoDir = join(dir, "repo");
      const stop = new AbortController();
      let worker: Promise<unknown> | undefined;
      await using upstream = startUpstream();
      try {
        const first = await startOrchestrator(repoDir);
        const port = Number(new URL(first.serverUrl).port);
        const token = await first.mintToken("it-worker");
        await first.shutdown();
        eventSourceTypeRegistry.register({
          type,
          name: "Orders",
          description: "Emits orders",
          create: () => {
            throw new Error("created in serve");
          },
          origin: { kind: "pulled", extensionName: type },
          bundleSourceFactory: () => Promise.resolve(sourceBundle(type)),
        });
        await withRepoAt(repoDir, join(dir, "config"), async (repo) => {
          const workflow = await orderWorkflow(repo);
          worker = runWorker({
            url: first.serverUrl,
            token,
            labels: { tier: "it" },
            swampVersion: "test",
            cacheDir: join(dir, "cache"),
            signal: stop.signal,
            eventSources: true,
            sourceKillGraceMs: 200,
          });
          worker.catch(() => {});
          upstream.queue.publish({ total: 3 }, { orderId: "o-1" });
          await runChildAndKill(servingChild(
            { repoDir, port, type, workflow: workflow.name },
            upstream.url,
            dieAt,
          ));
          assertEquals(
            [
              upstream.queue.acknowledged(),
              (await runsOf(repo, workflow)).length,
            ],
            [0, dieAt === "claimed" ? 0 : 1],
          );

          const next = await startOrchestrator(repoDir, {
            skipInit: true,
            port,
          });
          try {
            const settings = await eventSettings(repo.repoDir, [{
              type,
              workflow: workflow.name,
              config: { url: upstream.url, mode: "known" },
              ...BY_LABEL,
            }]);
            await using serve = eventServe(repo, settings, {
              placements: sourcePlacements(next),
            });
            serve.host.lead();
            if (dieAt === "claimed") {
              await waitFor(
                () => {
                  upstream.queue.redeliver();
                  return serve.host.status()[0].waiting?.code ===
                    "run_not_recorded";
                },
                "the event waits for the run the killed serve claimed",
                SLOW,
              );
              await sweepSignalStarts(serve.ctx, new Date(), {
                ownerAlive: (owner) =>
                  Promise.resolve(owner.instanceId === serve.ctx.instanceId),
              });
            }
            await acknowledgedAll(upstream, 1);
            assertEquals(
              (await runsOf(repo, workflow)).map((run) => run.inputs),
              [{ order: "o-1", total: 3 }],
            );
          } finally {
            stop.abort();
            await worker?.catch(() => {});
            await next.shutdown();
          }
        });
      } finally {
        stop.abort();
        await worker?.catch(() => {});
        eventSourceTypeRegistry.invalidateType(type);
        await Deno.remove(dir, { recursive: true });
      }
    },
  });
}
