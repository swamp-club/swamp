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

import { assertEquals, assertRejects } from "@std/assert";
import type { SourceEvent } from "../domain/event_sources/event_source.ts";
import { RefusedEvent } from "../domain/event_sources/source_event.ts";
import { RemoteMethod, SOURCE_RUN_UNKNOWN } from "../domain/remote/protocol.ts";
import { type RpcChannel, RpcError } from "../domain/remote/rpc_channel.ts";
import { channelPair } from "../domain/remote/channel_pair_test_helpers.ts";
import { SourceRuns } from "./source_runs.ts";

const FINGERPRINT = "a".repeat(64);
const event: SourceEvent = { id: "e-1", body: { total: 1 } };

function fixture(emit = (_: SourceEvent) => Promise.resolve()) {
  const runs = new SourceRuns();
  const { serve, worker } = channelPair();
  runs.registerHandlers(serve, "w-1");
  const emitted: SourceEvent[] = [];
  const open = (channel: RpcChannel = serve, name = "w-1") =>
    runs.open({
      worker: name,
      channel,
      bundleFingerprint: FINGERPRINT,
      config: { config: {}, secrets: [] },
      emit: (event) => {
        emitted.push(event);
        return emit(event);
      },
    });
  const send = (runId: string, emitted: unknown = { event }) =>
    worker.call(RemoteMethod.emitEvent, { runId, emitted });
  return { runs, serve, worker, emitted, open, send };
}

async function assertUnknown(sent: Promise<unknown>): Promise<void> {
  const error = await assertRejects(() => sent, RpcError);
  assertEquals(error.code, SOURCE_RUN_UNKNOWN);
}

Deno.test("SourceRuns: an emit is answered once the run's own emit took the event", async () => {
  const taken = Promise.withResolvers<void>();
  const f = fixture(() => taken.promise);
  let answered = false;
  const sent = f.send(f.open().id).then(() => answered = true);
  const unrelated = f.worker.call("other", {}).catch(() => {});
  await unrelated;
  assertEquals([f.emitted, answered], [[event], false]);
  taken.resolve();
  await sent;
});

Deno.test("SourceRuns: a refused event keeps its id and problem", async () => {
  const f = fixture();
  await f.send(f.open().id, { refused: { id: "e-2", problem: "too large" } });
  assertEquals(f.emitted, [new RefusedEvent("e-2", "too large")]);
});

Deno.test("SourceRuns: refuses an emit for a run that is closed, unknown, or another worker's or connection's", async () => {
  const f = fixture();
  const closed = f.open();
  f.runs.close(closed);
  await assertUnknown(f.send(closed.id));
  await assertUnknown(f.send("made-up"));
  await assertUnknown(f.send(f.open(f.serve, "w-2").id));
  await assertUnknown(f.send(f.open(channelPair().serve).id));
  assertEquals(f.emitted, []);
});

Deno.test("SourceRuns: a frame that reaches a closed connection emits nothing", async () => {
  const f = fixture();
  const run = f.open();
  f.serve.close("token revoked");
  f.serve.handleParsed({
    type: "rpc.request",
    id: "late",
    method: RemoteMethod.emitEvent,
    params: { runId: run.id, emitted: { event } },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(f.emitted, []);
});

Deno.test("SourceRuns: a credential finds its run until the run or its connection closes", () => {
  const f = fixture();
  const [one, two] = [f.open(), f.open()];
  assertEquals(f.runs.forCredential(one.credential), one);
  assertEquals(f.runs.forCredential("made-up"), undefined);
  f.runs.close(one);
  assertEquals(f.runs.forCredential(one.credential), undefined);
  f.serve.close();
  assertEquals(f.runs.forCredential(two.credential), undefined);
});
