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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { VaultProvider } from "../domain/vaults/vault_provider.ts";
import {
  isPeerToken,
  PEER_KEY_CACHE_MS,
  PEER_KEY_SECRET,
  PEER_KEY_STALE_MS,
  PEER_TOKEN_PREFIX,
  requestClientAddress,
  TEAM_PEER_HEADER,
  TeamPeerKey,
  withoutTeamPeerHeader,
} from "./peer_auth.ts";

function memoryVault(): VaultProvider & {
  secrets: Map<string, string>;
  failReads: boolean;
} {
  const secrets = new Map<string, string>();
  const vault = {
    secrets,
    failReads: false,
    list: () => Promise.resolve([...secrets.keys()]),
    get: (key: string) => {
      if (vault.failReads) return Promise.reject(new Error("vault timeout"));
      const value = secrets.get(key);
      return value === undefined
        ? Promise.reject(new Error("missing"))
        : Promise.resolve(value);
    },
    put: (key: string, value: string) => {
      secrets.set(key, value);
      return Promise.resolve();
    },
  };
  return vault as unknown as VaultProvider & {
    secrets: Map<string, string>;
    failReads: boolean;
  };
}

Deno.test("TeamPeerKey: makes the key once and every node reads the same one", async () => {
  const vault = memoryVault();
  const a = new TeamPeerKey(vault);
  const b = new TeamPeerKey(vault);
  const token = await a.token();
  assert(token.startsWith(PEER_TOKEN_PREFIX));
  assertEquals(await b.token(), token);
  assertEquals(vault.secrets.size, 1);
  assert(vault.secrets.has(PEER_KEY_SECRET));
});

Deno.test("TeamPeerKey.verify: only the team's key, and only as a peer token", async () => {
  const vault = memoryVault();
  const key = new TeamPeerKey(vault);
  const token = await key.token();
  assert(await key.verify(token));
  assert(!await key.verify(`${PEER_TOKEN_PREFIX}${"0".repeat(64)}`));
  assert(!await key.verify(token.slice(PEER_TOKEN_PREFIX.length)));
  assert(!await key.verify("alice.secret"));
});

Deno.test("TeamPeerKey.verify: refuses everything while the team has no key", async () => {
  const key = new TeamPeerKey(memoryVault());
  assert(!await key.verify(`${PEER_TOKEN_PREFIX}${"a".repeat(64)}`));
});

Deno.test("TeamPeerKey: a key of another namespace's vault is refused", async () => {
  const mine = new TeamPeerKey(memoryVault());
  const theirs = new TeamPeerKey(memoryVault());
  await mine.token();
  assert(!await mine.verify(await theirs.token()));
});

Deno.test("isPeerToken: only the peer prefix", () => {
  assert(isPeerToken(`${PEER_TOKEN_PREFIX}abc`));
  assert(!isPeerToken("swamp-peerish.abc"));
  assert(!isPeerToken("alice.secret"));
});

Deno.test("TeamPeerKey.prove: a leader record the team signed is trusted; one with another address, or unsigned, is not", async () => {
  const vault = memoryVault();
  const leaderKey = new TeamPeerKey(vault);
  const followerKey = new TeamPeerKey(vault);
  const record = {
    instanceId: "leader-1",
    fence: 3,
    address: "https://node-a.internal:9090",
    since: "2026-10-29T12:00:00.000Z",
  };
  const signed = { ...record, proof: await leaderKey.prove(record) };
  assert(await followerKey.trusts(signed));
  assert(
    !await followerKey.trusts({ ...signed, address: "https://evil.example" }),
  );
  assert(!await followerKey.trusts({ ...signed, fence: 4 }));
  assert(!await followerKey.trusts(record));
  const otherTeam = new TeamPeerKey(memoryVault());
  assert(!await otherTeam.trusts(signed));
});

Deno.test("TeamPeerKey: a failed read never replaces the team's key", async () => {
  const vault = memoryVault();
  const key = new TeamPeerKey(vault);
  const token = await key.token();
  const stored = vault.secrets.get(PEER_KEY_SECRET);
  vault.failReads = true;
  await assertRejects(() => new TeamPeerKey(vault).token());
  assertEquals(vault.secrets.get(PEER_KEY_SECRET), stored);
  assert(await key.verify(token));
});

Deno.test("TeamPeerKey: a value that is not a key is refused, not overwritten", async () => {
  const vault = memoryVault();
  vault.secrets.set(PEER_KEY_SECRET, "not-a-key");
  await assertRejects(() => new TeamPeerKey(vault).token());
  assertEquals(vault.secrets.get(PEER_KEY_SECRET), "not-a-key");
  vault.secrets.set(PEER_KEY_SECRET, `${"b".repeat(64)}\n`);
  assertEquals(
    await new TeamPeerKey(vault).token(),
    `${PEER_TOKEN_PREFIX}${"b".repeat(64)}`,
  );
});

Deno.test("TeamPeerKey.verifyCached: checks a forwarding header against the key last read, without a vault read (swamp-club#4148)", async () => {
  const vault = memoryVault();
  const key = new TeamPeerKey(vault);
  assert(!key.verifyCached(`${PEER_TOKEN_PREFIX}${"c".repeat(64)}`));
  assertEquals(key.cachedToken(), undefined);
  const token = await key.token();
  vault.failReads = true;
  assert(key.verifyCached(token));
  assertEquals(key.cachedToken(), token);
  assert(!key.verifyCached(`${PEER_TOKEN_PREFIX}${"c".repeat(64)}`));
  assert(!key.verifyCached(token.slice(PEER_TOKEN_PREFIX.length)));
});

Deno.test("TeamPeerKey: a cached key outlives failing vault reads only for a bounded time (swamp-club#4148)", async () => {
  let now = 0;
  const vault = memoryVault();
  const key = new TeamPeerKey(vault, () => now);
  const token = await key.token();
  vault.failReads = true;
  now = PEER_KEY_CACHE_MS + PEER_KEY_STALE_MS - 1;
  assert(await key.verify(token));
  assert(key.verifyCached(token));
  now = PEER_KEY_CACHE_MS + PEER_KEY_STALE_MS + 1;
  assert(!await key.verify(token));
  assert(!key.verifyCached(token));
  assertEquals(key.cachedToken(), undefined);
});

function countingVault() {
  const vault = memoryVault();
  const counts = { gets: 0, lists: 0 };
  let held: PromiseWithResolvers<void> | undefined;
  let heldList: PromiseWithResolvers<void> | undefined;
  const get = vault.get.bind(vault);
  const list = vault.list.bind(vault);
  vault.get = async (key: string) => {
    counts.gets++;
    const late = held;
    held = undefined;
    if (late !== undefined) await late.promise;
    return await get(key);
  };
  vault.list = async () => {
    counts.lists++;
    const late = heldList;
    heldList = undefined;
    const listed = await list();
    if (late !== undefined) await late.promise;
    return listed;
  };
  return {
    vault,
    counts,
    hold: () => {
      held = Promise.withResolvers<void>();
      return held;
    },
    holdList: () => {
      heldList = Promise.withResolvers<void>();
      return heldList;
    },
  };
}

const FAKE_PEER_TOKEN = `${PEER_TOKEN_PREFIX}${"0".repeat(64)}`;

Deno.test("TeamPeerKey.verify: a failing vault is read once per window, however many tokens are checked (swamp-club#4153)", async () => {
  let now = 0;
  const { vault, counts } = countingVault();
  const key = new TeamPeerKey(vault, () => now);
  const token = await key.token();
  vault.failReads = true;
  counts.gets = 0;
  counts.lists = 0;
  now = PEER_KEY_CACHE_MS;
  for (let i = 0; i < 100; i++) {
    assert(!await key.verify(FAKE_PEER_TOKEN));
  }
  assert(await key.verify(token));
  assertEquals(counts, { gets: 1, lists: 1 });
  now = 2 * PEER_KEY_CACHE_MS;
  assert(!await key.verify(FAKE_PEER_TOKEN));
  assertEquals(counts, { gets: 2, lists: 2 });
});

Deno.test("TeamPeerKey.verify: a vault with no key is read once per window, and a key made later is found after it (swamp-club#4153)", async () => {
  let now = 0;
  const { vault, counts } = countingVault();
  const key = new TeamPeerKey(vault, () => now);
  for (let i = 0; i < 100; i++) {
    assert(!await key.verify(FAKE_PEER_TOKEN));
  }
  assertEquals(counts, { gets: 1, lists: 1 });
  const token = await new TeamPeerKey(vault, () => now).token();
  counts.gets = 0;
  counts.lists = 0;
  assert(!await key.verify(token));
  assertEquals(counts, { gets: 0, lists: 0 });
  now = PEER_KEY_CACHE_MS;
  assert(await key.verify(token));
  assertEquals(counts, { gets: 1, lists: 0 });
});

Deno.test("TeamPeerKey.verify: checks made while a read is running wait for that read (swamp-club#4153)", async () => {
  let now = 0;
  const { vault, counts, hold } = countingVault();
  const key = new TeamPeerKey(vault, () => now);
  const token = await key.token();
  now = PEER_KEY_CACHE_MS;
  counts.gets = 0;
  let read = hold();
  let checks = Promise.all(
    Array.from({ length: 50 }, () => key.verify(token)),
  );
  read.resolve();
  assertEquals(new Set(await checks), new Set([true]));
  assertEquals(counts.gets, 1);
  now = 2 * PEER_KEY_CACHE_MS;
  vault.failReads = true;
  read = hold();
  checks = Promise.all(Array.from({ length: 50 }, () => key.verify(token)));
  read.resolve();
  assertEquals(new Set(await checks), new Set([true]));
  assertEquals(counts.gets, 2);
});

Deno.test("TeamPeerKey: a slow read that found no key never hides the key a newer read found (swamp-club#4153)", async () => {
  const { vault, counts, holdList } = countingVault();
  const key = new TeamPeerKey(vault, () => 0);
  const late = holdList();
  const check = key.verify(FAKE_PEER_TOKEN);
  await waitFor(() => counts.lists === 1, "the check's listing");
  const token = await key.token();
  late.resolve();
  assert(!await check);
  assert(await key.verify(token));
});

Deno.test("TeamPeerKey.verify: a read that never answers is joined for one window, then a fresh read starts (swamp-club#4153)", async () => {
  let now = 0;
  const { vault, counts, hold } = countingVault();
  const key = new TeamPeerKey(vault, () => now);
  const token = await key.token();
  now = PEER_KEY_CACHE_MS;
  counts.gets = 0;
  const stuck = hold();
  const waiting = key.verify(token);
  await waitFor(() => counts.gets === 1, "the first read");
  now = 2 * PEER_KEY_CACHE_MS - 1;
  const joined = key.verify(token);
  now = 2 * PEER_KEY_CACHE_MS;
  assert(await key.verify(token));
  assertEquals(counts.gets, 2);
  stuck.resolve();
  assert(await waiting);
  assert(await joined);
});

Deno.test("TeamPeerKey: a read that failed does not discard the key an older read found (swamp-club#4153)", async () => {
  const { vault, counts, hold } = countingVault();
  const token = await new TeamPeerKey(vault).token();
  const key = new TeamPeerKey(vault, () => 0);
  const before = counts.gets;
  const slow = hold();
  const check = key.verify(token);
  await waitFor(() => counts.gets === before + 1, "the slow read");
  vault.failReads = true;
  await assertRejects(() => key.current());
  vault.failReads = false;
  slow.resolve();
  assert(await check);
  const reads = counts.gets;
  assert(await key.verify(token));
  assertEquals(counts.gets, reads);
});

Deno.test("TeamPeerKey.current: never answers from a throttled read (swamp-club#4153)", async () => {
  let now = 0;
  const { vault } = countingVault();
  const key = new TeamPeerKey(vault, () => now);
  assert(!await key.verify(FAKE_PEER_TOKEN));
  const token = await key.token();
  assert(await key.verify(token));
  now = PEER_KEY_CACHE_MS;
  vault.failReads = true;
  assert(await key.verify(token));
  await assertRejects(() => key.current());
});

Deno.test("requestClientAddress: the socket peer, the rightmost entry behind a trusted proxy, the follower's entry for a verified team forward", () => {
  const headers = (extra: Record<string, string> = {}) =>
    new Headers({ "x-forwarded-for": "198.51.100.9, 10.0.0.5", ...extra });
  const verify = (header: string) => header === "swamp-peer.good";
  assertEquals(
    requestClientAddress(headers(), "10.0.0.2", false, 1, verify),
    "10.0.0.2",
  );
  assertEquals(
    requestClientAddress(headers(), "10.0.0.2", true, 1, verify),
    "10.0.0.5",
  );
  assertEquals(
    requestClientAddress(headers(), "10.0.0.2", true, 2, verify),
    "198.51.100.9",
  );
  assertEquals(
    requestClientAddress(
      headers({ [TEAM_PEER_HEADER]: "swamp-peer.good" }),
      "10.0.0.2",
      false,
      1,
      verify,
    ),
    "10.0.0.5",
  );
  // A forged header is ignored: the request is keyed on its socket peer.
  assertEquals(
    requestClientAddress(
      headers({ [TEAM_PEER_HEADER]: "swamp-peer.forged" }),
      "10.0.0.2",
      false,
      1,
      verify,
    ),
    "10.0.0.2",
  );
});

Deno.test("requestClientAddress: a verified team forward reads the follower's entry even when this node trusts its proxy", () => {
  const verify = (header: string) => header === "swamp-peer.good";
  const forwarded = new Headers({
    "x-forwarded-for": "203.0.113.66, 192.0.2.10, 198.51.100.4",
    [TEAM_PEER_HEADER]: "swamp-peer.good",
  });
  assertEquals(
    requestClientAddress(forwarded, "10.0.0.2", true, 2, verify),
    "198.51.100.4",
  );
});

Deno.test("requestClientAddress: behind a trusted proxy a client's own entries never choose the address", () => {
  const verify = () => false;
  for (const sent of ["203.0.113.66", "203.0.113.67", "a, b, c"]) {
    assertEquals(
      requestClientAddress(
        new Headers({ "x-forwarded-for": `${sent}, 192.0.2.10` }),
        "10.0.0.2",
        true,
        1,
        verify,
      ),
      "192.0.2.10",
    );
  }
});

Deno.test("withoutTeamPeerHeader: drops the team's peer token and keeps the rest of the request (swamp-club#4148)", async () => {
  const req = new Request("http://leader.example/hooks/gh", {
    method: "POST",
    headers: {
      [TEAM_PEER_HEADER]: "swamp-peer.secret",
      "x-hub-signature-256": "sha256=abc",
    },
    body: "delivery",
  });
  const stripped = withoutTeamPeerHeader(req);
  assertEquals(stripped.headers.get(TEAM_PEER_HEADER), null);
  assertEquals(stripped.headers.get("x-hub-signature-256"), "sha256=abc");
  assertEquals(stripped.method, "POST");
  assertEquals(await stripped.text(), "delivery");
  const plain = new Request("http://leader.example/x");
  assertEquals(withoutTeamPeerHeader(plain), plain);
});
