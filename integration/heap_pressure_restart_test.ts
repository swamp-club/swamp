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

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  bundleReplacements,
  loadedBundleCounts,
  recordLoadedBundle,
} from "../src/domain/extensions/loaded_bundles.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ComponentHealthChecker } from "../src/serve/component_health_checker.ts";
import { HealthCollector } from "../src/serve/health_collector.ts";
import { HeapPressureMonitor } from "../src/serve/heap_pressure_monitor.ts";
import { HeapPressureRestart } from "../src/serve/heap_pressure_restart.ts";
import { takeRestartTurn } from "../src/serve/restart_turn.ts";
import { RunMetricsTracker } from "../src/serve/run_metrics_tracker.ts";
import { startProcessHost } from "./process_host.ts";

await initializeLogging({});

const MIB = 1024 * 1024;

type NodeMessage =
  | { kind: "asked"; taken: boolean }
  | { kind: "restarted" }
  | { kind: "health"; heapHealthy: boolean; replaced: number };

/** one serve node: real bundle counts, monitor, turn-taking and health over a shared datastore */
function startNode(
  instanceId: string,
  datastore: string,
  liveMiB: number,
) {
  const messages: NodeMessage[] = [];
  const host = startProcessHost<{ kind: "health" }, NodeMessage>(
    instanceId,
    (post, signal) => {
      const versions = [{}, {}];
      recordLoadedBundle("file:///ext/a.js?h=1", versions[0]);
      recordLoadedBundle("file:///ext/a.js?h=2", versions[1]);
      const store = new FileSystemControlPlaneStore(datastore);
      let restarted = false;
      const restart = new HeapPressureRestart({
        enabled: () => true,
        shuttingDown: () => restarted,
        takeTurn: async () => {
          const taken = await takeRestartTurn({
            store,
            instanceId,
            windowMs: 60 * 60_000,
          });
          post({ kind: "asked", taken });
          return taken;
        },
        restart: () => {
          restarted = true;
          post({ kind: "restarted" });
          return Promise.resolve();
        },
      });
      const monitor = new HeapPressureMonitor({
        heapUsedBytes: () => liveMiB * MIB,
        heapSizeLimitBytes: () => 1096 * MIB,
        liveHeapBytes: () => liveMiB * MIB,
        bundles: loadedBundleCounts,
        bundleReplacements,
        onLevelChange: (reading) => restart.levelChanged(reading),
        onRestartNeeded: (reading) => {
          restart.restartNeeded(reading).catch(() => {});
        },
        onError: () => {},
        intervalMs: 5,
      });
      const collector = new HealthCollector({
        instanceId,
        deploymentMode: "local",
        startedAt: Date.now(),
        isReady: () => true,
        activeRunRegistry: null,
        metricsTracker: new RunMetricsTracker(),
        componentChecker: new ComponentHealthChecker({}),
        workerProvider: null,
        scheduleProvider: null,
        scheduleEnabled: false,
        webhookProvider: null,
        remoteOnly: false,
        heapProvider: () => monitor.reading(),
      });
      signal.addEventListener("abort", () => monitor.stop());
      monitor.start();
      return async () => {
        const { components, memory } = await collector.collect();
        // still referenced here, as a version something holds would be
        assertEquals(versions.length, 2);
        post({
          kind: "health",
          heapHealthy: components[0].healthy,
          replaced: memory!.replacedBundleVersions,
        });
      };
    },
    (message) => messages.push(message),
  );
  return {
    host,
    messages,
    restarts: () => messages.filter((m) => m.kind === "restarted").length,
    refusals: () =>
      messages.filter((m) => m.kind === "asked" && !m.taken).length,
  };
}

Deno.test("heap pressure restart: nodes of one datastore go one at a time, and an urgent node goes anyway", async () => {
  const datastore = await Deno.makeTempDir({ prefix: "swamp-heap-turn-" });
  const nodes = [
    startNode("node-a", datastore, 880),
    startNode("node-b", datastore, 880),
  ];
  try {
    const restarts = () => nodes.reduce((n, node) => n + node.restarts(), 0);
    await waitFor(() => restarts() === 1, "one node to restart");
    const waiting = nodes.find((node) => node.restarts() === 0)!;
    await waitFor(
      () => waiting.refusals() >= 3,
      "the other node to be refused",
    );
    assertEquals(restarts(), 1);

    waiting.host.postMessage({ kind: "health" });
    await waitFor(
      () => waiting.messages.some((m) => m.kind === "health"),
      "the health reply",
    );
    assertEquals(waiting.messages.find((m) => m.kind === "health"), {
      kind: "health",
      heapHealthy: false,
      replaced: 1,
    });

    const urgent = startNode("node-c", datastore, 950);
    nodes.push(urgent);
    await waitFor(() => urgent.restarts() === 1, "the urgent node to restart");
    assertEquals(urgent.messages.some((m) => m.kind === "asked"), false);
  } finally {
    for (const node of nodes) node.host.terminate();
    // a claim in flight may still be writing its record
    await waitFor(async () => {
      try {
        await Deno.remove(datastore, { recursive: true });
        return true;
      } catch (error) {
        return error instanceof Deno.errors.NotFound;
      }
    }, "the datastore to be removed");
  }
});
