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
import { join } from "@std/path";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import { withSpan } from "../infrastructure/tracing/mod.ts";
import type { UnifiedDataRepository } from "../domain/data/repositories.ts";
import { EventBus } from "../domain/events/event_bus.ts";
import { createModelUpdated } from "../domain/events/types.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
} from "../domain/models/access/grant_model.ts";
import type { ModelType } from "../domain/models/model_type.ts";
import type { FileGrantStore } from "../domain/access/grant_file_reconciler.ts";
import { GrantsDirectoryPoller } from "../domain/access/grants_directory_poller.ts";
import { PolicySnapshotLoader } from "../domain/access/policy_snapshot_loader.ts";
import { V3ReplicationError } from "../domain/datastore_v3/litestream_replication.ts";
import {
  applyGrantConfigAtLead,
  applyGrantConfigThenBuildPolicy,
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
    warnings[0].includes(
      "The grant config is committed locally and replicates with the next sync",
    ) && warnings[0].includes("bucket unreachable"),
    warnings[0],
  );
});

Deno.test("applyGrantConfigAtLead: an unconfirmed grant config warns in serve's words, not a command's", async () => {
  const publish = new GrantConfigPublish({
    confirmReplicated: () =>
      Promise.reject(
        new V3ReplicationError("the sync did not finish within 10s"),
      ),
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
  assertEquals(warnings, [
    "The grant config is committed locally and replicates with the next " +
    "sync; its confirm did not finish: the sync did not finish within 10s",
  ]);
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

Deno.test("applyGrantConfigAtLead: times the admins and the reconcile with its outcome, and the publish with its own", async () => {
  await withCapturedSpans(async (spans) => {
    const publish = new GrantConfigPublish({
      confirmReplicated: () => Promise.resolve(),
      timeoutMs: () => TIMEOUT_MS,
      timer: new FakeTimer(),
    });
    await withSpan("swamp.serve.lead.step", {}, () =>
      applyGrantConfigAtLead({
        commit: async () => {},
        reconcile: () => Promise.resolve({ status: "reconciled" }),
        publish,
      }));
    await publish.settled();
    const step = findSpan(spans, "swamp.serve.lead.step");
    const admins = findSpan(spans, "swamp.serve.lead.grant_config.admins");
    const reconcile = findSpan(
      spans,
      "swamp.serve.lead.grant_config.reconcile",
    );
    assert(isChildOf(admins, step));
    assert(isChildOf(reconcile, step));
    assertEquals(
      reconcile.attributes["swamp.serve.lead.grant_config.reconcile_status"],
      "reconciled",
    );
    assertEquals(
      findSpan(spans, "swamp.serve.grant_config.publish")
        .attributes["swamp.serve.grant_config.outcome"],
      "confirmed",
    );
  });
});

Deno.test("GrantConfigPublish.publish: a confirm past the timeout is recorded as one", async () => {
  await withCapturedSpans(async (spans) => {
    const timer = new FakeTimer();
    const publish = new GrantConfigPublish({
      confirmReplicated: never,
      timeoutMs: () => TIMEOUT_MS,
      timer,
    });
    const pending = publish.publish();
    await flushMicrotasks();
    timer.fireAll();
    await pending;
    assertEquals(
      findSpan(spans, "swamp.serve.grant_config.publish")
        .attributes["swamp.serve.grant_config.outcome"],
      "timeout",
    );
  });
});

const LEAD_GRANT_YAML =
  `grants:\n  - subject: "user:adam"\n    effect: allow\n    actions: [run]\n    resource: "workflow:*"`;

// past the policy loader's 500 ms rebuild debounce, as its own tests wait
function pastRebuildDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 700));
}

interface LeadFixture {
  readonly events: string[];
  /** policy builds since the boot load, counted by their grant listings */
  builds(): number;
  lead(): Promise<void>;
}

/**
 * a real loader and grants poller, with a file store that announces each write
 * on the bus as serve's grant write tracking does
 */
async function withLeadFixture(
  options: {
    readonly commitReconcile?: (
      reconcile: () => Promise<void>,
      events: string[],
    ) => Promise<void | "deferred">;
    readonly admins?: () => Promise<void>;
  },
  fn: (fixture: LeadFixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lead-policy-test-" });
  const events: string[] = [];
  let grantListings = 0;
  const dataRepo = {
    findAllForType(type: ModelType) {
      if (type.normalized === GRANT_MODEL_TYPE.normalized) grantListings++;
      return Promise.resolve([]);
    },
    getContent() {
      return Promise.resolve(null);
    },
  } as unknown as UnifiedDataRepository;
  const bus = new EventBus();
  const loader = new PolicySnapshotLoader(dataRepo, bus, "auto");
  try {
    const grantsDir = join(dir, "grants");
    await Deno.mkdir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), LEAD_GRANT_YAML);
    await loader.load();
    const atBoot = grantListings;
    loader.onBuilt(() => events.push("offer"));
    const store: FileGrantStore = {
      queryFileGrants: () =>
        Promise.resolve(
          new Map<
            string,
            { grant: Grant; modelId: string; instanceName: string }
          >(),
        ),
      ensureDefinition: () => Promise.resolve(crypto.randomUUID()),
      writeGrant: async (modelId, instanceName) => {
        events.push("write");
        await bus.publish(
          createModelUpdated("swamp/grant", modelId, instanceName),
        );
      },
    };
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: loader,
      commitReconcile: options.commitReconcile === undefined
        ? async (reconcile) => {
          await reconcile();
          // a commit slower than the rebuild debounce, as under load
          await pastRebuildDebounce();
          events.push("committed");
        }
        : (reconcile) => options.commitReconcile!(reconcile, events),
    });
    const publish = new GrantConfigPublish({ timeoutMs: () => TIMEOUT_MS });
    await fn({
      events,
      builds: () => grantListings - atBoot,
      lead: () =>
        applyGrantConfigThenBuildPolicy({
          applyGrantConfig: () =>
            applyGrantConfigAtLead({
              commit: options.admins ?? (() => Promise.resolve()),
              reconcile: () => poller.reconcileNow({ lead: true }),
              publish,
            }),
          loader,
          step: async (_what, run) => {
            try {
              await run();
            } catch {
              // a lead step's failure is logged, never thrown
            }
          },
        }),
    });
  } finally {
    await loader.dispose();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("applyGrantConfigThenBuildPolicy: a lead builds the policy once, and offers no release before its grant writes commit", async () => {
  await withLeadFixture({}, async (fixture) => {
    await fixture.lead();
    assertEquals(fixture.builds(), 1);
    assertEquals(fixture.events, ["write", "committed", "offer"]);
    await pastRebuildDebounce();
    assertEquals(fixture.builds(), 1, "the grant write's event was covered");
    assertEquals(fixture.events, ["write", "committed", "offer"]);
  });
});

Deno.test("applyGrantConfigThenBuildPolicy: a reconcile that fails still ends in the lead's one build", async () => {
  await withLeadFixture({
    commitReconcile: () => Promise.reject(new Error("the store is busy")),
  }, async (fixture) => {
    await fixture.lead();
    assertEquals(fixture.builds(), 1);
    assertEquals(fixture.events, ["offer"]);
  });
});

Deno.test("applyGrantConfigThenBuildPolicy: a reconcile deferred for want of the lease still ends in the lead's one build", async () => {
  await withLeadFixture({
    commitReconcile: () => Promise.resolve("deferred"),
  }, async (fixture) => {
    await fixture.lead();
    assertEquals(fixture.builds(), 1);
    assertEquals(fixture.events, ["offer"]);
  });
});

Deno.test("applyGrantConfigThenBuildPolicy: a grant config that throws still ends in the lead's one build", async () => {
  await withLeadFixture({
    admins: () => Promise.reject(new Error("admins unreadable")),
  }, async (fixture) => {
    await fixture.lead();
    assertEquals(fixture.builds(), 1);
    assertEquals(fixture.events, ["offer"]);
  });
});
