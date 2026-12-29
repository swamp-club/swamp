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

import { assert, assertEquals, assertThrows } from "@std/assert";
import type { AgentLookup } from "../src/domain/access/agent_ceiling.ts";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { createAgentRequester } from "../src/serve/agent/agent_request.ts";
import { CATALOG_TOOLS } from "../src/serve/agent/request_catalog.ts";
import {
  AgentToolSession,
  REPO_SEARCH,
  type ToolOutcome,
} from "../src/serve/agent/tool_session.ts";
import {
  type RepoOverview,
  repoOverview,
} from "../src/serve/agent/vocabulary.ts";
import type { HttpCaller } from "../src/serve/http_caller_auth.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  saveData,
  saveModel,
  saveRun,
  saveWorkflow,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

const EVERYTHING = ["data:*", "model:*", "workflow:*", "workspace:*"];

function reading(...resources: string[]): AgentLookup {
  const ceiling = Ceiling.parse({
    version: 1,
    ceiling: resources.map((resource) => ({ actions: ["read"], resource })),
  });
  return { standingOf: () => ({ kind: "active", ceiling }) };
}

const PERSON: HttpCaller = {
  access: {
    principal: CALLER,
    collectives: [],
    groups: [],
    sourceIp: "127.0.0.1",
    client: undefined,
    delegation: undefined,
    agent: undefined,
  },
  principal: "user:caller",
};

function requester(ctx: ConnectionContext, caller: HttpCaller = PERSON) {
  return createAgentRequester({ ctx }, {
    agent: "helper",
    caller,
    sourceIp: "127.0.0.1",
    signal: new AbortController().signal,
  });
}

function sessionOn(
  repo: ServeRepo,
  grants: Grant[],
  agents: AgentLookup = reading(...EVERYTHING),
): AgentToolSession {
  return new AgentToolSession(
    requester(createServeCtx(repo, grants, { agents })),
  );
}

const replyOf = (outcome: ToolOutcome) => {
  assert(outcome.ok, outcome.text);
  // deno-lint-ignore no-explicit-any
  return JSON.parse(outcome.text) as any;
};

Deno.test(
  "agent tools: every tool the catalog offers answers from a real repo",
  async () => {
    await withServeRepo(async (repo) => {
      const model = await saveModel(repo, "api");
      await saveData(repo, model, "status");
      const workflow = await saveWorkflow(repo, "deploy", model);
      const run = await saveRun(repo, workflow);
      const session = sessionOn(repo, [ADMIN]);
      const args: Record<string, unknown> = {
        data_query: { predicate: 'modelName == "api"' },
        data_get: { modelIdOrName: "api", dataName: "status" },
        data_list: { modelIdOrName: "api" },
        data_versions: { modelIdOrName: "api", dataName: "status" },
        behavior_get: { modelIdOrName: "api" },
        access_can_i: { action: "read", resource: "model:api" },
        behavior_type_describe: { typeArg: repo.modelType.normalized },
        workflow_get: { workflowIdOrName: "deploy" },
        workflow_run_get: { workflowIdOrName: run.id },
      };
      // answered with the handler's own reason: this repo has none of these
      const nothingToFind: Record<string, unknown> = {
        behavior_method_describe: { modelIdOrName: "api", methodName: "none" },
        behavior_lifecycle_history: { modelIdOrName: "api" },
        behavior_run_get: { outputIdOrModelName: "api" },
        behavior_run_data: { outputIdArg: crypto.randomUUID() },
        behavior_run_logs: { outputIdOrModelName: "api" },
        workflow_run_logs: { runIdOrWorkflow: run.id },
        report_get: { reportName: "none" },
        report_type_describe: { reportName: "none" },
      };
      const shown = Deno.env.get("SHOW_REPLIES") !== undefined;
      for (const { tool, request } of CATALOG_TOOLS) {
        const outcome = await session.call(
          tool,
          args[tool] ?? nothingToFind[tool] ?? {},
        );
        if (shown) console.log(tool, outcome.ok, outcome.text.slice(0, 700));
        assertEquals(outcome.request, request);
        if (nothingToFind[tool] === undefined) assert(outcome.ok, outcome.text);
        assert(!outcome.text.includes("still_working"), tool);
        assert(!outcome.text.includes(repo.repoDir), `${tool} names a path`);
      }
    });
  },
);

Deno.test(
  "agent tools: two people asking the same thing through one agent each get their own answer",
  async () => {
    await withServeRepo(async (repo) => {
      await saveData(repo, await saveModel(repo, "open-one"), "open-item");
      await saveData(repo, await saveModel(repo, "closed-one"), "closed-item");
      const member = [
        grant({
          actions: ["read"],
          resource: { kind: "data", pattern: "open-*" },
        }),
      ];
      const query = { predicate: 'name != ""', select: "name" };
      const admin = await sessionOn(repo, [ADMIN]).call("data_query", query);
      assert(admin.text.includes("open-item"));
      assert(admin.text.includes("closed-item"));
      const narrow = await sessionOn(repo, member).call("data_query", query);
      assert(narrow.text.includes("open-item"), narrow.text);
      assert(!narrow.text.includes("closed-item"));
    });
  },
);

Deno.test(
  "agent tools: repo_search finds behaviors and workflows, and only those the agent may read",
  async () => {
    await withServeRepo(async (repo) => {
      const model = await saveModel(repo, "billing-api");
      await saveModel(repo, "billing-secret");
      await saveWorkflow(repo, "billing-deploy", model);
      const session = sessionOn(
        repo,
        [ADMIN],
        reading("model:billing-api", "workflow:*"),
      );
      const found = replyOf(
        await session.call(REPO_SEARCH, {
          query: "why did the billing run fail",
        }),
      );
      assertEquals(
        found.behaviors.map((b: { name: string }) => b.name),
        ["billing-api"],
      );
      assertEquals(
        found.workflows.map((w: { name: string }) => w.name),
        ["billing-deploy"],
      );
      assertEquals(found.notRead, undefined);
    });
  },
);

Deno.test(
  "agent tools: a caller who may read nothing gets an empty overview, not an error",
  async () => {
    await withServeRepo(async (repo) => {
      await saveModel(repo, "api");
      const overview = (grants: Grant[]): Promise<RepoOverview> =>
        repoOverview(requester(
          createServeCtx(repo, grants, { agents: reading(...EVERYTHING) }),
        ));
      const none = await overview([]);
      assertEquals(none.counts, { behaviors: 0, workflows: 0 });
      assertEquals(none.notRead, undefined);
      const all = await overview([ADMIN]);
      assertEquals(all.behaviorTypes[repo.modelType.normalized], ["api"]);
    });
  },
);

Deno.test(
  "agent tools: access_can_i gives the person's verdict and the agent's, and nothing of any grant",
  async () => {
    await withServeRepo(async (repo) => {
      await saveWorkflow(repo, "deploy", await saveModel(repo, "api"));
      const grants = [
        grant({
          actions: ["run"],
          resource: { kind: "workflow", pattern: "dep*" },
          condition: 'name != "a-private-name"',
        }),
      ];
      const session = sessionOn(repo, grants, reading("workflow:*"));
      const ask = async (action: string, resource: string) =>
        replyOf(await session.call("access_can_i", { action, resource }));
      // the whole reply, so a field added to it fails here
      assertEquals(await ask("run", "workflow:deploy"), {
        action: "run",
        resource: "workflow:deploy",
        callerMay: "yes",
        agentMay: "no",
      });
      assertEquals((await ask("approve", "vault:erp")).callerMay, "no");

      const admin = sessionOn(repo, [ADMIN], reading("workflow:deploy"));
      const read = replyOf(
        await admin.call("access_can_i", {
          action: "read",
          resource: "workflow:deploy",
        }),
      );
      assertEquals([read.callerMay, read.agentMay], ["yes", "yes"]);

      const list = await session.call("access_can_i", {});
      assertEquals([list.ok, list.request], [false, undefined]);
    });
  },
);

Deno.test(
  "agent tools: an agent's own connection is refused the list of grants, whatever tool sends it",
  async () => {
    await withServeRepo(async (repo) => {
      const request = requester(
        createServeCtx(repo, [ADMIN], { agents: reading(...EVERYTHING) }),
      );
      const reply = await request("access.can-i", {});
      assertEquals(reply.ok ? "" : reply.code, "invalid_request");
    });
  },
);

Deno.test(
  "agent tools: a mistaken call is told what was wrong with it",
  async () => {
    await withServeRepo(async (repo) => {
      await saveModel(repo, "api");
      const session = sessionOn(repo, [ADMIN]);
      const cel = await session.call("data_query", { predicate: "name ==" });
      assertEquals(cel.ok, false);
      assert(
        /data_query_failed: .*(CEL|expression|Unexpected|syntax)/i.test(
          cel.text,
        ),
        cel.text,
      );
      const method = await session.call("behavior_method_describe", {
        modelIdOrName: "api",
        methodName: "none",
      });
      assert(method.text.includes("none"), method.text);
    });
  },
);

Deno.test("agent tools: a withheld request is never sent", async () => {
  await withServeRepo(async (repo) => {
    let sent = 0;
    const request = createAgentRequester({
      ctx: createServeCtx(repo, [ADMIN], { agents: reading(...EVERYTHING) }),
      dispatch: () => {
        sent++;
        return Promise.resolve();
      },
    }, {
      agent: "helper",
      caller: PERSON,
      sourceIp: "127.0.0.1",
      signal: new AbortController().signal,
    });
    for (const type of ["workflow.run", "vault.read-secret"] as const) {
      const reply = await request(type, {});
      assertEquals(reply.ok ? "" : reply.code, "not_offered");
    }
    assertEquals(sent, 0);
  });
});

Deno.test(
  "agent tools: nothing acts for an agent, for no one, or on a serve with no authentication",
  async () => {
    await withServeRepo((repo) => {
      const ctx = createServeCtx(repo, [ADMIN]);
      const as = (access: Partial<HttpCaller["access"]>): HttpCaller => ({
        ...PERSON,
        access: { ...PERSON.access, ...access },
      });
      assertThrows(
        () => requester(ctx, as({ agent: "other" })),
        Error,
        "another",
      );
      assertThrows(
        () => requester(ctx, as({ principal: null })),
        Error,
        "caller",
      );
      const open = {
        ...ctx,
        authConfig: { ...ctx.authConfig, mode: "none" },
      } as ConnectionContext;
      assertThrows(() => requester(open), Error, "authentication");
      return Promise.resolve();
    });
  },
);

Deno.test(
  "agent tools: an unknown argument is refused, and nothing is sent",
  async () => {
    await withServeRepo(async (repo) => {
      const session = new AgentToolSession(
        requester(
          createServeCtx(repo, [ADMIN], { agents: reading(...EVERYTHING) }),
        ),
      );
      const adopt = await session.call("behavior_search", {
        state: ["ready"],
        adopt: true,
      });
      assertEquals([adopt.ok, adopt.request], [false, undefined]);
      assert(adopt.text.includes("adopt"), adopt.text);
    });
  },
);

Deno.test(
  "agent tools: a run id with a behavior is refused, never answered with the newest version",
  async () => {
    await withServeRepo(async (repo) => {
      const model = await saveModel(repo, "api");
      await saveData(repo, model, "status");
      const session = sessionOn(repo, [ADMIN]);
      const runId = crypto.randomUUID();
      for (
        const [tool, args] of [
          ["data_get", { modelIdOrName: "api", dataName: "status", runId }],
          ["data_list", { modelIdOrName: "api", runId }],
        ] as const
      ) {
        const outcome = await session.call(tool, args);
        assertEquals(outcome.ok, false);
        assert(
          outcome.text.includes(`workflowRunId == "${runId}"`),
          outcome.text,
        );
      }
    });
  },
);
