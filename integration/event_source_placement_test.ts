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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { eventSourceHealth } from "../src/serve/event_sources/event_source_wiring.ts";
import {
  heldRecords,
  listsSources,
  SLOW,
  withPlacedSource,
} from "./placed_event_source_harness.ts";
import { handWorker, processRuns } from "./worker_event_source_harness.ts";

await initializeLogging({});

const BY_LABEL = { labels: { tier: "it" } };

Deno.test("event source placement: a source placed by label starts one run per event, each acknowledged only once its run is recorded", async () => {
  const records = heldRecords();
  await withPlacedSource(BY_LABEL, async ({ rig, serve, runs, running }) => {
    await running("it-worker");
    const { queue } = rig.upstream;
    queue.publish({ total: 1 }, { orderId: "o-1" });
    await waitFor(() => records.state.held > 0, "a record is due", SLOW);
    assertEquals([queue.acknowledged(), (await runs()).length], [0, 0]);
    records.release();
    queue.publish({ total: 2 }, { orderId: "o-2" });
    await waitFor(() => queue.acknowledged() === 2, "acknowledged", SLOW);
    assertEquals(
      (await runs()).map((run) => run.inputs.order).sort(),
      ["o-1", "o-2"],
    );
    const [row] = eventSourceHealth(serve.host.status());
    assertEquals(
      [row.state, row.worker, row.waitingFor, row.restarts],
      ["running", "it-worker", null, 0],
    );
    const start = serve.audit.find((event) =>
      event.action === "workflow.event_source.start"
    );
    assertStringIncludes(start!.detail!, "worker=it-worker");
  }, { adjust: records.adjust });
});

Deno.test("event source placement: with no worker that matches or can run it, it waits and says so, and starts when one enrolls", async () => {
  await withPlacedSource(
    { labels: { tier: "ot" } },
    async ({ rig, serve, status, running }) => {
      await waitFor(() => status().state === "unplaced", "it waits", SLOW);
      assertStringIncludes(status().waitingFor!, "tier=ot");
      const { warnings, active } = await serve.host.reconcile(
        serve.ctx.serveOptions!.eventSources!,
      );
      assertEquals([warnings.length, active], [1, 0]);
      assertEquals(rig.frames.some((f) => f.includes("source.run")), false);
      await rig.startWorker("plant", { labels: { tier: "ot" } });
      await running("plant");
      assertEquals(status().restarts, 0);
    },
    {
      before: async (rig) => {
        await rig.startWorker("plain", {
          labels: { tier: "ot" },
          eventSources: false,
        });
      },
    },
  );
});

Deno.test("event source placement: a target is matched by name, not by the instance id another worker sends", async () => {
  await withPlacedSource(
    { target: "plant-7" },
    async ({ rig, status, running }) => {
      await using imitator = await handWorker(rig, "other", "plant-7");
      await waitFor(
        () =>
          rig.orchestrator.gateway.sourceCandidates().some((worker) =>
            worker.instanceUuid === "plant-7" && worker.connected
          ),
        "the imitator is there",
        SLOW,
      );
      assertEquals(status().state, "unplaced");
      await rig.startWorker("plant-7");
      await running("plant-7");
      assertEquals(imitator.runs, []);
    },
  );
});

Deno.test("event source placement: a running source stays where it is when another matching worker comes", async () => {
  await withPlacedSource(BY_LABEL, async ({ rig, serve, running, status }) => {
    await running("it-worker");
    await rig.startWorker("another");
    rig.upstream.queue.publish({ total: 1 }, { orderId: "o-1" });
    await waitFor(
      () => rig.upstream.queue.acknowledged() === 1,
      "acknowledged",
      SLOW,
    );
    assertEquals([status().worker, status().restarts], ["it-worker", 0]);
    assertEquals(
      serve.audit.filter((e) => e.action === "workflow.event_source.start")
        .length,
      1,
    );
  });
});

Deno.test("event source placement: a source that fails on one worker runs on another", async () => {
  await withPlacedSource(BY_LABEL, async ({ running, status }) => {
    await running("w-2");
    assertEquals(status().restarts, 1);
    assertStringIncludes(status().lastError!, "on worker 'it-worker'");
  }, {
    worker: {
      runnerCommand: { cmd: Deno.execPath(), args: ["eval", "Deno.exit(7)"] },
    },
    before: async (rig) => {
      await rig.startWorker("w-2");
    },
  });
});

Deno.test("event source placement: a source that gives up on one worker is not moved to another, and a reload starts it again", async () => {
  await withPlacedSource(BY_LABEL, async ({ rig, serve, status }) => {
    await waitFor(() => status().state === "stopped", "it stops", SLOW);
    assertEquals(
      [status().restarts, status().lastError],
      [0, "on worker 'it-worker': a stream"],
    );
    const [line, ...others] = serve.jsonLines.map((text) => JSON.parse(text));
    assertEquals(others, []);
    assertEquals(
      [line.status, line.code, line.worker],
      ["event_source_stopped", "source_gave_up", "it-worker"],
    );
    await listsSources(rig, { "it-worker": [], "w-2": [] });
    assertEquals(rig.upstream.pids.length, 1);

    await serve.host.reconcile(serve.ctx.serveOptions!.eventSources!);
    await waitFor(() => serve.jsonLines.length === 2, "it stops again", SLOW);
    assertEquals(rig.upstream.pids.length, 2);
  }, {
    config: { mode: "givesUp" },
    before: async (rig) => {
      await rig.startWorker("w-2");
    },
  });
});

Deno.test("event source placement: a source that an event stops says on which worker it ran", async () => {
  await withPlacedSource(BY_LABEL, async ({ rig, serve, status }) => {
    await waitFor(() => status().state === "stopped", "it stops", SLOW);
    const [line, ...others] = serve.jsonLines.map((text) => JSON.parse(text));
    assertEquals(others, []);
    assertEquals(
      [line.status, line.worker, line.event],
      ["event_source_stopped", "it-worker", "nan"],
    );
    await listsSources(rig, { "it-worker": [] });
  }, { config: { mode: "nan" } });
});

Deno.test("event source placement: a reload with another entry starts it only once the old process is gone", async () => {
  await withPlacedSource(BY_LABEL, async ({ rig, serve, running }) => {
    await running("it-worker");
    const { pids } = rig.upstream;
    await waitFor(() => pids.length === 1, "the first process", SLOW);
    const [entry] = serve.ctx.serveOptions!.eventSources!;
    const aliveAtStart: boolean[] = [];
    const push = pids.push.bind(pids);
    pids.push = (...added) => {
      aliveAtStart.push(processRuns(pids[0]));
      return push(...added);
    };
    const { active, warnings } = await serve.host.reconcile([{
      ...entry,
      config: { ...entry.config, topic: "changed" },
    }]);
    assertEquals([active, warnings], [1, []]);
    await waitFor(() => pids.length === 2, "the second process", SLOW);
    assert(pids[0] !== pids[1]);
    assertEquals(aliveAtStart, [false]);
  });
});
