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
import { sampleFingerprint } from "../../domain/serve/federation_test_helpers.ts";
import { InstanceId } from "../../domain/serve/instance_id.ts";
import { MemberCredential } from "../../domain/serve/member_credential.ts";
import { INSTANCE_TTL_MS } from "../../domain/serve/serve_member.ts";
import { ShareDigest, ShareName } from "../../domain/serve/share_name.ts";
import { FederationHub } from "./federation_hub.ts";
import {
  createTestHub,
  createTestShareHub,
  TEST_SHARE,
  type TestHub,
} from "./federation_hub_test_helpers.ts";

const OTHER = "@acme/other/thing";
const A = ShareDigest.parse("a".repeat(64));
const B = ShareDigest.parse("b".repeat(64));

async function member(t: TestHub, name = "edge-1") {
  const { plaintext } = await t.hub.createToken(name);
  const outcome = await t.hub.join(
    plaintext,
    crypto.randomUUID(),
    sampleFingerprint(),
  );
  if (outcome.kind !== "joined") throw new Error(outcome.kind);
  const credential = MemberCredential.parse(outcome.credential);
  const instanceId = InstanceId.create(crypto.randomUUID());
  const checkIn = async (shares?: Record<string, ShareDigest>) => {
    const result = await t.hub.checkIn(
      credential,
      instanceId,
      sampleFingerprint(),
      shares === undefined ? undefined : new Map(Object.entries(shares)),
    );
    if (result.kind !== "checked-in") throw new Error(result.kind);
    return result.wantShares;
  };
  const store = async (digest: ShareDigest, document: unknown = {}) =>
    await t.hub.storeShare(
      credential,
      instanceId,
      ShareName.parse(TEST_SHARE),
      digest,
      document,
    );
  return { credential, instanceId, checkIn, store };
}

Deno.test("FederationHub.checkIn: wants an accepted share it lacks, and ignores one it does not accept", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  assertEquals(await m.checkIn({ [TEST_SHARE]: A, [OTHER]: A }), [TEST_SHARE]);
  assertEquals(t.shares.calls, []);
});

Deno.test("FederationHub.checkIn: an unchanged digest is not wanted again; a new one is", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  assertEquals((await m.store(A)).kind, "stored");
  assertEquals(await m.checkIn({ [TEST_SHARE]: A }), []);
  assertEquals(await m.checkIn({ [TEST_SHARE]: B }), [TEST_SHARE]);
});

Deno.test("FederationHub.checkIn: a share left out is withdrawn, keeping its document; sent again it is wanted", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A, { v: 1 });
  assertEquals(await m.checkIn({}), []);
  const versions = t.shares.versions("edge-1", TEST_SHARE, m.instanceId.value);
  assertEquals(versions.map((v) => v.withdrawn), [false, true]);
  assertEquals(versions[1].document, { v: 1 });
  assertEquals(await m.checkIn({}), []);
  assertEquals(
    t.shares.versions("edge-1", TEST_SHARE, m.instanceId.value).length,
    2,
  );
  assertEquals(await m.checkIn({ [TEST_SHARE]: A }), [TEST_SHARE]);
  const again = await m.store(A, { v: 1 });
  assertEquals(again.kind === "stored" && again.changed, true);
  assertEquals(
    t.shares.versions("edge-1", TEST_SHARE, m.instanceId.value).at(-1)
      ?.withdrawn,
    false,
  );
});

Deno.test("FederationHub.checkIn: without a shares list nothing is withdrawn; another instance's shares are left alone", async () => {
  const t = createTestShareHub();
  const first = await member(t);
  await first.checkIn({ [TEST_SHARE]: A });
  await first.store(A);
  assertEquals(await first.checkIn(), []);
  const second = await t.hub.checkIn(
    first.credential,
    InstanceId.create(crypto.randomUUID()),
    sampleFingerprint(),
    new Map(),
  );
  assertEquals(second.kind, "checked-in");
  assertEquals(
    t.shares.calls.filter((c) => c.call.method === "withdraw"),
    [],
  );
});

Deno.test("FederationHub.checkIn: a hub built without shares wants none and writes none", async () => {
  const t = createTestHub();
  const m = await member(t);
  assertEquals(await m.checkIn({ [TEST_SHARE]: A }), []);
  assertEquals((await m.store(A)).kind, "not-accepted");
});

Deno.test("FederationHub.storeShare: only for an instance its own member checked in", async () => {
  const t = createTestShareHub();
  const mine = await member(t);
  const theirs = await member(t, "edge-2");
  await theirs.checkIn({});
  const outcome = await t.hub.storeShare(
    mine.credential,
    theirs.instanceId,
    ShareName.parse(TEST_SHARE),
    A,
    {},
  );
  assertEquals(outcome.kind, "unknown-instance");
  assertEquals(t.shares.calls, []);
});

Deno.test("FederationHub.removeMember: deletes every share of that member and no other", async () => {
  const t = createTestShareHub();
  const gone = await member(t);
  const kept = await member(t, "edge-2");
  for (const m of [gone, kept]) {
    await m.checkIn({ [TEST_SHARE]: A });
    await m.store(A);
  }
  await t.hub.removeMember("edge-1");
  assertEquals(await t.shares.list("edge-1"), []);
  assertEquals((await t.shares.list("edge-2")).length, 1);
});

Deno.test("FederationHub.sweep: deletes the shares of an instance past its TTL and keeps live ones", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A);
  assertEquals((await t.hub.sweep()).sharesDeleted, 0);
  assertEquals((await t.shares.list("edge-1")).length, 1);
  t.clock.now += INSTANCE_TTL_MS;
  const report = await t.hub.sweep();
  assertEquals(report.sharesDeleted, 1);
  assertEquals(await t.shares.list("edge-1"), []);
});

Deno.test("FederationHub.sweep: deletes shares left by a member removed where shares were off", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A);
  const withoutShares = new FederationHub({
    store: t.store,
    hubName: "hub",
    members: t.members,
    runMemberMethod: t.members.run,
    now: () => t.clock.now,
  });
  await withoutShares.removeMember("edge-1");
  assertEquals((await t.shares.list("edge-1")).length, 1);
  assertEquals((await t.hub.sweep()).sharesDeleted, 1);
  assertEquals(await t.shares.list("edge-1"), []);
});

Deno.test("FederationHub.sweep: a hub without shares reports no share count", async () => {
  const t = createTestHub();
  assertEquals("sharesDeleted" in await t.hub.sweep(), false);
});

Deno.test("FederationHub.listShares and readShare: read the stored records, and a hub without shares keeps none", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A, { v: 1 });
  await m.checkIn({ [TEST_SHARE]: B });
  await m.store(B, { v: 2 });
  const [stored] = await t.hub.listShares("edge-1");
  assertEquals(stored.memberName, "edge-1");
  assertEquals(stored.digest, B.value);
  assertEquals((await t.hub.listShares()).length, 1);
  assertEquals(await t.hub.listShares("edge-2"), []);
  const latest = await t.hub.readShare("edge-1", stored.dataName);
  assertEquals(latest?.versions, [1, 2]);
  assertEquals(latest?.record.document, { v: 2 });
  const first = await t.hub.readShare("edge-1", stored.dataName, 1);
  assertEquals(first?.record.document, { v: 1 });
  assertEquals(await t.hub.readShare("edge-1", stored.dataName, 3), null);

  const plain = createTestHub();
  assertEquals(await plain.hub.listShares(), []);
  assertEquals(await plain.hub.readShare("edge-1", stored.dataName), null);
});

Deno.test("FederationHub.verifyCredential: reads only the credential record, and refuses a wrong, unknown or removed credential", async () => {
  const t = createTestShareHub();
  const m = await member(t);
  const reads: string[] = [];
  const get = t.store.get.bind(t.store);
  t.store.get = (key) => {
    reads.push(key);
    return get(key);
  };
  assertEquals(await t.hub.verifyCredential(m.credential), true);
  assertEquals(reads, [`federation/credentials/${m.credential.memberId}`]);
  const wrong = MemberCredential.parse(
    `swfm1.${m.credential.memberId}.${"A".repeat(43)}`,
  );
  assertEquals(await t.hub.verifyCredential(wrong), false);
  assertEquals(
    await t.hub.verifyCredential(MemberCredential.issue(crypto.randomUUID())),
    false,
  );
  t.members.deleteRaw("edge-1");
  assertEquals(await t.hub.verifyCredential(m.credential), true);
  const other = await member(t, "edge-2");
  await t.hub.removeMember("edge-2");
  assertEquals(await t.hub.verifyCredential(other.credential), false);
});
