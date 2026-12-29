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
import { waitFor } from "@swamp-club/swamp-testing";
import {
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type RunSourceParams,
  SOURCE_CONFIG_PATH,
  WorkerCapability,
  WorkerMethod,
} from "../src/domain/remote/protocol.ts";
import { RpcChannel, RpcError } from "../src/domain/remote/rpc_channel.ts";
import { vaultlessRefusingEvaluate } from "../src/domain/expressions/expression_evaluation_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { EventSourceRunner } from "../src/serve/event_sources/event_source_runner.ts";
import {
  ScriptedSender,
  SkippingClock,
} from "../src/serve/event_sources/event_source_test_helpers.ts";
import {
  remoteStepRequest,
  TEST_RUNNER_COMMAND,
} from "./remote_execution_harness.ts";
import "./remote_execution_test_model.ts";
import {
  processRuns,
  type SourceRig,
  startRun,
  withSourceRig,
} from "./worker_event_source_harness.ts";

await initializeLogging({});

const SLOW = { timeoutMs: 20_000 };
const QUICK_KILL = { worker: { sourceKillGraceMs: 200 } };

const frameParams = (rig: SourceRig, method: string) =>
  rig.frames.map((frame) => JSON.parse(frame))
    .filter((frame) => frame.method === method)
    .map((frame) => frame.params);

const lastRun = (rig: SourceRig): RunSourceParams =>
  frameParams(rig, WorkerMethod.runSource).at(-1);

const gone = (pid: number) => waitFor(() => !processRuns(pid), "gone", SLOW);

Deno.test("event source on a worker: an oversize event stops the source as invalid, which does not start again", async () => {
  await withSourceRig(async (rig) => {
    const clock = new SkippingClock();
    const runner = new EventSourceRunner({
      name: "orders",
      type: rig.type,
      signal: { workflow: "fulfil-order", key: "order-event", payload: {} },
    }, {
      build: () => rig.build({ mode: "huge" }),
      leads: () => true,
      typesSettled: () => true,
      sender: new ScriptedSender(),
      evaluate: vaultlessRefusingEvaluate(),
      publisher: () => Promise.resolve(undefined),
      foreseenRefusal: () => Promise.resolve(undefined),
      clock,
      onNotice: () => {},
    });
    runner.start();
    await runner.ended;
    assertEquals(runner.status(), {
      state: "stopped",
      restarts: 0,
      lastError:
        'event "huge": the event is larger than 64 MiB, the most a worker can send',
    });
  });
});

Deno.test("event source on a worker: a crashed or misbehaving process fails only its own source", async () => {
  await withSourceRig(async (rig) => {
    const healthy = startRun(await rig.built({}, { name: "healthy" }));
    const failures = await Promise.all(
      ["crash", "stray", "rejects"].map(async (mode) =>
        (await assertRejects(
          async () =>
            await startRun(
              await rig.built({ mode, password: "zq" }, { name: mode }),
            ).ended,
          Error,
        )).message
      ),
    );
    assertEquals(failures, [
      "on worker 'it-worker': its process ended without a result (exit code 7)",
      "on worker 'it-worker': its process wrote to its standard output, which swamp uses",
      "on worker 'it-worker': late failure with zq",
    ]);
    // a source takes no slot, so this worker of one still takes a dispatch
    const result = await rig.orchestrator.dispatchService.executeRemote(
      remoteStepRequest(),
    );
    assertEquals(result.workerName, "it-worker");
    rig.upstream.queue.publish({ total: 1 });
    await waitFor(() => healthy.emitted.length === 1, "an event", SLOW);
    healthy.abort();
    await healthy.ended;
  }, { worker: { runnerCommand: TEST_RUNNER_COMMAND } });
});

Deno.test("event source on a worker: a process that ignores signal is killed after the grace", async () => {
  await withSourceRig(async (rig) => {
    for (const mode of ["deaf", "block"]) {
      const run = startRun(await rig.built({ mode }));
      await waitFor(() => rig.upstream.pids.length > 0, "started", SLOW);
      const pid = rig.upstream.pids.pop()!;
      run.abort();
      await run.ended;
      assertEquals(processRuns(pid), false, mode);
    }
  }, QUICK_KILL);
});

Deno.test("event source on a worker: a dropped connection ends the run and its process, and the next run starts clean", async () => {
  await withSourceRig(async (rig) => {
    const run = startRun(await rig.built({ mode: "deaf" }));
    await waitFor(() => rig.upstream.pids.length > 0, "started", SLOW);
    const [pid] = rig.upstream.pids;
    rig.orchestrator.dropConnections();
    await assertRejects(() => run.ended, Error, "on worker 'it-worker'");
    assertEquals(rig.orchestrator.sourceRuns.size, 0);
    await waitFor(
      () => {
        try {
          return rig.orchestrator.gateway.sourceChannel("it-worker") !== null;
        } catch {
          return false;
        }
      },
      "reconnected",
      SLOW,
    );
    // the same source again: it waits until the killed process is gone
    rig.upstream.queue.publish({ total: 2 });
    const next = startRun(await rig.built());
    await waitFor(() => next.emitted.length === 1, "an event", SLOW);
    assertEquals(processRuns(pid), false);
    next.abort();
    await next.ended;
  }, QUICK_KILL);
});

Deno.test("event source on a worker: a revoked or expired token ends the run at once, and nothing of it counts afterwards", async () => {
  await withSourceRig(async (rig) => {
    for (const [worker, cause] of [["w-1", "revoked"], ["w-2", "expired"]]) {
      const handle = await rig.startWorker(worker, { reconnect: false });
      const held = Promise.withResolvers<void>();
      rig.upstream.queue.publish({ total: 1 });
      const run = startRun(
        await rig.built({}, { worker, name: worker }),
        () => held.promise,
      );
      await waitFor(() => run.emitted.length === 1, "an event", SLOW);
      const { credential } = lastRun(rig);
      const before = rig.upstream.queue.acknowledged();
      await rig.orchestrator.gateway.revokeToken(
        worker,
        cause as "revoked" | "expired",
      );
      await assertRejects(() => run.ended, Error, `on worker '${worker}'`);
      held.resolve();
      await handle.done.catch(() => {});
      assertEquals(rig.upstream.queue.acknowledged(), before);
      const response = await configRequest(rig, credential);
      assertEquals(response.status, 401);
      await response.body?.cancel();
    }
  });
});

Deno.test("event source on a worker: a drain ends the source and lets the worker finish", async () => {
  await withSourceRig(async (rig) => {
    const run = startRun(await rig.built({ mode: "deaf" }));
    await waitFor(() => rig.upstream.pids.length > 0, "started", SLOW);
    const [pid] = rig.upstream.pids;
    rig.worker.drain();
    await assertRejects(() => run.ended, Error, "Worker is stopping");
    await rig.worker.done;
    await gone(pid);
  }, QUICK_KILL);
});

Deno.test("event source on a worker: serve gives none to a worker that did not declare it", async () => {
  await withSourceRig(async (rig) => {
    await rig.startWorker("plain", { eventSources: false });
    const { source } = await rig.built({}, { worker: "plain" });
    await assertRejects(
      () => startRun({ source }).ended,
      Error,
      "does not run event sources",
    );
    assertEquals(rig.orchestrator.sourceRuns.size, 0);
  });
});

function configRequest(rig: SourceRig, credential: string): Promise<Response> {
  const url = rig.orchestrator.serverUrl.replace("ws:", "http:");
  return fetch(`${url}${SOURCE_CONFIG_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
  });
}

/** a worker that speaks the protocol by hand, so it can break its rules */
async function handWorker(rig: SourceRig, name: string) {
  const socket = new WebSocket(rig.orchestrator.serverUrl);
  const channel = new RpcChannel({ send: (data) => socket.send(data) });
  socket.onmessage = ({ data }) => channel.handleRaw(data);
  const closed = Promise.withResolvers<void>();
  socket.onclose = () => closed.resolve();
  await new Promise((resolve) => socket.onopen = resolve);
  const runs: { params: RunSourceParams; end: () => void }[] = [];
  channel.register(WorkerMethod.runSource, (params) => {
    const ended = Promise.withResolvers<unknown>();
    runs.push({
      params: params as RunSourceParams,
      end: () => ended.resolve({ status: "returned" }),
    });
    return ended.promise;
  });
  await channel.call(RemoteMethod.enroll, {
    token: await rig.orchestrator.mintToken(name),
    instanceUuid: crypto.randomUUID(),
    machineId: crypto.randomUUID(),
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    swampVersion: "test",
    platform: "linux",
    arch: "x86_64",
    capabilities: [WorkerCapability.eventSource],
  });
  return {
    runs,
    emit: (runId: string) =>
      channel.call(RemoteMethod.emitEvent, {
        runId,
        emitted: { event: { id: "forged", body: {} } },
      }),
    async [Symbol.asyncDispose]() {
      channel.close();
      socket.close();
      await closed.promise;
    },
  };
}

Deno.test("event source on a worker: an emit counts only from the worker that runs the source, and only for its current run", async () => {
  await withSourceRig(async (rig) => {
    await using owner = await handWorker(rig, "owner");
    await using other = await handWorker(rig, "other");
    const { source } = await rig.built({}, { worker: "owner" });
    const refused = async (sent: Promise<unknown>) => {
      const error = await assertRejects(() => sent, RpcError);
      assertEquals(error.code, "source_run_unknown");
    };

    const first = startRun({ source });
    await waitFor(() => owner.runs.length === 1, "first run");
    const [{ params }] = owner.runs;
    await refused(other.emit(params.runId));
    await owner.emit(params.runId);
    assertEquals(first.emitted.length, 1);
    owner.runs[0].end();
    await first.ended;

    const second = startRun({ source });
    await waitFor(() => owner.runs.length === 2, "second run");
    await refused(owner.emit(params.runId));
    assertEquals(second.emitted.length, 0);

    // told to stop, a worker that emits on is refused before it has answered
    second.abort();
    await refused(owner.emit(owner.runs[1].params.runId));
    owner.runs[1].end();
    await second.ended;
    assertEquals(second.emitted.length, 0);
    assert(params.runId !== owner.runs[1].params.runId);
  });
});
