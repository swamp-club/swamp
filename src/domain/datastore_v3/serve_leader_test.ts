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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import fc from "fast-check";
import { UserError } from "../errors.ts";
import type { ProcessVerdict } from "./process_liveness.ts";
import type { WriterLeaseState } from "./writer_lease.ts";
import {
  advertiseAddressInCleartext,
  cleartextTeamRefusal,
  type FollowedLease,
  followerCleartextRefusal,
  hostedFollowRefusal,
  normalizeAdvertiseAddress,
  parseServeLeader,
  retryableServeRefusal,
  serializeServeLeader,
  SERVE_FOLLOWER_BEHIND_CODE,
  SERVE_NOT_LEADER_CODE,
  ServeFollowerBehindError,
  type ServeLeader,
  ServeNotLeaderError,
  type UnreachableServe,
  unreachableServeLeader,
} from "./serve_leader.ts";

const leader: ServeLeader = {
  instanceId: "a1",
  fence: 7,
  address: "http://10.0.0.2:9090",
  since: "2026-10-28T12:00:00.000Z",
};

Deno.test("parseServeLeader: round-trips a record", () => {
  assertEquals(parseServeLeader(serializeServeLeader(leader)), leader);
  const { address: _, ...noAddress } = leader;
  assertEquals(parseServeLeader(serializeServeLeader(noAddress)), noAddress);
});

Deno.test("parseServeLeader: refuses what is not a leader record", () => {
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  for (
    const bad of [
      new TextEncoder().encode("not json"),
      encode(null),
      encode({ ...leader, instanceId: "" }),
      encode({ ...leader, fence: 0 }),
      encode({ ...leader, fence: 1.5 }),
      encode({ ...leader, since: "yesterday" }),
      encode({ ...leader, address: 9 }),
    ]
  ) {
    assertEquals(parseServeLeader(bad), undefined);
  }
});

Deno.test("ServeFollowerBehindError: says to retry, never to move the copy aside", () => {
  const error = new ServeFollowerBehindError();
  assertEquals(error.code, SERVE_FOLLOWER_BEHIND_CODE);
  assertStringIncludes(error.message, "Try again shortly");
  assertStringIncludes(error.message, "Nothing was changed");
  assertEquals(error.message.includes("aside"), false);
});

Deno.test("ServeNotLeaderError: names the leader and is retryable by code", () => {
  const error = new ServeNotLeaderError(leader);
  assertEquals(error.code, SERVE_NOT_LEADER_CODE);
  assertStringIncludes(error.message, "instance a1 at http://10.0.0.2:9090");
  assertStringIncludes(error.message, "did not take the request");
});

Deno.test("ServeNotLeaderError: says the leader is not known when none is named", () => {
  assertStringIncludes(
    new ServeNotLeaderError(undefined).message,
    "not known yet",
  );
  assertStringIncludes(
    new ServeNotLeaderError(undefined, true).message,
    "its copy is behind",
  );
});

Deno.test("normalizeAdvertiseAddress: an http(s) origin, loopback included", () => {
  assertEquals(
    normalizeAdvertiseAddress("https://node-1.internal:9090/"),
    "https://node-1.internal:9090",
  );
  assertEquals(
    normalizeAdvertiseAddress("http://127.0.0.1:9091"),
    "http://127.0.0.1:9091",
  );
  assertEquals(
    normalizeAdvertiseAddress("http://[fd00::1]:9090"),
    "http://[fd00::1]:9090",
  );
});

Deno.test("normalizeAdvertiseAddress: refuses what names no node or carries more than an origin", () => {
  for (
    const address of [
      "node-1:9090",
      "ws://node-1:9090",
      "https://user:pw@node-1:9090",
      "https://node-1:9090/serve",
      "https://node-1:9090?x=1",
      "http://0.0.0.0:9090",
      "http://[::]:9090",
      "not a url",
    ]
  ) {
    assertThrows(() => normalizeAdvertiseAddress(address), UserError);
  }
});

Deno.test("ServeNotLeaderError: an in-flight refusal says the request may have run, not that nothing changed", () => {
  const error = new ServeNotLeaderError(undefined, false, true);
  assertEquals(error.code, SERVE_NOT_LEADER_CODE);
  assertEquals(error.inFlight, true);
  assertEquals(error.message.includes("Nothing was changed"), false);
  assertEquals(error.message.includes("may already have run"), true);
  assertEquals(new ServeNotLeaderError(undefined).inFlight, false);
});

Deno.test("advertiseAddressInCleartext: plain http to a host that is not loopback", () => {
  assertEquals(advertiseAddressInCleartext("http://10.0.0.5:9090"), true);
  assertEquals(
    advertiseAddressInCleartext("http://node-1.internal:9090"),
    true,
  );
  assertEquals(
    advertiseAddressInCleartext("https://node-1.internal:9090"),
    false,
  );
  assertEquals(advertiseAddressInCleartext("http://127.0.0.1:9090"), false);
  assertEquals(advertiseAddressInCleartext("http://localhost:9090"), false);
  assertEquals(advertiseAddressInCleartext("http://[::1]:9090"), false);
  assertEquals(advertiseAddressInCleartext("http://127.example.com"), true);
});

Deno.test("advertiseAddressInCleartext: an IPv4-mapped loopback is loopback (swamp-club#4153)", () => {
  assertEquals(
    advertiseAddressInCleartext("http://[::ffff:127.0.0.1]:9090"),
    false,
  );
  assertEquals(
    advertiseAddressInCleartext("http://[::ffff:127.255.0.1]:9090"),
    false,
  );
  assertEquals(
    advertiseAddressInCleartext("http://[0:0:0:0:0:ffff:7f00:1]:9090"),
    false,
  );
  assertEquals(
    advertiseAddressInCleartext("http://[::ffff:10.0.0.5]:9090"),
    true,
  );
  assertEquals(
    advertiseAddressInCleartext("http://[::ffff:128.0.0.1]:9090"),
    true,
  );
});

Deno.test("ServeNotLeaderError.afterStart: a refusal raised after the handler started is in flight, and says the lead was lost here", () => {
  const raised = ServeNotLeaderError.afterStart(
    new ServeNotLeaderError(leader),
  );
  assertEquals(raised.inFlight, true);
  assertEquals(raised.leader, leader);
  assertEquals(raised.code, "serve_not_leader");
  assertStringIncludes(
    raised.message,
    "lost the lead while handling the request",
  );
  assertEquals(raised.message.includes("forwarded"), false);
  assertEquals(raised.message.includes("Nothing was changed"), false);
  assertEquals(retryableServeRefusal(raised), undefined);
});

Deno.test("ServeNotLeaderError.afterStart: a follower's in-flight forward keeps its own wording", () => {
  const forwarded = new ServeNotLeaderError(leader, false, true);
  assertEquals(ServeNotLeaderError.afterStart(forwarded), forwarded);
});

Deno.test("cleartextTeamRefusal: a team node publishing plain http off loopback is refused", () => {
  for (
    const address of [
      "http://10.0.0.5:9090",
      "http://[fd00::5]:9090",
      "http://node-1.internal:9090",
      "http://foo.localhost:9090",
    ]
  ) {
    const refusal = cleartextTeamRefusal({
      publishes: address,
      teamMode: true,
      allowCleartext: false,
    });
    assertStringIncludes(refusal ?? "", address);
    assertStringIncludes(refusal ?? "", "--allow-cleartext-advertise");
  }
});

Deno.test("cleartextTeamRefusal: loopback spellings and https are allowed", () => {
  for (
    const address of [
      normalizeAdvertiseAddress("http://127.1:9090"),
      normalizeAdvertiseAddress("http://0x7f000001:9090"),
      normalizeAdvertiseAddress("http://[::ffff:127.0.0.1]:9090"),
      "http://localhost:9090",
      "http://[::1]:9090",
      "https://node-1.internal:9090",
    ]
  ) {
    assertEquals(
      cleartextTeamRefusal({
        publishes: address,
        follows: address,
        teamMode: true,
        allowCleartext: false,
      }),
      undefined,
      address,
    );
  }
});

Deno.test("cleartextTeamRefusal: a following node is refused for a cleartext leader", () => {
  const refusal = cleartextTeamRefusal({
    publishes: "https://node-2.internal:9090",
    follows: "http://10.0.0.1:9090",
    teamMode: true,
    allowCleartext: false,
  });
  assertStringIncludes(refusal ?? "", "http://10.0.0.1:9090");
  assertStringIncludes(refusal ?? "", "leading this datastore");
});

Deno.test("cleartextTeamRefusal: the opt-out and a solo node start as before", () => {
  const cleartext = {
    publishes: "http://10.0.0.5:9090",
    follows: "http://10.0.0.1:9090",
  };
  assertEquals(
    cleartextTeamRefusal({
      ...cleartext,
      teamMode: true,
      allowCleartext: true,
    }),
    undefined,
  );
  assertEquals(
    cleartextTeamRefusal({
      ...cleartext,
      teamMode: false,
      allowCleartext: false,
    }),
    undefined,
  );
  assertEquals(
    cleartextTeamRefusal({ teamMode: true, allowCleartext: false }),
    undefined,
  );
});

Deno.test("cleartextTeamRefusal: a leader address that does not parse is not judged", () => {
  assertEquals(
    cleartextTeamRefusal({
      follows: "not a url",
      teamMode: true,
      allowCleartext: false,
    }),
    undefined,
  );
});

const recordAt = (address: string) => () =>
  Promise.resolve(serializeServeLeader({ ...leader, address }));

Deno.test("followerCleartextRefusal: a leader recorded at plain http off loopback refuses", async () => {
  const refusal = await followerCleartextRefusal(
    recordAt("http://10.0.0.1:9090"),
    false,
  );
  assertStringIncludes(refusal ?? "", "http://10.0.0.1:9090");
});

Deno.test("followerCleartextRefusal: an https or loopback leader passes", async () => {
  for (
    const address of ["https://node-1.internal:9090", "http://127.0.0.1:9090"]
  ) {
    assertEquals(
      await followerCleartextRefusal(recordAt(address), false),
      undefined,
    );
  }
});

Deno.test("followerCleartextRefusal: no record, an unreadable one or an outage passes", async () => {
  const { address: _, ...noAddress } = leader;
  for (
    const read of [
      () => Promise.resolve(null),
      () => Promise.resolve(new TextEncoder().encode("not json")),
      () => Promise.resolve(serializeServeLeader(noAddress)),
      () => Promise.reject(new Error("store unreachable")),
    ]
  ) {
    assertEquals(await followerCleartextRefusal(read, false), undefined);
  }
});

Deno.test("followerCleartextRefusal: the opt-out passes without reading the record", async () => {
  let reads = 0;
  const refusal = await followerCleartextRefusal(() => {
    reads++;
    return recordAt("http://10.0.0.1:9090")();
  }, true);
  assertEquals(refusal, undefined);
  assertEquals(reads, 0);
});

Deno.test("cleartextTeamRefusal: an uppercase HTTP scheme is still plain http", () => {
  assertStringIncludes(
    cleartextTeamRefusal({
      publishes: normalizeAdvertiseAddress("HTTP://10.0.0.5:9090"),
      teamMode: true,
      allowCleartext: false,
    }) ?? "",
    "http://10.0.0.5:9090",
  );
  assertStringIncludes(
    cleartextTeamRefusal({
      follows: "HTTP://10.0.0.5:9090",
      teamMode: true,
      allowCleartext: false,
    }) ?? "",
    "HTTP://10.0.0.5:9090",
  );
});

const LEASE: FollowedLease = {
  fence: 7,
  state: "held",
  record: { holder: "ada@box", pid: 4242, role: "serve" },
  process: "alive",
};

const { address: _address, ...LEADER } = leader;

function unreachableOf(
  lease: FollowedLease | null,
  leader: ServeLeader | null,
): Promise<UnreachableServe | undefined> {
  return unreachableServeLeader({
    lease: () => Promise.resolve(lease),
    leader: () =>
      Promise.resolve(leader === null ? null : serializeServeLeader(leader)),
  });
}

const OTHER: UnreachableServe = { holder: "ada@box", pid: 4242 };

Deno.test("unreachableServeLeader: a serve that holds the lease and names no address is unreachable, also when its process cannot be judged from here", async () => {
  const { process: _, ...unjudged } = LEASE;
  for (const lease of [LEASE, { ...LEASE, process: "unknown" }, unjudged]) {
    assertEquals(await unreachableOf(lease as FollowedLease, LEADER), OTHER);
  }
});

Deno.test("hostedFollowRefusal: names the other serve and how to stop it", () => {
  const refusal = hostedFollowRefusal(OTHER);
  assertStringIncludes(refusal, "ada@box, pid 4242");
  assertStringIncludes(refusal, "Stop that serve, or suspend its workspace");
});

Deno.test("unreachableServeLeader: a missing or unreadable leader record, or one from another fence, names no address", async () => {
  const address = "https://node-1.internal:9090";
  assertEquals(await unreachableOf(LEASE, null), OTHER);
  assertEquals(
    await unreachableOf(LEASE, { ...LEADER, fence: 6, address }),
    OTHER,
  );
  assertEquals(
    await unreachableServeLeader({
      lease: () => Promise.resolve(LEASE),
      leader: () => Promise.resolve(new TextEncoder().encode("not json")),
    }),
    OTHER,
  );
});

Deno.test("unreachableServeLeader: a lease no running serve holds is followed", async () => {
  const { role: _, ...command } = LEASE.record!;
  const { record: __, ...unrecorded } = LEASE;
  const cases: (FollowedLease | null)[] = [
    null,
    { ...LEASE, state: "expired" },
    { ...LEASE, state: "released" },
    { ...LEASE, process: "gone" },
    { ...LEASE, record: command },
    unrecorded,
  ];
  for (const lease of cases) {
    assertEquals(await unreachableOf(lease, LEADER), undefined);
  }
});

Deno.test("unreachableServeLeader: a read that fails never stops a start", async () => {
  const fail = () => Promise.reject(new Error("unreachable"));
  assertEquals(
    await unreachableServeLeader({
      lease: fail,
      leader: () => Promise.resolve(null),
    }),
    undefined,
  );
  assertEquals(
    await unreachableServeLeader({
      lease: () => Promise.resolve(LEASE),
      leader: fail,
    }),
    undefined,
  );
});

Deno.test("unreachableServeLeader: never judges a leader unreachable that names an address under the lease's fence", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1 }),
      fc.webUrl(),
      fc.constantFrom<WriterLeaseState>("held", "expired", "released"),
      fc.constantFrom<ProcessVerdict | undefined>(
        "alive",
        "gone",
        "unknown",
        undefined,
      ),
      async (fence, address, state, process) => {
        const lease: FollowedLease = {
          fence,
          state,
          record: LEASE.record!,
          ...(process === undefined ? {} : { process }),
        };
        assertEquals(
          await unreachableOf(lease, { ...LEADER, fence, address }),
          undefined,
        );
      },
    ),
  );
});
