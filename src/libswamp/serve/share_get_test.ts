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
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import type { SwampError } from "../errors.ts";
import type { ServeShareRecord } from "../../domain/serve/serve_share.ts";
import {
  shareGet,
  type ShareGetData,
  type ShareGetInput,
} from "./share_get.ts";
import {
  type FederationShareReader,
  type FederationStoredShare,
  shareList,
  type ShareListData,
} from "./share_list.ts";

const MEMBER_ID = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";
const A = "aaaa1111-2222-4333-8444-555555555555";
const A2 = "aaaa2222-2222-4333-8444-555555555555";
const B = "bbbb1111-2222-4333-8444-555555555555";
const SBOM = "@swamp/instance-sbom/sbom";
const PKGS = "@swamp/instance-sbom/packages";

function stored(
  memberName: string | undefined,
  instanceId: string,
  share: string,
  withdrawn = false,
): FederationStoredShare {
  return {
    ...(memberName === undefined ? {} : { memberName }),
    dataName: `share-${share.length}-${instanceId}`,
    share,
    instanceId,
    memberId: MEMBER_ID,
    digest: "d".repeat(64),
    withdrawn,
    receivedAt: "2026-12-18T12:00:00.000Z",
  };
}

function recordOf(
  share: FederationStoredShare,
  version: number,
): ServeShareRecord {
  return {
    memberName: share.memberName!,
    memberId: share.memberId,
    instanceId: share.instanceId,
    share: share.share,
    digest: share.digest,
    receivedAt: share.receivedAt,
    withdrawn: share.withdrawn,
    document: { version },
  };
}

function fakeReader(
  shares: FederationStoredShare[],
  reads: string[] = [],
): FederationShareReader {
  return {
    listShares: (memberName) =>
      Promise.resolve(
        shares.filter((s) =>
          memberName === undefined || s.memberName === memberName
        ),
      ),
    readShare: (memberName, dataName, version) => {
      reads.push(`${memberName} ${dataName} ${version}`);
      const share = shares.find((s) =>
        s.memberName === memberName && s.dataName === dataName
      );
      const chosen = version ?? 2;
      if (share === undefined || chosen > 2) return Promise.resolve(null);
      return Promise.resolve({
        record: recordOf(share, chosen),
        version: chosen,
        versions: [1, 2],
        ...(chosen === 2 ? { updatedAt: `written-${chosen}` } : {}),
      });
    },
  };
}

const SHARES = [
  stored("edge-1", A, SBOM),
  stored("edge-1", A2, SBOM),
  stored("edge-1", A2, PKGS),
  stored("edge-2", B, SBOM, true),
  stored(undefined, B, SBOM),
];

async function get(
  input: ShareGetInput,
  reads: string[] = [],
): Promise<{ data?: ShareGetData; error?: SwampError }> {
  const events = await collect(
    shareGet(
      createLibSwampContext(),
      { shares: fakeReader(SHARES, reads) },
      input,
    ),
  );
  const last = events.at(-1)!;
  return last.kind === "completed"
    ? { data: last.data }
    : last.kind === "error"
    ? { error: last.error }
    : {};
}

Deno.test("shareList: lists every named share sorted, or one member's, reading no document", async () => {
  const reads: string[] = [];
  const all = await collect(
    shareList(createLibSwampContext(), { shares: fakeReader(SHARES, reads) }),
  );
  const data = (all.at(-1) as { data: ShareListData }).data;
  assertEquals(
    data.shares.map((s) => [s.member, s.instanceId, s.share, s.withdrawn]),
    [
      ["edge-1", A, SBOM],
      ["edge-1", A2, PKGS],
      ["edge-1", A2, SBOM],
      ["edge-2", B, SBOM],
    ].map(([m, i, s]) => [m, i, s, m === "edge-2"]),
  );
  const one = await collect(
    shareList(createLibSwampContext(), { shares: fakeReader(SHARES) }, {
      member: "edge-2",
    }),
  );
  assertEquals(
    (one.at(-1) as { data: ShareListData }).data.shares.map((s) => s.member),
    ["edge-2"],
  );
  assertEquals(reads, []);
});

Deno.test("shareList: refuses an invalid member name without echoing it", async () => {
  const events = await collect(
    shareList(createLibSwampContext(), { shares: fakeReader(SHARES) }, {
      member: "bad name\u001b[31m",
    }),
  );
  const last = events.at(-1)!;
  assertEquals(last.kind, "error");
  if (last.kind !== "error") return;
  assertEquals(last.error.code, "invalid_name");
  assertEquals(last.error.message.includes("bad name"), false);
});

Deno.test("shareGet: resolves an exact id, an upper-case id and an unambiguous prefix", async () => {
  for (const instance of [A, A.toUpperCase(), "aaaa1", "aaaa-1"]) {
    const { data, error } = await get({ member: "edge-1", instance });
    assertEquals(error, undefined, instance);
    assertEquals(data?.record.instanceId, A, instance);
    assertEquals(data?.version, 2);
    assertEquals(data?.versions, [1, 2]);
    assertEquals(data?.record.document, { version: 2 });
  }
});

Deno.test("shareGet: an ambiguous prefix names the matching instances", async () => {
  const { error } = await get({ member: "edge-1", instance: "aaaa" });
  assertEquals(error?.code, "ambiguous_instance");
  assertEquals(error?.message.includes(A) && error.message.includes(A2), true);
});

Deno.test("shareGet: an instance with several shares needs --share, which picks one", async () => {
  const reads: string[] = [];
  const { error } = await get({ member: "edge-1", instance: A2 }, reads);
  assertEquals(error?.code, "ambiguous_share");
  assertEquals(
    error?.message.includes(SBOM) && error.message.includes(PKGS),
    true,
  );
  assertEquals(reads, []);
  const { data } = await get({ member: "edge-1", instance: A2, share: PKGS });
  assertEquals(data?.record.share, PKGS);
});

Deno.test("shareGet: reads a named version, and a missing version is not_found", async () => {
  const { data } = await get({ member: "edge-1", instance: A, version: 1 });
  assertEquals(data?.version, 1);
  assertEquals(data?.record.document, { version: 1 });
  const { error } = await get({ member: "edge-1", instance: A, version: 9 });
  assertEquals(error?.code, "not_found");
});

Deno.test("shareGet: a withdrawn share is read with its last document", async () => {
  const { data } = await get({ member: "edge-2", instance: B });
  assertEquals(data?.record.withdrawn, true);
  assertEquals(data?.record.document, { version: 2 });
});

Deno.test("shareGet: unknown member, instance or share is not_found, echoing only what is safe", async () => {
  assertEquals(
    (await get({ member: "nobody", instance: A })).error?.code,
    "not_found",
  );
  const odd = await get({ member: "edge-1", instance: "x\u001b[31m" });
  assertEquals(odd.error?.code, "not_found");
  assertEquals(odd.error?.message.includes("\u001b"), false);
  const unknownPrefix = await get({ member: "edge-1", instance: "ccc" });
  assertEquals(unknownPrefix.error?.code, "not_found");
  assertEquals(unknownPrefix.error?.message.includes("'ccc'"), true);
  const share = await get({
    member: "edge-1",
    instance: A,
    share: "\u001b[31m",
  });
  assertEquals(share.error?.code, "not_found");
  assertEquals(share.error?.message.includes("\u001b"), false);
  assertEquals(
    (await get({ member: "bad name", instance: A })).error?.code,
    "invalid_name",
  );
});

Deno.test("shareGet: carries when the read version was written, and leaves it out when the reader has none", async () => {
  const latest = await get({ member: "edge-1", instance: A });
  assertEquals(latest.data?.updatedAt, "written-2");
  const first = await get({ member: "edge-1", instance: A, version: 1 });
  assertEquals(first.data?.version, 1);
  assertEquals("updatedAt" in first.data!, false);
});
