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
import { Ceiling } from "../domain/access/ceiling.ts";
import type { DelegationRecord } from "../domain/models/access/delegation_model.ts";
import type { DelegationRouteDeps } from "./delegation_routes.ts";
import { startDelegationLink } from "./delegation_link_starter.ts";
import {
  type ServeLinkClient,
  ServeLinkError,
  type StartLinkRequest,
} from "./serve_link_client.ts";

const WIDE = Ceiling.parse({
  version: 1,
  ceiling: [{ resource: "workflow:*", actions: ["read", "run"] }],
});
const NARROW = Ceiling.parse({
  version: 1,
  ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
});
const EXTERNAL = {
  platform: "mcp",
  teamId: "mcp-local",
  userId: "u1",
  display: "A local MCP client",
  workspace: "serve.test",
};
const OAUTH = {
  clientId: "local.x",
  confidential: false,
  redirectUri: "http://127.0.0.1:6274/cb",
  codeChallenge: "a".repeat(43),
  resource: "http://serve.test/mcp",
  browserHash: `sha256:${"b".repeat(64)}`,
};

function rig(options: {
  features?: string[];
  startError?: ServeLinkError;
  pending?: DelegationRecord[];
  teamOk?: boolean;
} = {}) {
  const created: DelegationRecord[] = [];
  const starts: StartLinkRequest[] = [];
  const client = {
    capabilities: () =>
      Promise.resolve({
        version: 1,
        features: options.features ?? ["return-to"],
      }),
    start: (request: StartLinkRequest) => {
      starts.push(request);
      if (options.startError) return Promise.reject(options.startError);
      return Promise.resolve({
        requestId: "request-1",
        consentUrl: "https://club.test/link?code=c",
        digest: "d",
        expiresIn: 600,
        interval: 5,
      });
    },
  } as unknown as ServeLinkClient;
  const deps = {
    integrations: {
      standingOf: () => ({ kind: "active", ceiling: WIDE }),
      credentialOf: () => ({
        name: "Local",
        credentialHash: "x",
        requireEmailMatch: false,
      }),
    },
    directory: {
      all: () => options.pending ?? [],
      supersededBy: () => undefined,
    },
    store: {
      create: (record: DelegationRecord) => {
        created.push(record);
        return Promise.resolve();
      },
      transition: () => Promise.resolve(null),
    },
    client: () => client,
    capability: () =>
      Promise.resolve(
        options.teamOk === false
          ? { ok: false, instances: ["old"] }
          : { ok: true },
      ),
  } as unknown as DelegationRouteDeps;
  return { deps, created, starts };
}

function input(extra: Record<string, unknown> = {}) {
  return {
    integration: { id: "mcp-local", requireEmailMatch: false },
    external: EXTERNAL,
    ceiling: NARROW,
    sourceIp: "10.0.0.1",
    pendingCap: 2,
    ...extra,
  };
}

Deno.test("startDelegationLink: an MCP sign-in sends returnTo and stores its oauth block under the chosen id", async () => {
  const { deps, created, starts } = rig();
  const id = crypto.randomUUID();
  const result = await startDelegationLink(
    input({
      oauth: OAUTH,
      id,
      returnTo: "http://serve.test/oauth/consent/return",
    }),
    deps,
  );
  assert(result.ok);
  assertEquals(starts[0]?.returnTo, "http://serve.test/oauth/consent/return");
  assertEquals(created[0]?.id, id);
  assertEquals(created[0]?.oauth?.clientId, "local.x");
  assertEquals(result.consentUrl, "https://club.test/link?code=c");
});

Deno.test("startDelegationLink: a swamp-club without return-to refuses an MCP sign-in, never a credential link", async () => {
  const mcp = rig({ features: [] });
  const refused = await startDelegationLink(
    input({ oauth: OAUTH, returnTo: "http://serve.test/oauth/consent/return" }),
    mcp.deps,
  );
  assert(!refused.ok);
  assertEquals(refused.failure.code, "links_require_return_to");
  assertEquals(mcp.starts.length, 0);

  const link = rig({ features: [] });
  assert((await startDelegationLink(input(), link.deps)).ok);
});

Deno.test("startDelegationLink: a ceiling wider than the integration's, an unready team and swamp-club refusals are refused", async () => {
  const wide = await startDelegationLink(
    input({
      ceiling: Ceiling.parse({
        version: 1,
        ceiling: [{ resource: "workflow:*", actions: ["approve"] }],
      }),
    }),
    rig().deps,
  );
  assert(!wide.ok);
  assertEquals(wide.failure.code, "ceiling_too_wide");

  const team = await startDelegationLink(input(), rig({ teamOk: false }).deps);
  assert(!team.ok);
  assertEquals(team.failure.code, "team_not_ready");

  const plan = await startDelegationLink(
    input(),
    rig({ startError: new ServeLinkError("requires_plan", "needs a plan") })
      .deps,
  );
  assert(!plan.ok);
  assertEquals(plan.failure.code, "links_require_plan");
});

Deno.test("startDelegationLink: MCP sign-ins and credential links count against separate pending caps", async () => {
  const pendingOAuth = [1, 2].map((n) => ({
    id: `p${n}`,
    integrationId: "mcp-local",
    phase: "awaiting_consent",
    external: { ...EXTERNAL, userId: `p${n}` },
    oauth: OAUTH,
  })) as unknown as DelegationRecord[];
  const full = await startDelegationLink(
    input({ oauth: OAUTH, returnTo: "http://serve.test/r" }),
    rig({ pending: pendingOAuth }).deps,
  );
  assert(!full.ok);
  assertEquals(full.failure.code, "too_many_pending");
  assert(
    (await startDelegationLink(input(), rig({ pending: pendingOAuth }).deps))
      .ok,
  );
});
