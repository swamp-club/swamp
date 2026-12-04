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
import type { DelegationRecord } from "../domain/models/access/delegation_model.ts";
import type { ServerToken } from "../domain/models/access/server_token_model.ts";
import {
  borrowsMemberships,
  isMintedForMember,
  MemberMembershipIndex,
  MintedSessionRefresh,
  tokenMemberships,
} from "./member_membership_index.ts";

const MEMBER = "user:member-sub";

function login(overrides: Partial<ServerToken> = {}): ServerToken {
  return {
    name: `login-${crypto.randomUUID()}`,
    state: "active",
    principalId: MEMBER,
    principalEmail: "member@example.com",
    oauthIdentity: { email: "member@example.com" },
    client: "direct:cli",
    collectives: ["acme"],
    groups: ["approvers"],
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "_token-secrets",
    secretKey: "server-token-login",
    ...overrides,
  };
}

function link(
  collectives: string[],
  overrides: Record<string, unknown> = {},
): DelegationRecord {
  return {
    id: crypto.randomUUID(),
    phase: "issued",
    updatedAt: "2026-01-02T00:00:00.000Z",
    person: {
      sub: "member-sub",
      email: "member@example.com",
      collectives,
      groups: [],
    },
    ...overrides,
  } as unknown as DelegationRecord;
}

function index(
  tokens: () => ServerToken[],
  links: () => DelegationRecord[] = () => [],
  options: { now?: () => number; reads?: { count: number } } = {},
): MemberMembershipIndex {
  return new MemberMembershipIndex({
    readTokens: (principalId) => {
      if (options.reads) options.reads.count++;
      return Promise.resolve(
        tokens().filter((t) => t.principalId === principalId),
      );
    },
    links,
    isStanding: (record) => record.phase === "issued",
    now: options.now,
  });
}

Deno.test("MemberMembershipIndex.resolve: a standing link wins over a login", async () => {
  const result = await index(() => [login()], () => [link(["linked"])])
    .resolve(MEMBER);
  assertEquals(result.live, {
    collectives: ["linked"],
    groups: [],
    source: "link",
  });
});

Deno.test("MemberMembershipIndex.resolve: only tokens a login issued count, never another minted token", async () => {
  const result = await index(() => [
    login({ oauthIdentity: undefined, collectives: ["minted"] }),
  ]).resolve(MEMBER);
  assertEquals(result, {});
});

Deno.test("MemberMembershipIndex.resolve: an ended link and a revoked login leave the latest as remembered", async () => {
  const result = await index(
    () => [
      login({
        state: "revoked",
        revokedAt: "2026-03-01T00:00:00.000Z",
        collectives: ["from-login"],
      }),
    ],
    () => [
      link(["from-link"], {
        phase: "ended",
        ended: { at: "2026-02-01T00:00:00.000Z" },
      }),
    ],
  ).resolve(MEMBER);
  assertEquals(result, {
    remembered: { collectives: ["from-login"], groups: ["approvers"] },
  });
});

Deno.test("MemberMembershipIndex.resolve: an expired login is not live", async () => {
  const result = await index(() => [
    login({ expiresAt: "2026-01-05T00:00:00.000Z" }),
  ]).resolve(MEMBER);
  assertEquals(result.live, undefined);
  assertEquals(result.remembered?.collectives, ["acme"]);
});

Deno.test("MemberMembershipIndex.resolve: a principal that is not a user borrows nothing", async () => {
  const reads = { count: 0 };
  assertEquals(
    await index(() => [login({ principalId: "worker:w1" })], undefined, {
      reads,
    }).resolve("worker:w1"),
    {},
  );
  assertEquals(reads.count, 0);
});

Deno.test("MemberMembershipIndex.resolve: logins are read again only after the cache window or a forget", async () => {
  let now = 0;
  let tokens = [login()];
  const reads = { count: 0 };
  const idx = index(() => tokens, undefined, { now: () => now, reads });
  await idx.resolve(MEMBER);
  tokens = [login({ collectives: ["changed"] })];
  now = 29_999;
  assertEquals((await idx.resolve(MEMBER)).live?.collectives, ["acme"]);
  now = 30_000;
  assertEquals((await idx.resolve(MEMBER)).live?.collectives, ["changed"]);
  tokens = [login({ collectives: ["again"] })];
  idx.forget(MEMBER);
  assertEquals((await idx.resolve(MEMBER)).live?.collectives, ["again"]);
  assertEquals(reads.count, 3);
});

Deno.test("MemberMembershipIndex.cached: reads links live, and is undefined before a resolve", async () => {
  let links = [link(["first"])];
  const idx = index(() => [], () => links);
  assertEquals(idx.cached(MEMBER), undefined);
  await idx.resolve(MEMBER);
  links = [link(["second"])];
  assertEquals(idx.cached(MEMBER)?.live?.collectives, ["second"]);
  links = [];
  assertEquals(idx.cached(MEMBER), {});
});

Deno.test("isMintedForMember: a user token no login issued", () => {
  assertEquals(isMintedForMember({ name: "tok", principalId: MEMBER }), true);
  assertEquals(
    isMintedForMember({
      name: "tok",
      principalId: MEMBER,
      oauthIdentity: { email: "member@example.com" },
    }),
    false,
  );
  assertEquals(
    isMintedForMember({ name: "oauth-1a2b3c4d", principalId: MEMBER }),
    false,
  );
  assertEquals(
    isMintedForMember({ name: "tok", principalId: "worker:w" }),
    false,
  );
});

Deno.test("borrowsMemberships: a delegated session never borrows", () => {
  assertEquals(
    borrowsMemberships({ tokenName: "tok", principalId: MEMBER }),
    true,
  );
  assertEquals(
    borrowsMemberships({
      tokenName: "tok",
      principalId: MEMBER,
      delegation: "d-1",
    }),
    false,
  );
});

function refresh(
  tokens: () => ServerToken[],
  sessions: Map<string, { collectives: string[]; groups: string[] }[]>,
  applied: [string, readonly string[], readonly string[]][],
): MintedSessionRefresh {
  return new MintedSessionRefresh({
    index: index(tokens, undefined, { now: () => 0 }),
    principals: () => sessions.keys(),
    current: (p) => sessions.get(p) ?? [],
    apply: (p, c, g) => applied.push([p, c, g]),
  });
}

Deno.test("MintedSessionRefresh.runOnce: updates a minted session whose member's memberships changed", async () => {
  const applied: [string, readonly string[], readonly string[]][] = [];
  const sessions = new Map([[MEMBER, [{ collectives: ["old"], groups: [] }]]]);
  await refresh(() => [login()], sessions, applied).runOnce();
  assertEquals(applied, [[MEMBER, ["acme"], ["approvers"]]]);
});

Deno.test("MintedSessionRefresh.runOnce: leaves a session alone when nothing changed", async () => {
  const applied: [string, readonly string[], readonly string[]][] = [];
  const sessions = new Map([[MEMBER, [{
    collectives: ["acme"],
    groups: ["approvers"],
  }]]]);
  await refresh(() => [login()], sessions, applied).runOnce();
  assertEquals(applied, []);
});

Deno.test("MintedSessionRefresh.runOnce: a member's sign-in ending takes the memberships away", async () => {
  const applied: [string, readonly string[], readonly string[]][] = [];
  const sessions = new Map([[MEMBER, [{ collectives: ["acme"], groups: [] }]]]);
  await refresh(() => [], sessions, applied).runOnce();
  assertEquals(applied, [[MEMBER, [], []]]);
});

Deno.test("MintedSessionRefresh.runOnce: a stream whose memberships changed before the first pass is ended", async () => {
  const applied: [string, readonly string[], readonly string[]][] = [];
  // the stream opened with acme; the member has since left it
  const sessions = new Map([[MEMBER, [{ collectives: ["acme"], groups: [] }]]]);
  await refresh(() => [], sessions, applied).runOnce();
  assertEquals(applied, [[MEMBER, [], []]]);
});

Deno.test("MintedSessionRefresh.runOnce: updates when any one of a member's minted sessions differs", async () => {
  const applied: [string, readonly string[], readonly string[]][] = [];
  const sessions = new Map([[MEMBER, [
    { collectives: ["acme"], groups: ["approvers"] },
    { collectives: [], groups: [] },
  ]]]);
  await refresh(() => [login()], sessions, applied).runOnce();
  assertEquals(applied, [[MEMBER, ["acme"], ["approvers"]]]);
});

Deno.test("MemberMembershipIndex.resolve: a login token from before oauthIdentity counts as a login by its name", async () => {
  const result = await index(() => [
    login({ name: "oauth-1a2b3c4d", oauthIdentity: undefined }),
  ]).resolve(MEMBER);
  assertEquals(result.live?.collectives, ["acme"]);
});

Deno.test("MemberMembershipIndex.forget: keeps answering with what it read until the next resolve", async () => {
  const reads = { count: 0 };
  const idx = index(
    () => [login({ state: "revoked", revokedAt: "2026-02-01T00:00:00Z" })],
    undefined,
    { reads },
  );
  await idx.resolve(MEMBER);
  idx.forget(MEMBER);
  assertEquals(idx.cached(MEMBER)?.remembered?.collectives, ["acme"]);
  await idx.resolve(MEMBER);
  assertEquals(reads.count, 2);
});

Deno.test("MemberMembershipIndex.noteLogin: re-reads only for a login issued after the last read", async () => {
  let now = 1_000;
  const reads = { count: 0 };
  const idx = index(() => [login()], undefined, { now: () => now, reads });
  await idx.noteLogin(MEMBER, new Date(2000).toISOString());
  assertEquals(reads.count, 0);
  await idx.resolve(MEMBER);
  now = 1_500;
  await idx.noteLogin(MEMBER, new Date(500).toISOString());
  assertEquals(reads.count, 1);
  await idx.noteLogin(MEMBER, new Date(1200).toISOString());
  assertEquals(reads.count, 2);
});

Deno.test("MemberMembershipIndex.resolve: a forget during a read leaves the read to be done again", async () => {
  const reads = { count: 0 };
  let release = () => {};
  const gate = new Promise<void>((resolve) => release = resolve);
  const idx = new MemberMembershipIndex({
    readTokens: async () => {
      reads.count++;
      if (reads.count === 1) await gate;
      return [login()];
    },
    links: () => [],
    isStanding: () => true,
    now: () => 0,
  });
  const first = idx.resolve(MEMBER);
  idx.forget(MEMBER);
  release();
  await first;
  await idx.resolve(MEMBER);
  assertEquals(reads.count, 2);
});

Deno.test("tokenMemberships: a minted token carries its member's live sign-in, a login token its own lists", async () => {
  const idx = index(() => [login()]);
  const minted = login({
    name: "minted",
    oauthIdentity: undefined,
    client: "direct:token",
    collectives: [],
    groups: [],
  });
  assertEquals(await tokenMemberships(minted, idx), {
    collectives: ["acme"],
    groups: ["approvers"],
  });
  assertEquals(
    await tokenMemberships(login({ collectives: ["own"], groups: [] }), idx),
    { collectives: ["own"], groups: [] },
  );
  assertEquals(await tokenMemberships(minted, undefined), {
    collectives: [],
    groups: [],
  });
});
