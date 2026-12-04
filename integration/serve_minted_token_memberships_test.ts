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

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { AccessPrincipal } from "../src/domain/access/access_decision_service.ts";
import { GrantBasedAccessDecisionService } from "../src/domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../src/domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../src/domain/access/policy_snapshot_loader.ts";
import { parsePrincipal } from "../src/domain/access/principal.ts";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { DelegationRecord } from "../src/domain/models/access/delegation_model.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  type ServerToken,
} from "../src/domain/models/access/server_token_model.ts";
import { CollectiveRefreshService } from "../src/serve/collective_refresh_service.ts";
import {
  bindAuthenticatedConnection,
  getConnectionCollectives,
  mintedSessionMemberships,
  mintedSessionPrincipals,
  removeConnection,
  updateCollectivesForPrincipal,
} from "../src/serve/handlers/shared.ts";
import {
  MemberMembershipIndex,
  MintedSessionRefresh,
  serverTokensOfPrincipal,
} from "../src/serve/member_membership_index.ts";
import type { OAuthUserInfo } from "../src/serve/oauth_client.ts";
import {
  authenticateServerToken,
  readServerTokenRecord,
} from "../src/serve/token_auth.ts";
import {
  grant,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const ACME = "acme";
const RESOURCE = {
  kind: "workflow" as const,
  name: "deploy",
  fields: { name: "deploy", tags: {}, collective: "" },
};
const ADMIN_RESOURCE = { kind: "access" as const, name: "*", fields: {} };

function grants(memberId: string): Grant[] {
  return [
    // the member may approve on their own; acme's members may run
    grant({
      subject: { kind: "user", name: memberId },
      actions: ["approve"],
      resource: { kind: "workflow", pattern: "*" },
    }),
    grant({
      id: "acme-run",
      subject: { kind: "collective", name: ACME },
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
    }),
    grant({
      id: "acme-admin",
      subject: { kind: "collective", name: ACME },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
    grant({
      id: "deny-acme-approve",
      subject: { kind: "collective", name: ACME },
      effect: "deny",
      actions: ["approve"],
      resource: { kind: "workflow", pattern: "*" },
    }),
  ];
}

async function writeToken(
  repo: ServeRepo,
  token: ServerToken,
): Promise<void> {
  let definition = await repo.repoContext.definitionRepo.findByName(
    SERVER_TOKEN_MODEL_TYPE,
    token.name,
  );
  if (!definition) {
    definition = Definition.create({ name: token.name });
    await repo.repoContext.definitionRepo.save(
      SERVER_TOKEN_MODEL_TYPE,
      definition,
    );
  }
  await repo.repoContext.unifiedDataRepo.save(
    SERVER_TOKEN_MODEL_TYPE,
    definition.id,
    Data.create({
      name: "token-main",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 5,
      tags: { type: "resource", modelName: token.name },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${SERVER_TOKEN_MODEL_TYPE.normalized}:${definition.id}`,
      },
    }),
    new TextEncoder().encode(JSON.stringify(token)),
  );
}

function tokenRecord(
  name: string,
  principalId: string,
  overrides: Partial<ServerToken> = {},
): ServerToken {
  return {
    name,
    state: "active",
    principalId,
    principalEmail: "member@example.com",
    collectives: [],
    groups: [],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    vaultName: "_token-secrets",
    secretKey: `server-token-${name}`,
    ...overrides,
  };
}

interface World {
  repo: ServeRepo;
  memberId: string;
  principalId: string;
  mintedName: string;
  loginName: string;
  index: MemberMembershipIndex;
  service: GrantBasedAccessDecisionService;
  userinfo: { value: OAuthUserInfo | Error };
  refresh: CollectiveRefreshService;
}

/** an OAuth serve's pieces: a member who signed in, and a token minted for them */
async function withWorld(
  fn: (world: World) => Promise<void>,
  links: () => DelegationRecord[] = () => [],
): Promise<void> {
  await withServeRepo(async (repo) => {
    const memberId = `member-${crypto.randomUUID().slice(0, 8)}`;
    const principalId = `user:${memberId}`;
    const mintedName = `minted-${crypto.randomUUID().slice(0, 8)}`;
    const loginName = `login-${crypto.randomUUID().slice(0, 8)}`;
    await writeToken(
      repo,
      tokenRecord(mintedName, principalId, { client: "direct:token" }),
    );
    await writeToken(
      repo,
      tokenRecord(loginName, principalId, {
        client: "direct:cli",
        oauthIdentity: { email: "member@example.com" },
        collectives: [ACME],
      }),
    );
    const index = new MemberMembershipIndex({
      readTokens: (p) => serverTokensOfPrincipal(repo.repoContext, p),
      links,
      isStanding: (record) => record.phase === "issued",
    });
    const service = new GrantBasedAccessDecisionService(
      new PolicySnapshot(grants(memberId), [], createConditionEvaluator()),
      {
        rememberedMemberships: (principal) =>
          index.cached(`user:${principal.principal.id}`)?.remembered,
      },
    );
    const userinfo: { value: OAuthUserInfo | Error } = {
      value: { sub: memberId, email: "", collectives: [ACME], groups: [] },
    };
    const refresh = new CollectiveRefreshService({
      intervalMs: 1,
      oauthProvider: "http://club.invalid",
      groupsField: "groups",
      getUserInfo: () =>
        userinfo.value instanceof Error
          ? Promise.reject(userinfo.value)
          : Promise.resolve(userinfo.value),
      listActiveTokens: async () => {
        const login = await readServerTokenRecord(repo.repoContext, loginName);
        return login.state === "active" ? [{ ...login }] : [];
      },
      getAccessToken: () => Promise.resolve("access-token"),
      updateTokenCollectives: async (name, collectives, groups) => {
        const login = await readServerTokenRecord(repo.repoContext, name);
        await writeToken(repo, { ...login, collectives, groups });
      },
      revokeToken: () => Promise.resolve(),
      updateConnectionCollectives: (p, collectives, groups) => {
        updateCollectivesForPrincipal(p, collectives, groups);
        index.forget(p);
      },
      closeConnectionsForPrincipal: () => {},
    });
    try {
      await fn({
        repo,
        memberId,
        principalId,
        mintedName,
        loginName,
        index,
        service,
        userinfo,
        refresh,
      });
    } finally {
      await refresh.dispose();
    }
  });
}

async function authenticate(world: World, name = world.mintedName) {
  const result = await authenticateServerToken(
    `${name}.secret`,
    world.repo.repoDir,
    world.repo.repoContext,
    null,
    undefined,
    {
      readToken: (n) => readServerTokenRecord(world.repo.repoContext, n),
      readSecret: () => Promise.resolve("secret"),
      memberships: world.index,
    },
  );
  if (!result.ok) throw new Error(result.error);
  return result;
}

async function principalOf(
  world: World,
  name?: string,
): Promise<AccessPrincipal> {
  const auth = await authenticate(world, name);
  return {
    principal: parsePrincipal(auth.principalId),
    collectives: auth.collectives,
    groups: auth.groups,
    client: auth.client,
    delegation: undefined,
  };
}

async function leaveCollective(world: World): Promise<void> {
  world.userinfo.value = {
    sub: world.memberId,
    email: "",
    collectives: [],
    groups: [],
  };
  world.refresh.start();
  await waitFor(
    async () =>
      (await readServerTokenRecord(world.repo.repoContext, world.loginName))
        .collectives.length === 0,
    "the login refresh drops the collective",
  );
  await world.refresh.dispose();
}

Deno.test("minted token memberships: a collective deny refuses the member's minted token as it refuses their sign-in", async () => {
  await withWorld(async (world) => {
    const signIn = await principalOf(world, world.loginName);
    const minted = await principalOf(world);
    assertEquals(minted.collectives, [ACME]);
    for (const principal of [signIn, minted]) {
      assertEquals(
        world.service.decide(principal, "approve", RESOURCE)?.grantId,
        "deny-acme-approve",
      );
      assertEquals(
        world.service.decide(principal, "run", RESOURCE)?.grantId,
        "acme-run",
      );
      // an admin grant written for a collective reaches both, while signed in
      assertEquals(
        world.service.decide(principal, "admin", ADMIN_RESOURCE)?.effect,
        "allow",
      );
    }
  });
});

Deno.test("minted token memberships: leaving the collective on swamp-club takes its grants and denies from the minted token and its open session", async () => {
  await withWorld(async (world) => {
    const socket = {} as WebSocket;
    const minted = await authenticate(world);
    bindAuthenticatedConnection(socket, minted);
    const sessions = new MintedSessionRefresh({
      index: world.index,
      principals: mintedSessionPrincipals,
      current: mintedSessionMemberships,
      apply: (p, c, g) => updateCollectivesForPrincipal(p, c, g, true),
    });
    try {
      await leaveCollective(world);
      // the login's refresh leaves the minted session to its own pass
      assertEquals(getConnectionCollectives(socket), [ACME]);
      await sessions.runOnce();
      assertEquals(getConnectionCollectives(socket), []);

      const after = await principalOf(world);
      assertEquals(after.collectives, []);
      assertEquals(world.service.decide(after, "run", RESOURCE), null);
      // a live sign-in without acme: nothing remembered, so the deny is gone
      assertEquals(
        world.service.decide(after, "approve", RESOURCE)?.effect,
        "allow",
      );
    } finally {
      removeConnection(socket);
    }
  });
});

Deno.test("minted token memberships: once the sign-in ends the minted token loses the collective's grants but its deny still refuses", async () => {
  await withWorld(async (world) => {
    const login = await readServerTokenRecord(
      world.repo.repoContext,
      world.loginName,
    );
    await writeToken(world.repo, {
      ...login,
      state: "revoked",
      revokedAt: new Date().toISOString(),
    });
    const minted = await principalOf(world);
    assertEquals(minted.collectives, []);
    assertEquals(world.service.decide(minted, "run", RESOURCE), null);
    assertEquals(
      world.service.decide(minted, "admin", ADMIN_RESOURCE),
      null,
    );
    assertEquals(
      world.service.decide(minted, "approve", RESOURCE)?.grantId,
      "deny-acme-approve",
    );
  });
});

Deno.test("minted token memberships: when swamp-club cannot be reached the minted token keeps what the sign-in keeps", async () => {
  await withWorld(async (world) => {
    let attempts = 0;
    world.userinfo.value = new Error("Userinfo request failed: 503");
    const original = world.refresh;
    world.refresh = new CollectiveRefreshService({
      intervalMs: 1,
      oauthProvider: "http://club.invalid",
      groupsField: "groups",
      getUserInfo: () => {
        attempts++;
        return Promise.reject(new Error("Userinfo request failed: 503"));
      },
      listActiveTokens: async () => [
        await readServerTokenRecord(world.repo.repoContext, world.loginName),
      ],
      getAccessToken: () => Promise.resolve("access-token"),
      updateTokenCollectives: () => Promise.resolve(),
      revokeToken: () => Promise.resolve(),
      updateConnectionCollectives: () => {},
      closeConnectionsForPrincipal: () => {},
    });
    try {
      world.refresh.start();
      await waitFor(() => attempts >= 2, "two failed userinfo reads");
      await world.refresh.dispose();
      const signIn = await principalOf(world, world.loginName);
      const minted = await principalOf(world);
      assertEquals(minted.collectives, signIn.collectives);
      assertEquals(minted.collectives, [ACME]);
    } finally {
      await world.refresh.dispose();
      world.refresh = original;
    }
  });
});

Deno.test("minted token memberships: a standing link is borrowed before a login", async () => {
  let memberSub = "";
  await withWorld(
    async (world) => {
      memberSub = world.memberId;
      const minted = await principalOf(world);
      assertEquals(minted.collectives, ["linked"]);
      assertEquals(world.service.decide(minted, "run", RESOURCE), null);
    },
    () =>
      memberSub === "" ? [] : [{
        id: "link-1",
        phase: "issued",
        updatedAt: new Date().toISOString(),
        person: {
          sub: memberSub,
          email: "member@example.com",
          collectives: ["linked"],
          groups: [],
        },
      } as unknown as DelegationRecord],
  );
});

Deno.test("minted token memberships: a member who never signed in borrows nothing and no collective deny reaches them", async () => {
  await withWorld(async (world) => {
    const strangerId = `stranger-${crypto.randomUUID().slice(0, 8)}`;
    const name = `minted-${crypto.randomUUID().slice(0, 8)}`;
    await writeToken(
      world.repo,
      tokenRecord(name, `user:${strangerId}`, { client: "direct:token" }),
    );
    const stranger = await principalOf(world, name);
    assertEquals(stranger.collectives, []);
    assertEquals(world.service.decide(stranger, "run", RESOURCE), null);
    assertEquals(
      world.index.cached(`user:${strangerId}`)?.remembered,
      undefined,
    );
  });
});

Deno.test("minted token memberships: with no index registered, as in token mode, the record's memberships stand", async () => {
  await withWorld(async (world) => {
    const result = await authenticateServerToken(
      `${world.mintedName}.secret`,
      world.repo.repoDir,
      world.repo.repoContext,
      null,
      undefined,
      {
        readToken: (n) => readServerTokenRecord(world.repo.repoContext, n),
        readSecret: () => Promise.resolve("secret"),
      },
    );
    assertEquals(result.ok && result.collectives, []);
  });
});
