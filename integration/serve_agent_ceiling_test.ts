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
import type { AgentLookup } from "../src/domain/access/agent_ceiling.ts";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { createVault } from "./serve_run_vault_scope_harness.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveData,
  saveModel,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

/** a process's first search can outlast the harness's default on a busy host */
const FIRST_SEARCH_TIMEOUT_MS = 60_000;

function reading(...resources: string[]): AgentLookup {
  const ceiling = Ceiling.parse({
    version: 1,
    ceiling: resources.map((resource) => ({ actions: ["read"], resource })),
  });
  return { standingOf: () => ({ kind: "active", ceiling }) };
}

function ask(
  repo: ServeRepo,
  grants: Grant[],
  agents: AgentLookup,
  type: string,
  payload: Record<string, unknown>,
  agent: string | null = "helper",
): Promise<Frame[]> {
  return sendRequest(
    createServeCtx(repo, grants, { agents }),
    { type, id: crypto.randomUUID(), payload },
    CALLER,
    {
      ...(agent === null ? {} : { agent }),
      awaitRuns: false,
      timeoutMs: FIRST_SEARCH_TIMEOUT_MS,
    },
  );
}

const refused = (frames: Frame[]) =>
  errorFrame(frames)?.error?.code === "unauthorized";

const mentions = (frames: Frame[], text: string) =>
  JSON.stringify(frames).includes(text);

Deno.test("agent ceiling: an admin's agent sees through data.query, data.get and model.search only what its ceiling names", async () => {
  await withServeRepo(async (repo) => {
    await saveData(repo, await saveModel(repo, "open-one"), "open-item");
    await saveData(repo, await saveModel(repo, "closed-one"), "closed-item");
    const agents = reading("data:open-*", "model:open-*");
    const query = { predicate: 'name != ""' };

    const direct = await ask(
      repo,
      [ADMIN],
      agents,
      "data.query",
      query,
      null,
    );
    assert(
      mentions(direct, "open-item") && mentions(direct, "closed-item"),
      JSON.stringify(direct),
    );

    const asked = await ask(repo, [ADMIN], agents, "data.query", query);
    assert(mentions(asked, "open-item"), JSON.stringify(asked));
    assert(!mentions(asked, "closed-item"));

    const found = await ask(repo, [ADMIN], agents, "model.search", {});
    assert(mentions(found, "open-one"), JSON.stringify(found));
    assert(!mentions(found, "closed-one"));

    const get = (modelIdOrName: string, dataName: string) =>
      ask(repo, [ADMIN], agents, "data.get", { modelIdOrName, dataName });
    assert(!refused(await get("open-one", "open-item")));
    assert(refused(await get("closed-one", "closed-item")));
  });
});

Deno.test("agent ceiling: a wide agent still reads no more than its caller", async () => {
  await withServeRepo(async (repo) => {
    await saveData(repo, await saveModel(repo, "mine"), "my-item");
    await saveData(repo, await saveModel(repo, "theirs"), "their-item");
    const frames = await ask(
      repo,
      [grant({
        actions: ["read"],
        resource: { kind: "data", pattern: "mine" },
      })],
      reading("data:*", "model:*", "workflow:*"),
      "data.query",
      { predicate: 'name != ""' },
    );
    assert(mentions(frames, "my-item"), JSON.stringify(frames));
    assert(!mentions(frames, "their-item"));
  });
});

Deno.test("agent ceiling: an admin's agent can't run, write or read the control plane", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "open-one");
    await saveWorkflow(repo, "flow", model);
    await createVault(repo.repoDir, "erp", "s3cret");
    const agents = reading("data:*", "model:*", "workflow:*");
    for (
      const [type, payload] of [
        ["workflow.run", { workflowIdOrName: "flow" }],
        ["workflow.delete", { workflowIdOrName: "flow" }],
        ["model.delete", { modelIdOrName: "open-one" }],
        ["access.token.list", {}],
        ["access.grant.list", {}],
        ["vault.describe", { vaultNameOrId: "erp" }],
        ["vault.list-keys", { vaultNameOrId: "erp" }],
      ] as const
    ) {
      const frames = await ask(repo, [ADMIN], agents, type, payload);
      assert(refused(frames), `${type}: ${JSON.stringify(frames)}`);
    }
    const direct = await ask(repo, [ADMIN], agents, "vault.search", {}, null);
    assert(mentions(direct, "erp"), JSON.stringify(direct));
    const vaults = await ask(repo, [ADMIN], agents, "vault.search", {});
    assert(!mentions(vaults, "erp"), JSON.stringify(vaults));
  });
});

Deno.test("agent ceiling: an agent serve does not know reads nothing", async () => {
  await withServeRepo(async (repo) => {
    await saveData(repo, await saveModel(repo, "open-one"), "open-item");
    const frames = await ask(
      repo,
      [ADMIN],
      { standingOf: () => ({ kind: "unknown" }) },
      "data.query",
      { predicate: 'name != ""' },
    );
    assertEquals(refused(frames), true);
  });
});

Deno.test("agent ceiling: a ceiling naming run gives an admin's agent no run through a handler's own admin fallback", async () => {
  await withServeRepo(async (repo) => {
    await saveWorkflow(repo, "flow", await saveModel(repo, "open-one"));
    const ceiling = Ceiling.parse({
      version: 1,
      ceiling: [
        {
          actions: ["read", "run", "approve", "signal"],
          resource: "workflow:*",
        },
        { actions: ["read", "run"], resource: "model:*" },
      ],
    });
    const agents: AgentLookup = {
      standingOf: () => ({ kind: "active", ceiling }),
    };
    for (
      const [type, payload] of [
        ["workflow.run", { workflowIdOrName: "flow" }],
        ["model.method.run", { modelIdOrName: "open-one", methodName: "run" }],
      ] as const
    ) {
      const frames = await ask(repo, [ADMIN], agents, type, payload);
      assert(refused(frames), `${type}: ${JSON.stringify(frames)}`);
    }
  });
});
