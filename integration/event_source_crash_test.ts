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

/**
 * SIGKILL cannot be delivered in-process, so each case spawns a child deno
 * program (not the swamp CLI) that hosts the source as serve does
 */

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { sweepSignalStarts } from "../src/serve/signal_start.ts";
import {
  eventServe,
  eventSettings,
  orderWorkflow,
  registerUpstreamType,
  runsOf,
} from "./event_source_serve_harness.ts";
import { onThisHost, runChildAndKill, src } from "./killed_writer_host.ts";
import { withServeRepo } from "./serve_request_harness.ts";

await initializeLogging({});

const opts = { sanitizeOps: false, sanitizeResources: false };

/** emits one event, and is ready once its run is claimed or its emit resolved */
function hostChild(
  repoDir: string,
  workflow: string,
  dieAt: "claimed" | "recorded",
): string {
  return `
import ${JSON.stringify(src("src/domain/models/models.ts"))};
import { initializeLogging } from ${
    JSON.stringify(src("src/infrastructure/logging/logger.ts"))
  };
import { requireInitializedRepoUnlocked } from ${
    JSON.stringify(src("src/cli/repo_context.ts"))
  };
import { ModelType } from ${
    JSON.stringify(src("src/domain/models/model_type.ts"))
  };
import { eventServe, eventSettings, registerUpstreamType } from ${
    JSON.stringify(src("integration/event_source_serve_harness.ts"))
  };

// A pending promise alone lets Deno exit; only the parent's SIGKILL may end this.
setInterval(() => {}, 1000);
await initializeLogging({});
${onThisHost()}
const DIE_AT = ${JSON.stringify(dieAt)};
const ready = (value) => {
  console.log("READY " + JSON.stringify(value));
  return new Promise(() => {});
};
const opened = await requireInitializedRepoUnlocked({
  repoDir: ${JSON.stringify(repoDir)},
  outputMode: "json",
});
const repo = { ...opened, modelType: ModelType.create("test/unused") };
const source = registerUpstreamType((inner) => ({
  run: ({ emit, signal }) =>
    inner.run({
      signal,
      emit: async (event) => {
        await emit(event);
        await ready({});
      },
    }),
}));
const settings = await eventSettings(repo.repoDir, [{
  type: source.type,
  workflow: ${JSON.stringify(workflow)},
}]);
const serve = eventServe(repo, settings, {
  adjust: (ctx) => {
    if (DIE_AT !== "claimed") return;
    const runs = ctx.repoContext.workflowRunRepo;
    ctx.repoContext.workflowRunRepo = new Proxy(runs, {
      get(of, name) {
        const member = Reflect.get(of, name, of);
        if (typeof member !== "function") return member;
        return name === "save" ? () => ready({}) : member.bind(of);
      },
    });
  },
});
serve.host.lead();
source.upstream.publish({ total: 3 }, { orderId: "o-1" });
await new Promise(() => {});
`;
}

for (const dieAt of ["claimed", "recorded"] as const) {
  Deno.test({
    name:
      `event source crash: a serve killed after its event's run was ${dieAt} and before the acknowledgement leaves one run once the event comes again (POSIX)`,
    ignore: Deno.build.os === "windows",
    ...opts,
    fn: () =>
      withServeRepo(async (repo) => {
        const workflow = await orderWorkflow(repo);
        await runChildAndKill(hostChild(repo.repoDir, workflow.name, dieAt));
        assertEquals(
          (await runsOf(repo, workflow)).length,
          dieAt === "claimed" ? 0 : 1,
        );

        using source = registerUpstreamType();
        const settings = await eventSettings(repo.repoDir, [{
          type: source.type,
          workflow: workflow.name,
        }]);
        await using serve = eventServe(repo, settings);
        serve.host.lead();
        source.upstream.publish({ total: 3 }, { orderId: "o-1" });
        if (dieAt === "claimed") {
          await waitFor(
            () => serve.host.status()[0].waiting?.code === "run_not_recorded",
            "the event waits for the run the killed serve claimed",
          );
          assertEquals(source.upstream.acknowledged(), 0);
          await sweepSignalStarts(serve.ctx, new Date(), {
            ownerAlive: (owner) =>
              Promise.resolve(owner.instanceId === serve.ctx.instanceId),
          });
        }
        await waitFor(
          () => source.upstream.acknowledged() === 1,
          "the event is acknowledged",
        );
        const runs = await runsOf(repo, workflow);
        assertEquals(runs.map((run) => run.inputs), [{
          order: "o-1",
          total: 3,
        }]);
        assertEquals(runs[0].initiatedBy, "service:event-source");
      }),
  });
}
