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
import { parse } from "@std/yaml";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { configuredEventSources } from "../src/serve/event_sources/event_source_config.ts";
import { eventSourceHealth } from "../src/serve/event_sources/event_source_wiring.ts";
import {
  EVENT_GRANTS,
  eventServe,
  eventSettings,
  orderWorkflow,
  registerUpstreamType,
  runsOf,
} from "./event_source_serve_harness.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import { serveCtx, settled } from "./serve_signal_harness.ts";
import { sweepSignalStarts } from "../src/serve/signal_start.ts";

await initializeLogging({});

const MARKER = "zqmarker";
const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  name:
    "event source in serve: an event starts a run as service:event-source, and is acknowledged only once the run is recorded",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      using source = registerUpstreamType();
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
        config: { topic: "orders" },
      }]);
      const mayRecord = Promise.withResolvers<void>();
      await using serve = eventServe(repo, settings, {
        adjust: (ctx) => {
          const runs = ctx.repoContext.workflowRunRepo;
          Object.assign(ctx.repoContext, {
            workflowRunRepo: new Proxy(runs, {
              get(of, name) {
                const member = Reflect.get(of, name, of);
                if (typeof member !== "function") return member;
                if (name !== "save") return member.bind(of);
                return async (...args: unknown[]) => {
                  await mayRecord.promise;
                  return await member.apply(of, args);
                };
              },
            }),
          });
        },
      });
      serve.host.lead();
      source.upstream.publish({ total: 3 }, { orderId: "o-1" });
      await waitFor(
        () => serve.host.status()[0].waiting?.code === "run_not_recorded",
        "the event waits for its run's record",
      );
      assertEquals(source.upstream.acknowledged(), 0);
      assertEquals((await runsOf(repo, workflow)).length, 0);

      mayRecord.resolve();
      await waitFor(
        () => source.upstream.acknowledged() === 1,
        "the event is acknowledged",
      );
      const runs = await runsOf(repo, workflow);
      assertEquals(runs.length, 1);
      assertEquals(runs[0].inputs, { order: "o-1", total: 3 });
      assertEquals(runs[0].initiatedBy, "service:event-source");
      assertEquals(runs[0].triggerSource, "signal");
      assertEquals(source.created, [{ topic: "orders" }]);
      const [health] = eventSourceHealth(serve.host.status());
      assertEquals(health.state, "running");
      assertEquals(health.waiting, null);
      assert(health.lastEventAt !== null);
    }),
});

Deno.test({
  name:
    "event source in serve: a redelivered event starts nothing more, an event the filter leaves out is acknowledged, and a second order starts its own run",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      let emits = 0;
      using source = registerUpstreamType((inner) => ({
        run: ({ emit, signal }) =>
          inner.run({
            signal,
            emit: async (event) => {
              emits++;
              await emit(event);
              // as an upstream that sends a message twice
              await emit(event);
            },
          }),
      }));
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
        filter: "${{ event.body.total > 1 }}",
      }]);
      await using serve = eventServe(repo, settings);
      serve.host.lead();
      source.upstream.publish({ total: 3 }, { orderId: "o-1" });
      source.upstream.publish({ total: 1 }, { orderId: "o-2" });
      source.upstream.publish({ total: 5 }, { orderId: "o-3" });
      await waitFor(
        () => source.upstream.acknowledged() === 3,
        "every event is acknowledged",
      );
      assertEquals(emits, 3);
      assertEquals(
        (await runsOf(repo, workflow)).map((run) => run.inputs?.order).sort(),
        ["o-1", "o-3"],
      );
    }),
});

Deno.test({
  name:
    "event source in serve: nothing runs before this instance leads, with --no-event-sources, or after a stop",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      using source = registerUpstreamType();
      const spec = { type: source.type, workflow: workflow.name };
      const settings = await eventSettings(repo.repoDir, [spec]);
      const off = await eventSettings(repo.repoDir, [spec], {
        noEventSources: true,
      });
      assertEquals(off.eventSourcesEnabled, false);
      {
        await using serve = eventServe(repo, off);
        serve.host.lead();
        assertEquals(serve.host.status(), []);
      }
      await using serve = eventServe(repo, settings);
      assertEquals(serve.host.status()[0].state, "standby");
      assertEquals(source.created, []);
      serve.host.lead();
      await waitFor(
        () => serve.host.status()[0].state === "running",
        "the source runs once this instance leads",
      );
      await serve.host.stop();
      source.upstream.publish({ total: 3 }, { orderId: "o-1" });
      assertEquals(source.upstream.acknowledged(), 0);
      assertEquals(await runsOf(repo, workflow), []);
    }),
});

Deno.test({
  name:
    "event source in serve: an event wakes the run that waits for it, and one for an order whose run goes on is held for the next run",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo, true);
      using orders = registerUpstreamType();
      using shipped = registerUpstreamType();
      const settings = await eventSettings(repo.repoDir, [
        { name: "orders", type: orders.type, workflow: workflow.name },
        {
          name: "shipped",
          type: shipped.type,
          workflow: workflow.name,
          key: "shipped",
        },
      ]);
      await using serve = eventServe(repo, settings);
      serve.host.lead();
      orders.upstream.publish({ total: 3 }, { orderId: "o-1" });
      await waitFor(
        async () => (await runsOf(repo, workflow))[0]?.status === "suspended",
        "the run waits for its shipment",
      );
      orders.upstream.publish({ total: 4 }, { orderId: "o-1" });
      await waitFor(
        () => orders.upstream.acknowledged() === 2,
        "the second event of the order is held",
      );
      assertEquals((await runsOf(repo, workflow)).length, 1);

      shipped.upstream.publish({ total: 0 }, { orderId: "o-1" });
      await waitFor(
        () => shipped.upstream.acknowledged() === 1,
        "the shipment is acknowledged",
      );
      const runs = async () =>
        (await runsOf(repo, workflow))
          .map((run) => `${run.inputs?.total} ${run.status}`).sort();
      // the next run starts as the woken one ends, so neither is seen alone
      await waitFor(
        async () => (await runs()).join() === "3 succeeded,4 suspended",
        "the woken run ends and the held event starts the next run",
      );
      const [woken, next] = (await runsOf(repo, workflow))
        .sort((a, b) => Number(a.inputs?.total) - Number(b.inputs?.total));
      assert(woken.completedAt!.getTime() <= next.startedAt!.getTime());

      await settled(serve.ctx);
      await sweepSignalStarts(serve.ctx);
      await settled(serve.ctx);
      assertEquals(await runs(), ["3 succeeded", "4 suspended"]);
    }),
});

Deno.test({
  name:
    "event source in serve: an instance that lost the lead delivers nothing, and does again once it leads",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      using source = registerUpstreamType();
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
      }]);
      await using serve = eventServe(repo, settings);
      serve.host.lead();
      const state = () => serve.host.status()[0].state;
      await waitFor(() => state() === "running", "the source runs");
      serve.leads = false;
      source.upstream.publish({ total: 3 }, { orderId: "o-1" });
      await waitFor(() => state() === "standby", "the source stands by");
      assertEquals(source.upstream.acknowledged(), 0);
      assertEquals(await runsOf(repo, workflow), []);

      serve.leads = true;
      await waitFor(() => state() === "running", "the source runs again");
      source.upstream.redeliver();
      await waitFor(
        () => source.upstream.acknowledged() === 1,
        "the event that came again is acknowledged",
      );
      assertEquals((await runsOf(repo, workflow)).length, 1);
    }),
});

/** one row per way an event or a run of a source can fail */
const FAILURES: {
  readonly code: string;
  readonly grants?: Grant[];
  readonly total?: unknown;
  readonly filter?: string;
  readonly throws?: "retried" | "for good";
}[] = [
  { code: "forbidden", grants: [EVENT_GRANTS[1]] },
  {
    code: "start_denied",
    grants: [
      EVENT_GRANTS[0],
      { ...EVENT_GRANTS[1], id: crypto.randomUUID(), effect: "deny" },
    ],
  },
  { code: "invalid_payload", total: MARKER },
  { code: "mapping_failed", total: "${{ " + MARKER + " }}" },
  { code: "mapping_failed", filter: "${{ event.body.note > 1 }}" },
  { code: "failed", throws: "retried" },
  { code: "source_gave_up", throws: "for good" },
];

Deno.test({
  name:
    "event source in serve: however an event fails, no event or config text reaches a log, health, audit or the JSON line",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      const records: LogRecord[] = [];
      await configure({
        sinks: { capture: (record: LogRecord) => records.push(record) },
        loggers: [
          { category: [], lowestLevel: "debug", sinks: ["capture"] },
          { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
        ],
        reset: true,
      });
      try {
        for (const [i, failure] of FAILURES.entries()) {
          const { code } = failure;
          using source = registerUpstreamType((inner) =>
            failure.throws
              ? {
                run: () =>
                  Promise.reject(
                    Object.assign(new Error(`refused password ${MARKER}`), {
                      stopSource: failure.throws === "for good",
                    }),
                  ),
              }
              : inner
          );
          const settings = await eventSettings(repo.repoDir, [{
            name: `orders-${i}`,
            type: source.type,
            workflow: workflow.name,
            config: { password: "@env=EVENT_PASSWORD" },
            ...(failure.filter !== undefined ? { filter: failure.filter } : {}),
          }]);
          await withMockedEnv({ EVENT_PASSWORD: MARKER }, async () => {
            await using serve = eventServe(repo, settings, {
              ...(failure.grants ? { grants: failure.grants } : {}),
            });
            serve.host.lead();
            source.upstream.publish(
              { total: failure.total ?? 3, note: MARKER },
              { orderId: `o-${i}` },
            );
            const last = () => serve.host.status()[0];
            await waitFor(
              () =>
                last().state ===
                  (failure.throws === "retried" ? "retrying" : "stopped"),
              `row ${i} (${code}) fails`,
            );
            assertEquals(source.created, [{ password: MARKER }]);
            assertEquals(source.upstream.acknowledged(), 0);
            const audited = serve.audit.filter((event) =>
              event.action === "workflow.event_source.stop"
            );
            assertEquals(audited.length, 1);
            assertEquals(audited[0].principalId, "event-source");
            const lines = serve.jsonLines.map((text) => JSON.parse(text));
            assertEquals(
              lines.map(({ status, code, event }) => [status, code, event]),
              failure.throws === "retried" ? [] : [[
                "event_source_stopped",
                code,
                failure.throws ? undefined : "1",
              ]],
            );
            if (failure.throws) {
              assertStringIncludes(last().lastError ?? "", "refused password");
              assertEquals(
                JSON.stringify(serve.audit).includes("refused password"),
                false,
              );
            }
            const surfaces = {
              health: eventSourceHealth(serve.host.status()),
              audit: serve.audit,
              lines: serve.jsonLines,
              logs: records.map((record) => [
                record.message.map(String).join(""),
                Deno.inspect(record.properties, { depth: 10 }),
              ]),
            };
            for (const [where, held] of Object.entries(surfaces)) {
              const text = JSON.stringify(held);
              const at = text.indexOf(MARKER);
              assertEquals(
                at < 0 ? "" : text.slice(Math.max(0, at - 200), at),
                "",
                `row ${i} (${code}): ${where} holds event or config text`,
              );
            }
          });
        }
        assert(records.length > 0);
        assertEquals(await runsOf(repo, workflow), []);
      } finally {
        await reset();
      }
    }),
});

Deno.test({
  name:
    "event source in serve: a reload says the grant is missing until the policy in force has it, and then the event goes through",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      using source = registerUpstreamType();
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
      }]);
      await using serve = eventServe(repo, settings, {
        grants: [EVENT_GRANTS[1]],
      });
      const reload = () =>
        serve.host.reconcile(configuredEventSources(settings));
      serve.host.lead();
      for (let i = 0; i < 2; i++) {
        const refused = await reload();
        assertEquals(refused.active, 0);
        assertEquals(refused.warnings.length, 1);
        assertStringIncludes(
          refused.warnings[0],
          `signal action on workflow:${workflow.name}`,
        );
        assertStringIncludes(refused.warnings[0], "swamp access reload");
      }
      assertEquals(
        serve.audit.filter(({ outcome }) => outcome !== "success"),
        [],
      );
      source.upstream.publish({ total: 3 }, { orderId: "o-1" });
      await waitFor(
        () => serve.host.status()[0].state === "stopped",
        "the event stops the source",
      );
      assertStringIncludes(
        serve.host.status()[0].lastError ?? "",
        "swamp access reload",
      );

      Object.assign(serve.ctx, {
        policySnapshotLoader: serveCtx(repo, EVENT_GRANTS).policySnapshotLoader,
      });
      assertEquals(await reload(), { active: 1, warnings: [] });
      source.upstream.redeliver();
      await waitFor(
        () => source.upstream.acknowledged() === 1,
        "the event is acknowledged",
      );
    }),
});

/** the filter of the serve guide's example */
async function guideFilter(): Promise<string> {
  const guide = await Deno.readTextFile(
    new URL(
      "../.claude/skills/swamp/references/serve/guide.md",
      import.meta.url,
    ),
  );
  const found = parse(
    guide.slice(guide.indexOf("event-sources:\n")).split("```")[0],
  ) as { "event-sources": { signal: { filter: string } }[] };
  return found["event-sources"][0].signal.filter;
}

Deno.test({
  name:
    "event source in serve: the guide's filter leaves out what the workflow would refuse, so a bad event never stops the source",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      using source = registerUpstreamType();
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
        filter: await guideFilter(),
      }]);
      await using serve = eventServe(repo, settings);
      serve.host.lead();
      const order = { orderId: "o-1" };
      const bad: [unknown, Record<string, string>][] = [
        [{ total: null }, order],
        [{ total: "abc" }, order],
        [{ total: [1] }, order],
        [{}, order],
        [null, order],
        ["abc", order],
        [[1], order],
        [{ total: 1 }, {}],
        [{ total: 1 }, { orderId: "" }],
        [{ total: 1 }, { orderId: "a\nb" }],
        [{ total: 1 }, { orderId: "x".repeat(300) }],
        [{ total: 1 }, { orderId: "${{ event.id }}" }],
      ];
      for (const [body, attributes] of bad) {
        source.upstream.publish(body, attributes);
      }
      source.upstream.publish({ total: 3 }, order);
      await waitFor(
        () =>
          source.upstream.acknowledged() === bad.length + 1 ||
          serve.host.status()[0].state === "stopped",
        "every event is dealt with",
      );
      assertEquals(serve.host.status()[0].lastError, undefined);
      assertEquals((await runsOf(repo, workflow)).length, 1);
    }),
});
