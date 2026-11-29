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

import { assert, assertEquals } from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  applyGrantConfigAtLead,
  GrantConfigPublish,
  type GrantConfigPublishTimer,
} from "./grant_config_publish.ts";

await initializeLogging({});

const TIMEOUT_MS = 10_000;

class FakeTimer implements GrantConfigPublishTimer {
  readonly armed: { fn: () => void; ms: number; live: boolean }[] = [];
  fired = false;

  set(fn: () => void, ms: number): () => void {
    const timer = { fn, ms, live: true };
    this.armed.push(timer);
    return () => {
      timer.live = false;
    };
  }

  fireAll(): void {
    for (const timer of this.armed) {
      if (!timer.live) continue;
      timer.live = false;
      this.fired = true;
      timer.fn();
    }
  }
}

// a timer callback runs only once every queued microtask has
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function never(): Promise<never> {
  return new Promise<never>(() => {});
}

async function capturingWarnings(
  fn: () => Promise<void>,
): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "grant-config-publish"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return records.map((record) =>
    record.message.map((part) => String(part)).join("")
  );
}

Deno.test("applyGrantConfigAtLead: returns without waiting for a confirm that never settles", async () => {
  const timer = new FakeTimer();
  const publish = new GrantConfigPublish({
    confirmReplicated: never,
    timeoutMs: () => TIMEOUT_MS,
    timer,
  });
  let firedWhenDone: boolean | undefined;
  const step = applyGrantConfigAtLead({
    commit: async () => {},
    reconcile: async () => {},
    publish,
  }).then(() => {
    firedWhenDone = timer.fired;
  });
  await flushMicrotasks();
  assertEquals(firedWhenDone, false, "the step settled before the timeout");
  await step;
  timer.fireAll();
  await publish.settled();
});

Deno.test("applyGrantConfigAtLead: commits, then reconciles, then starts the confirm", async () => {
  const events: string[] = [];
  const timer = new FakeTimer();
  const publish = new GrantConfigPublish({
    confirmReplicated: () => {
      events.push("confirm");
      return never();
    },
    timeoutMs: () => TIMEOUT_MS,
    timer,
  });
  await applyGrantConfigAtLead({
    commit: async () => {
      await Promise.resolve();
      events.push("committed");
    },
    reconcile: async () => {
      await Promise.resolve();
      events.push("reconciled");
    },
    publish,
  });
  assertEquals(events, ["committed", "reconciled", "confirm"]);
  timer.fireAll();
  await publish.settled();
});

Deno.test("applyGrantConfigAtLead: a confirm past the timeout still warns it ships with the next sync", async () => {
  const timer = new FakeTimer();
  const publish = new GrantConfigPublish({
    confirmReplicated: never,
    timeoutMs: () => TIMEOUT_MS,
    timer,
  });
  const warnings = await capturingWarnings(async () => {
    await applyGrantConfigAtLead({
      commit: async () => {},
      reconcile: async () => {},
      publish,
    });
    timer.fireAll();
    await publish.settled();
  });
  assertEquals(warnings.length, 1);
  assert(
    warnings[0].includes("not confirmed replicated within 10000ms") &&
      warnings[0].includes("ships with the next sync"),
    warnings[0],
  );
});

Deno.test("applyGrantConfigAtLead: a failed confirm still warns replicating failed", async () => {
  const publish = new GrantConfigPublish({
    confirmReplicated: () => Promise.reject(new Error("bucket unreachable")),
    timeoutMs: () => TIMEOUT_MS,
    timer: new FakeTimer(),
  });
  const warnings = await capturingWarnings(async () => {
    await applyGrantConfigAtLead({
      commit: async () => {},
      reconcile: async () => {},
      publish,
    });
    await publish.settled();
  });
  assertEquals(warnings.length, 1);
  assert(
    warnings[0].includes("Replicating the grant config failed") &&
      warnings[0].includes("bucket unreachable"),
    warnings[0],
  );
});

Deno.test("GrantConfigPublish.settled: waits for the background confirm to settle", async () => {
  const timer = new FakeTimer();
  let confirm: () => void = () => {};
  const publish = new GrantConfigPublish({
    confirmReplicated: () => new Promise<void>((done) => confirm = done),
    timeoutMs: () => TIMEOUT_MS,
    timer,
  });
  await applyGrantConfigAtLead({
    commit: async () => {},
    reconcile: async () => {},
    publish,
  });
  let settled = false;
  const waiting = publish.settled().then(() => {
    settled = true;
  });
  await flushMicrotasks();
  assertEquals(settled, false, "settled before the confirm did");
  confirm();
  await waiting;
  assertEquals(settled, true);
  assertEquals(
    timer.armed.filter((t) => t.live).length,
    0,
    "the timeout was cleared",
  );
});

Deno.test("GrantConfigPublish.publish: the reload path still waits for the confirm", async () => {
  const timer = new FakeTimer();
  const publish = new GrantConfigPublish({
    confirmReplicated: never,
    timeoutMs: () => TIMEOUT_MS,
    timer,
  });
  let done = false;
  const pending = publish.publish().then(() => {
    done = true;
  });
  await flushMicrotasks();
  assertEquals(done, false);
  timer.fireAll();
  await pending;
  assertEquals(done, true);
});

Deno.test("GrantConfigPublish.publish: without replication there is nothing to wait for", async () => {
  const publish = new GrantConfigPublish({ timeoutMs: () => TIMEOUT_MS });
  await publish.publish();
  await publish.settled();
});
