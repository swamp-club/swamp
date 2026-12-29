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

import {
  assertEquals,
  assertGreater,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  classifyHealthStatus,
  HealthCollector,
  type HealthCollectorDeps,
  type HealthStatus,
} from "./health_collector.ts";
import { RunMetricsTracker } from "./run_metrics_tracker.ts";
import { ComponentHealthChecker } from "./component_health_checker.ts";
import type { WorkerSnapshot } from "./worker_gateway.ts";
import { ActiveRunRegistry } from "./active_run_registry.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";

function makeDeps(
  overrides: Partial<HealthCollectorDeps> = {},
): HealthCollectorDeps {
  return {
    instanceId: "test-instance-id",
    deploymentMode: "standalone",
    startedAt: Date.now() - 10_000,
    isReady: () => true,
    activeRunRegistry: null,
    metricsTracker: new RunMetricsTracker(),
    componentChecker: new ComponentHealthChecker({}),
    workerProvider: null,
    scheduleProvider: null,
    scheduleEnabled: false,
    webhookProvider: null,
    remoteOnly: false,
    ...overrides,
  };
}

Deno.test("HealthCollector: collects minimal snapshot with no subsystems", async () => {
  const deps = makeDeps();
  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.instanceId, "test-instance-id");
  assertEquals(snapshot.deploymentMode, "standalone");
  assertEquals(snapshot.remoteOnly, false);
  assertEquals(snapshot.ready, true);
  assertGreater(snapshot.uptimeMs, 0);
  assertEquals(snapshot.activeRuns, []);
  assertEquals(snapshot.workers, []);
  assertEquals(snapshot.scheduling.enabled, false);
  assertEquals(snapshot.scheduling.schedules, []);
  assertEquals(snapshot.webhooks, []);
  assertEquals(snapshot.components, []);
  assertEquals(snapshot.metrics.completions, 0);
  assertEquals(snapshot.metrics.latency, null);
});

Deno.test("HealthCollector: a method run's entry names its method, a workflow run's does not", async () => {
  const registry = new ActiveRunRegistry();
  const run = {
    buffer: new RunEventBuffer(10),
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: null,
  };
  registry.register({
    ...run,
    runId: "m1",
    kind: "method-run",
    resourceName: "deploy",
    methodName: "rollout",
  });
  registry.register({
    ...run,
    runId: "w1",
    kind: "workflow-run",
    resourceName: "nightly",
  });
  const snapshot = await new HealthCollector(
    makeDeps({ activeRunRegistry: registry }),
  ).collect();
  const byId = new Map(snapshot.activeRuns.map((r) => [r.runId, r]));
  assertEquals(byId.get("m1")?.methodName, "rollout");
  assertEquals("methodName" in byId.get("w1")!, false);
});

Deno.test("HealthCollector: includes metrics from tracker", async () => {
  const tracker = new RunMetricsTracker();
  tracker.record("completed", 100);
  tracker.record("failed", 200);

  const deps = makeDeps({ metricsTracker: tracker });
  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.metrics.completions, 1);
  assertEquals(snapshot.metrics.failures, 1);
});

Deno.test("HealthCollector: includes worker snapshots", async () => {
  const deps = makeDeps({
    workerProvider: {
      workers: () => [{
        name: "worker-1",
        instanceUuid: "uuid-1",
        labels: {},
        platform: "darwin",
        arch: "arm64",
        swampVersion: "1.0.0",
        protocolVersion: 6,
        status: "idle" as const,
        connected: true,
        capacity: 1,
        activeDispatchIds: [],
      }],
    },
  });

  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.workers.length, 1);
  assertEquals(snapshot.workers[0].name, "worker-1");
  assertEquals(snapshot.workers[0].status, "idle");
});

Deno.test("HealthCollector: includes schedule entries", async () => {
  const deps = makeDeps({
    scheduleEnabled: true,
    scheduleProvider: {
      listSchedules: () => [{
        workflowId: "my-workflow",
        workflowName: "my-workflow-name",
        cronExpression: "*/5 * * * *",
        nextRun: new Date("2026-01-01T00:05:00Z"),
      }],
      isRunning: () => false,
      queueStatus: () => ({
        queued: 0,
        oldestQueuedAt: null,
        lastQueueDelayMs: null,
      }),
      scheduleStatus: () => ({ catchUp: null, lastMissed: null }),
    },
  });

  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.scheduling.enabled, true);
  assertEquals(snapshot.scheduling.schedules.length, 1);
  assertEquals(snapshot.scheduling.schedules[0].workflowId, "my-workflow");
  assertEquals(
    snapshot.scheduling.schedules[0].workflowName,
    "my-workflow-name",
  );
  assertEquals(snapshot.scheduling.schedules[0].cronExpression, "*/5 * * * *");
  assertEquals(snapshot.scheduling.schedules[0].running, false);
});

Deno.test("HealthCollector: names each schedule's zone, the host's when it sets none", async () => {
  const deps = makeDeps({
    scheduleEnabled: true,
    scheduleProvider: {
      listSchedules: () => [{
        workflowId: "zoned",
        workflowName: "zoned",
        cronExpression: "0 7 * * *",
        timezone: "Europe/Berlin",
        nextRun: null,
      }, {
        workflowId: "host",
        workflowName: "host",
        cronExpression: "0 7 * * *",
        nextRun: null,
      }],
      isRunning: () => false,
      queueStatus: () => ({
        queued: 0,
        oldestQueuedAt: null,
        lastQueueDelayMs: null,
      }),
      scheduleStatus: () => ({ catchUp: null, lastMissed: null }),
    },
  });

  const snapshot = await new HealthCollector(deps).collect();

  assertEquals(
    snapshot.scheduling.schedules.map((s) => s.timezone),
    ["Europe/Berlin", snapshot.scheduling.timeZone],
  );
});

Deno.test("HealthCollector: reports each schedule's queue state", async () => {
  const deps = makeDeps({
    scheduleEnabled: true,
    scheduleProvider: {
      listSchedules: () => [{
        workflowId: "wf-1",
        workflowName: "busy",
        cronExpression: "* * * * *",
        nextRun: null,
      }, {
        workflowId: "wf-2",
        workflowName: "idle",
        cronExpression: "0 * * * *",
        nextRun: null,
      }],
      isRunning: (id) => id === "wf-1",
      queueStatus: (id) =>
        id === "wf-1"
          ? {
            queued: 3,
            oldestQueuedAt: "2026-01-01T00:00:00.000Z",
            lastQueueDelayMs: 49 * 60_000,
          }
          : { queued: 0, oldestQueuedAt: null, lastQueueDelayMs: null },
      scheduleStatus: (id) =>
        id === "wf-1"
          ? {
            catchUp: { policy: "latest", maxDelay: "6h" },
            lastMissed: {
              fireTime: "2026-01-01T00:00:00.000Z",
              count: 2,
              reason: "serve_down",
              caughtUp: true,
              detectedAt: "2026-01-01T00:03:00.000Z",
            },
          }
          : { catchUp: null, lastMissed: null },
    },
  });

  const snapshot = await new HealthCollector(deps).collect();

  const hostZone = snapshot.scheduling.timeZone!;
  assertEquals(snapshot.scheduling.schedules, [{
    workflowId: "wf-1",
    workflowName: "busy",
    cronExpression: "* * * * *",
    timezone: hostZone,
    nextRun: null,
    running: true,
    queued: 3,
    oldestQueuedAt: "2026-01-01T00:00:00.000Z",
    lastQueueDelayMs: 49 * 60_000,
    catchUp: { policy: "latest", maxDelay: "6h" },
    lastMissed: {
      fireTime: "2026-01-01T00:00:00.000Z",
      count: 2,
      reason: "serve_down",
      caughtUp: true,
      detectedAt: "2026-01-01T00:03:00.000Z",
    },
  }, {
    workflowId: "wf-2",
    workflowName: "idle",
    cronExpression: "0 * * * *",
    timezone: hostZone,
    nextRun: null,
    running: false,
    queued: 0,
    oldestQueuedAt: null,
    lastQueueDelayMs: null,
    catchUp: null,
    lastMissed: null,
  }]);
  assertEquals(Object.keys(snapshot.scheduling).sort(), [
    "enabled",
    "schedules",
    "timeZone",
  ]);
  assertEquals(
    snapshot.scheduling.timeZone,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
});

Deno.test("HealthCollector: includes webhook endpoints with their queue state", async () => {
  const deps = makeDeps({
    webhookProvider: {
      listEndpoints: () => [{
        route: "/hooks/github",
        workflowIdOrName: "deploy",
        scheme: "github",
      }],
      queueStatus: (route) => ({
        active: route === "/hooks/github" ? 2 : 0,
        queued: 1,
        oldestQueuedAt: "2026-10-21T00:00:00.000Z",
        lastQueueDelayMs: 1500,
      }),
    },
  });

  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.webhooks, [{
    route: "/hooks/github",
    workflow: "deploy",
    scheme: "github",
    source: "config",
    active: 2,
    queued: 1,
    oldestQueuedAt: "2026-10-21T00:00:00.000Z",
    lastQueueDelayMs: 1500,
  }]);
});

Deno.test("HealthCollector: includes component health", async () => {
  const deps = makeDeps({
    componentChecker: new ComponentHealthChecker({
      checkDatastore: (_signal) =>
        Promise.resolve({
          healthy: true,
          message: "OK",
          latencyMs: 3,
          datastoreType: "filesystem",
        }),
    }),
  });

  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.components.length, 1);
  assertEquals(snapshot.components[0].name, "datastore");
  assertEquals(snapshot.components[0].healthy, true);
});

Deno.test("HealthCollector: reports not ready", async () => {
  const deps = makeDeps({ isReady: () => false });
  const collector = new HealthCollector(deps);
  const snapshot = await collector.collect();

  assertEquals(snapshot.ready, false);
});

Deno.test("classifyHealthStatus: healthy when ready and all components healthy", () => {
  assertEquals(classifyHealthStatus(true, [{ healthy: true }]), "healthy");
});

Deno.test("classifyHealthStatus: healthy when ready and no components", () => {
  assertEquals(classifyHealthStatus(true, []), "healthy");
});

Deno.test("classifyHealthStatus: degraded when ready but some unhealthy", () => {
  assertEquals(
    classifyHealthStatus(true, [{ healthy: true }, { healthy: false }]),
    "degraded",
  );
});

Deno.test("classifyHealthStatus: unhealthy when not ready", () => {
  assertEquals(classifyHealthStatus(false, [{ healthy: true }]), "unhealthy");
});

Deno.test("HealthCollector: emits health transition on state change", async () => {
  const transitions: { previous: HealthStatus; current: HealthStatus }[] = [];
  let ready = true;

  const deps = makeDeps({
    isReady: () => ready,
    onHealthTransition: (previous, current) => {
      transitions.push({ previous, current });
    },
  });
  const collector = new HealthCollector(deps);

  await collector.collect();
  assertEquals(transitions.length, 0);

  ready = false;
  await collector.collect();
  assertEquals(transitions.length, 1);
  assertEquals(transitions[0].previous, "healthy");
  assertEquals(transitions[0].current, "unhealthy");

  ready = true;
  await collector.collect();
  assertEquals(transitions.length, 2);
  assertEquals(transitions[1].previous, "unhealthy");
  assertEquals(transitions[1].current, "healthy");
});

Deno.test("HealthCollector: no transition when status unchanged", async () => {
  const transitions: { previous: HealthStatus; current: HealthStatus }[] = [];

  const deps = makeDeps({
    isReady: () => true,
    onHealthTransition: (previous, current) => {
      transitions.push({ previous, current });
    },
  });
  const collector = new HealthCollector(deps);

  await collector.collect();
  await collector.collect();
  await collector.collect();
  assertEquals(transitions.length, 0);
});

function countingChecker(): {
  checker: ComponentHealthChecker;
  calls: () => number;
} {
  let calls = 0;
  const checker = new ComponentHealthChecker({
    checkDatastore: (_signal) => {
      calls++;
      return Promise.resolve({
        healthy: true,
        message: "OK",
        latencyMs: 1,
        datastoreType: "filesystem",
      });
    },
  });
  return { checker, calls: () => calls };
}

Deno.test("HealthCollector: serves the cached snapshot within the max age", async () => {
  const { checker, calls } = countingChecker();
  let clock = 1_000;
  const collector = new HealthCollector(makeDeps({
    componentChecker: checker,
    snapshotMaxAgeMs: 1_000,
    now: () => clock,
  }));

  const first = await collector.collect();
  clock += 999;
  const second = await collector.collect();

  assertEquals(calls(), 1);
  assertEquals(second, first);
});

Deno.test("HealthCollector: collects again once the max age has passed", async () => {
  const { checker, calls } = countingChecker();
  let clock = 1_000;
  const collector = new HealthCollector(makeDeps({
    componentChecker: checker,
    snapshotMaxAgeMs: 1_000,
    now: () => clock,
  }));

  await collector.collect();
  clock += 1_000;
  await collector.collect();

  assertEquals(calls(), 2);
});

Deno.test("HealthCollector: treats a backwards clock step as expired", async () => {
  const { checker, calls } = countingChecker();
  let clock = 10_000;
  const collector = new HealthCollector(makeDeps({
    componentChecker: checker,
    snapshotMaxAgeMs: 1_000,
    now: () => clock,
  }));

  await collector.collect();
  clock -= 5_000;
  await collector.collect();

  assertEquals(calls(), 2);
});

Deno.test("HealthCollector: concurrent callers share one collection", async () => {
  const { checker, calls } = countingChecker();
  const collector = new HealthCollector(makeDeps({
    componentChecker: checker,
    snapshotMaxAgeMs: 1_000,
    now: () => 0,
  }));

  await Promise.all([
    collector.collect(),
    collector.collect(),
    collector.collect(),
  ]);

  assertEquals(calls(), 1);
});

Deno.test("HealthCollector: does not cache a failed collection", async () => {
  let fail = true;
  const collector = new HealthCollector(makeDeps({
    isReady: () => {
      if (fail) throw new Error("not yet");
      return true;
    },
    snapshotMaxAgeMs: 1_000,
    now: () => 0,
  }));

  await assertRejects(() => collector.collect(), Error, "not yet");
  fail = false;
  const snapshot = await collector.collect();

  assertEquals(snapshot.ready, true);
});

Deno.test("HealthCollector: collects on every call without a max age", async () => {
  const { checker, calls } = countingChecker();
  const collector = new HealthCollector(makeDeps({
    componentChecker: checker,
    now: () => 0,
  }));

  await collector.collect();
  await collector.collect();

  assertEquals(calls(), 2);
});

Deno.test("HealthCollector: a cached snapshot does not re-emit transitions", async () => {
  const transitions: HealthStatus[] = [];
  let ready = true;
  let clock = 0;
  const collector = new HealthCollector(makeDeps({
    isReady: () => ready,
    snapshotMaxAgeMs: 1_000,
    now: () => clock,
    onHealthTransition: (_previous, current) => {
      transitions.push(current);
    },
  }));

  await collector.collect();
  ready = false;
  clock += 500;
  await collector.collect();
  assertEquals(transitions, []);

  clock += 500;
  await collector.collect();
  assertEquals(transitions, ["unhealthy"]);
});

Deno.test("HealthCollector: has no retention component without a provider", async () => {
  const snapshot = await new HealthCollector(makeDeps()).collect();
  assertEquals(snapshot.retention, undefined);
});

Deno.test("HealthCollector: includes the retention component a provider gives", async () => {
  const retention = {
    automatic: true,
    configured: true,
    kinds: [{
      kind: "workflowRuns",
      retention: "30d",
      cutoff: "2026-09-15T00:00:00.000Z",
      lastPassAt: "2026-10-15T00:00:00.000Z",
      complete: true,
    }],
  };
  const snapshot = await new HealthCollector(makeDeps({
    retentionProvider: { retention: () => Promise.resolve(retention) },
  })).collect();
  assertEquals(snapshot.retention, retention);
});

Deno.test("HealthCollector: leaves retention out when its provider fails", async () => {
  const snapshot = await new HealthCollector(makeDeps({
    retentionProvider: {
      retention: () => Promise.reject(new Error("control plane down")),
    },
  })).collect();
  assertEquals(snapshot.retention, undefined);
  assertEquals(snapshot.ready, true);
});

Deno.test("HealthCollector: reports a flag route's source", async () => {
  const deps = makeDeps({
    webhookProvider: {
      listEndpoints: () => [{
        route: "/hooks/github",
        workflowIdOrName: "deploy",
        scheme: "github",
        source: "flag",
      }],
      queueStatus: () => ({
        active: 0,
        queued: 0,
        oldestQueuedAt: null,
        lastQueueDelayMs: null,
      }),
    },
  });

  const snapshot = await new HealthCollector(deps).collect();

  assertEquals(snapshot.webhooks.map((w) => w.source), ["flag"]);
});

Deno.test("HealthCollector: reports a file route's source and file name", async () => {
  const deps = makeDeps({
    webhookProvider: {
      listEndpoints: () => [
        {
          route: "/hooks/github",
          workflowIdOrName: "deploy",
          scheme: "github",
          source: "file",
          file: "github.yaml",
        },
        {
          route: "/hooks/other",
          workflowIdOrName: "deploy",
          scheme: "github",
          source: "config",
        },
      ],
      queueStatus: () => ({
        active: 0,
        queued: 0,
        oldestQueuedAt: null,
        lastQueueDelayMs: null,
      }),
    },
  });

  const snapshot = await new HealthCollector(deps).collect();

  assertEquals(
    snapshot.webhooks.map((w) => [w.source, w.file]),
    [["file", "github.yaml"], ["config", undefined]],
  );
});

Deno.test("HealthCollector: reports route file status from its provider", async () => {
  const webhookRouteFiles = {
    directory: "/repo/webhook-routes",
    poll: {
      intervalMs: 30_000,
      lastCheckedAt: "2026-11-09T00:00:30.000Z",
      lastAppliedAt: "2026-11-09T00:00:30.000Z",
      lastError: null,
    },
    lastApplied: { at: "2026-11-09T00:00:30.000Z", trigger: "poll" },
    refused: [],
    kept: [{
      file: "a.yaml",
      route: "/hooks/a",
      reason: "last_good",
      message: "Refused webhook route file a.yaml: bad YAML",
    }],
    shadowed: [],
  };
  const snapshot = await new HealthCollector(makeDeps({
    webhookRouteFilesProvider: () => webhookRouteFiles,
  })).collect();
  assertEquals(snapshot.webhookRouteFiles, webhookRouteFiles);
});

Deno.test("HealthCollector: leaves route file status out without a provider", async () => {
  const snapshot = await new HealthCollector(makeDeps()).collect();
  assertEquals("webhookRouteFiles" in snapshot, false);
});

Deno.test("HealthCollector: reports skipped optional webhook routes from their provider", async () => {
  const skipped = [{
    route: "/hooks/new",
    workflow: "deploy",
    message:
      "Skipped optional webhook route /hooks/new (workflow deploy): gone",
    outage: true,
  }];
  const snapshot = await new HealthCollector(makeDeps({
    webhookSkippedRoutesProvider: () => skipped,
  })).collect();
  assertEquals(snapshot.webhookSkippedRoutes, skipped);
  const without = await new HealthCollector(makeDeps()).collect();
  assertEquals("webhookSkippedRoutes" in without, false);
});

function workerSnapshot(
  name: string,
  status: WorkerSnapshot["status"],
  connected = true,
): WorkerSnapshot {
  return {
    name,
    instanceUuid: crypto.randomUUID(),
    labels: {},
    platform: "linux",
    arch: "x86_64",
    swampVersion: "test",
    protocolVersion: 2,
    status,
    connected,
    capacity: 1,
    activeDispatchIds: [],
  };
}

Deno.test("HealthCollector: no workers component when the serve needs no worker", async () => {
  const collector = new HealthCollector(makeDeps({
    workerRequirement: () => ({ remoteOnly: false, minWorkers: undefined }),
  }));
  assertEquals((await collector.collect()).components, []);
});

Deno.test("HealthCollector: no workers component where the node holds no worker pool", async () => {
  const collector = new HealthCollector(makeDeps({
    remoteOnly: true,
    workerRequirement: () => undefined,
  }));
  assertEquals((await collector.collect()).components, []);
});

Deno.test("HealthCollector: a remote-only serve with no placeable worker reports an unhealthy workers component and turns degraded", async () => {
  const transitions: { previous: HealthStatus; current: HealthStatus }[] = [];
  let workers: WorkerSnapshot[] = [workerSnapshot("w1", "idle")];
  const collector = new HealthCollector(makeDeps({
    remoteOnly: true,
    workerProvider: { workers: () => workers },
    workerRequirement: () => ({ remoteOnly: true, minWorkers: undefined }),
    onHealthTransition: (previous, current) => {
      transitions.push({ previous, current });
    },
  }));

  const healthy = await collector.collect();
  assertEquals(healthy.components, [{
    name: "workers",
    healthy: true,
    message: "1 can take a step, 1 required",
    latencyMs: 0,
  }]);

  workers = [
    workerSnapshot("w1", "unverified"),
    workerSnapshot("w2", "idle", false),
  ];
  const degraded = await collector.collect();
  assertEquals(degraded.components[0].healthy, false);
  assertEquals(transitions, [{ previous: "healthy", current: "degraded" }]);
});

Deno.test("HealthCollector: reads min-workers on every collect, so a reload is seen", async () => {
  let minWorkers: number | undefined = 1;
  const collector = new HealthCollector(makeDeps({
    workerProvider: {
      workers: () => [workerSnapshot("w1", "busy")],
    },
    workerRequirement: () => ({ remoteOnly: false, minWorkers }),
  }));
  assertEquals((await collector.collect()).components[0].healthy, true);
  minWorkers = 2;
  assertEquals(
    (await collector.collect()).components[0].message,
    "1 can take a step, 2 required",
  );
  minWorkers = undefined;
  assertEquals((await collector.collect()).components, []);
});

Deno.test("HealthCollector: heap pressure is a component and an admin memory block", async () => {
  const heap = {
    level: "normal" as "normal" | "warning",
    liveHeapBytes: 760_000_000,
    liveHeapReadAt: "2026-01-01T00:00:00.000Z",
    heapUsedBytes: 800_000_000,
    heapLimitBytes: 1_000_000_000,
    loadedBundleVersions: 5,
    replacedBundleVersions: 4,
  };
  const collector = new HealthCollector(makeDeps({ heapProvider: () => heap }));
  assertEquals((await collector.collect()).components[0].healthy, true);

  heap.level = "warning";
  const { components, memory } = await collector.collect();
  assertEquals(components, [{
    name: "heap",
    healthy: false,
    message:
      "760 MB of 1000 MB in use, replaced extension bundle versions still loaded: 4",
    latencyMs: 0,
  }]);
  heap.heapUsedBytes = 400_000_000;
  assertStringIncludes(
    (await collector.collect()).components[0].message,
    "400 MB of 1000 MB",
  );
  heap.heapUsedBytes = 800_000_000;

  const { level: _, ...reading } = heap;
  assertGreater(memory!.rssBytes, 0);
  assertEquals(memory, {
    ...reading,
    pressure: "warning",
    rssBytes: memory!.rssBytes,
  });

  const without = await new HealthCollector(makeDeps()).collect();
  assertEquals("memory" in without, false);
});

Deno.test("HealthCollector: a stopped event source or one without a worker degrades health, any other state does not", async () => {
  const source = (state: string) => ({
    name: `source-${state}`,
    type: "@acme/kafka",
    workflow: "deploy",
    state,
    worker: null,
    waitingFor: null,
    lastEventAt: null,
    restarts: 0,
    waiting: null,
    lastError: null,
  });
  const collect = (states: string[]) =>
    new HealthCollector(makeDeps({
      eventSourcesProvider: () => states.map(source),
    })).collect();
  const component = async (states: string[]) =>
    (await collect(states)).components.find((c) => c.name === "event-sources");
  const fine = ["standby", "starting", "running", "retrying", "stopping"];
  assertEquals((await component(fine))?.healthy, true);
  const degraded = await collect([...fine, "stopped"]);
  assertEquals(degraded.ready, true);
  assertEquals(classifyHealthStatus(true, degraded.components), "degraded");
  assertEquals(
    degraded.components.find((c) => c.name === "event-sources")?.message,
    "1 of 6 stopped: source-stopped",
  );
  assertEquals(degraded.eventSources?.length, 6);
  const unplaced = await collect(["running", "stopped", "unplaced"]);
  assertEquals(classifyHealthStatus(true, unplaced.components), "degraded");
  assertEquals(
    unplaced.components.find((c) => c.name === "event-sources")?.message,
    "1 of 3 stopped: source-stopped; 1 of 3 without a worker: source-unplaced",
  );
  assertEquals((await component(["unplaced"]))?.healthy, false);
  assertEquals(await component([]), undefined);
  assertEquals("eventSources" in await collect([]), false);
});
