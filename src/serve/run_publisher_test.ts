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
import { WriterFencedError } from "../domain/datastore_v3/writer_lease.ts";
import { ServeRunPublisher } from "./run_publisher.ts";

function harness(confirm: (attempt: number) => Promise<void>) {
  const listeners = new Set<() => void>();
  const state = {
    now: 0,
    attempts: 0,
    listeners,
    fence: 1 as number | undefined,
  };
  const publisher = (signal?: AbortSignal) =>
    new ServeRunPublisher({
      confirm: () => confirm(++state.attempts),
      ...(signal === undefined ? {} : { signal }),
      fence: () => state.fence,
      onLeaseLost: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      clock: {
        now: () => state.now,
        sleep: (ms) => {
          state.now += ms;
          return Promise.resolve();
        },
      },
    });
  return { state, publisher };
}

Deno.test("ServeRunPublisher: a bucket that fails for minutes only makes the caller wait, with a bounded retry rate", async () => {
  const { state, publisher } = harness(() =>
    state.now < 300_000
      ? Promise.reject(new Error("bucket unreachable"))
      : Promise.resolve()
  );
  await publisher().published();
  assertEquals(state.now >= 300_000, true);
  assertEquals(state.attempts < 70, true);
  assertEquals(state.listeners.size, 0);
});

Deno.test("ServeRunPublisher: a fenced confirmation is not retried", async () => {
  const { state, publisher } = harness(() =>
    Promise.reject(new WriterFencedError(1, 2))
  );
  await assertRejects(() => publisher().published(), WriterFencedError);
  assertEquals(state.attempts, 1);
});

Deno.test("ServeRunPublisher: losing the lease ends a wait whose confirmation never answers", async () => {
  const { state, publisher } = harness(() => new Promise<void>(() => {}));
  const waiting = publisher().published();
  for (const listener of [...state.listeners]) listener();
  await assertRejects(() => waiting, WriterFencedError);
  assertEquals(state.listeners.size, 0);
});

Deno.test("ServeRunPublisher: a cancel ends the wait with its reason, and a run already stopped publishes nothing", async () => {
  const { state, publisher } = harness(() => new Promise<void>(() => {}));
  const controller = new AbortController();
  const waiting = publisher(controller.signal).published();
  controller.abort(new Error("cancelled by its user"));
  await assertRejects(() => waiting, Error, "cancelled by its user");
  await assertRejects(
    () => publisher(controller.signal).published(),
    Error,
    "cancelled by its user",
  );
  assertEquals(state.attempts, 1);
});

Deno.test("ServeRunPublisher: a confirmation under another fence than the run began with is refused, as is each one after it", async () => {
  const { state, publisher } = harness((attempt) => {
    if (attempt === 2) state.fence = 3;
    return Promise.resolve();
  });
  const ofRun = publisher();
  await ofRun.published();
  await assertRejects(() => ofRun.published(), WriterFencedError);
  await assertRejects(() => ofRun.published(), WriterFencedError);
  assertEquals(state.listeners.size, 0);
  // a run begun after the retake is not held to the old fence
  await publisher().published();
});

Deno.test("ServeRunPublisher: without a lease nothing counts as published, also when one is taken later", async () => {
  const { state, publisher } = harness(() => Promise.resolve());
  state.fence = undefined;
  const ofRun = publisher();
  await assertRejects(() => ofRun.published(), WriterFencedError);
  state.fence = 4;
  await assertRejects(() => ofRun.published(), WriterFencedError);
});
