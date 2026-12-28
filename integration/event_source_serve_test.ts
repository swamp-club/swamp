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
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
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

await initializeLogging({});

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
    "event source in serve: a refusal stops the source, and no event or config text reaches health, audit or the JSON line",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      const marker = "zqmarker";
      for (
        const { grants, code } of [
          { grants: [EVENT_GRANTS[1]], code: "forbidden" },
          {
            grants: [
              EVENT_GRANTS[0],
              {
                ...EVENT_GRANTS[1],
                id: crypto.randomUUID(),
                effect: "deny" as const,
              },
            ],
            code: "start_denied",
            trusted: ["acme"],
          },
          {
            grants: EVENT_GRANTS,
            code: "invalid_payload",
          },
        ]
      ) {
        using source = registerUpstreamType();
        const settings = await eventSettings(repo.repoDir, [{
          name: `orders-${code.replaceAll("_", "-")}`,
          type: source.type,
          workflow: workflow.name,
          config: { password: marker },
        }]);
        await using serve = eventServe(repo, settings, { grants });
        serve.host.lead();
        source.upstream.publish(
          { total: code === "invalid_payload" ? marker : 3, note: marker },
          { orderId: `o-${code}` },
        );
        await waitFor(
          () => serve.host.status()[0].state === "stopped",
          `the source stops on ${code}`,
        );
        assertEquals(source.upstream.acknowledged(), 0);
        const [line] = serve.jsonLines.map((text) => JSON.parse(text));
        assertEquals(line.status, "event_source_stopped");
        assertEquals(line.code, code);
        assertEquals(line.event, "1");
        const shown = JSON.stringify([
          eventSourceHealth(serve.host.status()),
          serve.audit,
          serve.jsonLines,
        ]);
        assertEquals(shown.includes(marker), false, shown);
        assert(
          serve.audit.some((event) =>
            event.action === "workflow.event_source.stop" &&
            event.principalId === "event-source"
          ),
        );
      }
      assertEquals(await runsOf(repo, workflow), []);
    }),
});
