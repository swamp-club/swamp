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
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { sampleFingerprint } from "../../domain/serve/federation_test_helpers.ts";
import { InstanceId } from "../../domain/serve/instance_id.ts";
import { MemberCredential } from "../../domain/serve/member_credential.ts";
import { INSTANCE_TTL_MS } from "../../domain/serve/serve_member.ts";
import { ShareDigest, ShareName } from "../../domain/serve/share_name.ts";
import { FederationHub } from "./federation_hub.ts";
import {
  createTestHub,
  createTestShareHub,
  InMemoryShares,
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

async function capturingWarnings(
  fn: (records: LogRecord[]) => Promise<void>,
): Promise<void> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "federation"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn(records);
  } finally {
    await reset();
    await initializeLogging({});
  }
}

Deno.test("FederationHub.sweep: a member read that throws for one credential keeps it, logged once until the error changes, and the rest of the sweep runs", async () => {
  await capturingWarnings(async (records) => {
    const t = createTestShareHub();
    const broken = await member(t, "edge-1");
    await broken.checkIn({});
    const expiring = await member(t, "edge-2");
    await expiring.checkIn({ [TEST_SHARE]: A });
    await expiring.store(A);
    const before = t.members.version("edge-2");
    t.members.failing.set("edge-1", new Error("store read failed"));
    t.clock.now += INSTANCE_TTL_MS;
    const report = await t.hub.sweep();
    assertEquals(report.sharesDeleted, 1);
    assert(report.seenKeysDeleted >= 1);
    assert(report.membersWritten >= 1);
    assert(t.members.version("edge-2") > before);
    assertEquals(await t.shares.list("edge-2"), []);
    assertEquals(
      await t.store.list(
        `federation/credentials/${broken.credential.memberId}`,
      ),
      [`federation/credentials/${broken.credential.memberId}`],
    );
    const warned = () =>
      records.filter((r) => r.message.join("").includes("credential"));
    assertEquals(warned().length, 1);
    await t.hub.sweep();
    assertEquals(warned().length, 1);
    t.members.failing.set("edge-1", new Error("another failure"));
    await t.hub.sweep();
    assertEquals(warned().length, 2);
    t.members.failing.delete("edge-1");
    await t.hub.sweep();
    t.members.failing.set("edge-1", new Error("another failure"));
    await t.hub.sweep();
    assertEquals(warned().length, 3);
    assertEquals(
      await t.hub.verifyCredential(broken.credential),
      true,
    );
  });
});

Deno.test("FederationHub.sweep: a credential list that throws is logged once and the rest of the sweep runs", async () => {
  await capturingWarnings(async (records) => {
    const t = createTestShareHub();
    const m = await member(t);
    await m.checkIn({ [TEST_SHARE]: A });
    await m.store(A);
    t.store.failingLists.set(
      "federation/credentials/",
      new Error("list failed"),
    );
    t.clock.now += INSTANCE_TTL_MS;
    const report = await t.hub.sweep();
    assertEquals(report.sharesDeleted, 1);
    assert(report.membersWritten >= 1);
    await t.hub.sweep();
    assertEquals(
      records.filter((r) => r.message.join("").includes("credential")).length,
      1,
    );
  });
});

function countingShareHub(
  accepted: () => Promise<ReadonlyMap<string, number>>,
) {
  const shares = new InMemoryShares();
  const counts = { accepted: 0, lists: 0 };
  const list = shares.list.bind(shares);
  shares.list = (memberName?: string) => {
    counts.lists++;
    return list(memberName);
  };
  const t = createTestHub({
    shares: {
      records: shares,
      accepted: () => {
        counts.accepted++;
        return accepted();
      },
    },
  });
  return { ...t, shares, counts };
}

const ACCEPTED = () => Promise.resolve(new Map([[TEST_SHARE, 1024]]));

Deno.test("FederationHub.checkIn: no shares key reads no declarations and lists no shares; an empty map reads no declarations yet still withdraws", async () => {
  const t = countingShareHub(ACCEPTED);
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A);
  t.counts.accepted = 0;
  t.counts.lists = 0;
  assertEquals(await m.checkIn(), []);
  assertEquals(t.counts, { accepted: 0, lists: 0 });
  assertEquals(await m.checkIn({}), []);
  assertEquals(t.counts.accepted, 0);
  assertEquals(
    t.shares.versions("edge-1", TEST_SHARE, m.instanceId.value).at(-1)
      ?.withdrawn,
    true,
  );
});

Deno.test("FederationHub.checkIn: accepted declarations are read outside the federation tail, so other writes go on while the read waits", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  let blocking = false;
  const t = countingShareHub(async () => {
    if (blocking) await gate;
    return await ACCEPTED();
  });
  const m = await member(t);
  blocking = true;
  const checkIn = m.checkIn({ [TEST_SHARE]: A });
  try {
    await waitFor(() => t.counts.accepted > 0, "the accepted read");
    let created = false;
    const token = t.hub.createToken("edge-2").then(() => created = true);
    await waitFor(() => created, "a token created meanwhile");
    await token;
  } finally {
    release();
  }
  assertEquals(await checkIn, [TEST_SHARE]);
});

Deno.test("FederationHub.checkIn: a declaration read that throws still checks in, wants nothing and withdraws what the map leaves out", async () => {
  let failing = false;
  const t = countingShareHub(() =>
    failing ? Promise.reject(new Error("lockfile mid-pull")) : ACCEPTED()
  );
  const m = await member(t);
  await m.checkIn({ [TEST_SHARE]: A });
  await m.store(A);
  failing = true;
  assertEquals(await m.checkIn({ [OTHER]: A }), []);
  assertEquals(
    t.shares.versions("edge-1", TEST_SHARE, m.instanceId.value).at(-1)
      ?.withdrawn,
    true,
  );
});
