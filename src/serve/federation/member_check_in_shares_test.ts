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
import { ShareDigest } from "../../domain/serve/share_name.ts";
import {
  AtomicMemoryStore,
  FakeHub,
  memberNode,
} from "./member_check_in_test_helpers.ts";
import type { MemberShares, ShareDocument } from "./member_shares.ts";

const SHARE = "@swamp/instance-sbom/sbom";
const OTHER = "@swamp/instance-sbom/lite";

function fastHub(): FakeHub {
  const hub = new FakeHub();
  hub.intervalSeconds = 0.01;
  return hub;
}

async function doc(text: string): Promise<ShareDocument> {
  const bytes = new TextEncoder().encode(text);
  return { bytes, digest: await ShareDigest.of(bytes) };
}

function source(
  collect: () => Promise<ReadonlyMap<string, ShareDocument> | undefined>,
): MemberShares {
  return { collect };
}

Deno.test("MemberCheckInService: each check-in carries this instance's share digests; wanted ones are uploaded", async () => {
  const hub = fastHub();
  const sbom = await doc('{"components":[]}');
  const lite = await doc("{}");
  hub.wantShares = [SHARE, "@acme/not/sent"];
  const node = await memberNode(new AtomicMemoryStore(), hub, {
    token: hub.mintToken(),
    shares: source(() =>
      Promise.resolve(new Map([[SHARE, sbom], [OTHER, lite]]))
    ),
  });
  node.service.start();
  try {
    await waitFor(() => hub.uploads.length >= 1, "an upload");
  } finally {
    await node.service.stop();
  }
  assertEquals(hub.sentShares[0], {
    [SHARE]: sbom.digest.value,
    [OTHER]: lite.digest.value,
  });
  assertEquals(hub.uploads[0], {
    share: SHARE,
    digest: sbom.digest.value,
    text: '{"components":[]}',
  });
  assertEquals(hub.uploads.every((u) => u.share === SHARE), true);
});

Deno.test("MemberCheckInService: without shares, or when they could not be read, no shares key is sent", async () => {
  for (const shares of [undefined, source(() => Promise.resolve(undefined))]) {
    const hub = fastHub();
    hub.wantShares = [SHARE];
    const node = await memberNode(new AtomicMemoryStore(), hub, {
      token: hub.mintToken(),
      ...(shares !== undefined ? { shares } : {}),
    });
    node.service.start();
    try {
      await waitFor(() => hub.checkIns.length >= 2, "two check-ins");
    } finally {
      await node.service.stop();
    }
    assertEquals(hub.sentShares.every((s) => s === undefined), true);
    assertEquals(hub.uploads, []);
  }
});

Deno.test("MemberCheckInService: an empty share list is sent as an empty map", async () => {
  const hub = fastHub();
  const node = await memberNode(new AtomicMemoryStore(), hub, {
    token: hub.mintToken(),
    shares: source(() => Promise.resolve(new Map())),
  });
  node.service.start();
  try {
    await waitFor(() => hub.checkIns.length >= 1, "a check-in");
  } finally {
    await node.service.stop();
  }
  assertEquals(hub.sentShares[0], {});
});

Deno.test("MemberCheckInService: a failed upload or a throwing share source never stops check-ins", async () => {
  const hub = fastHub();
  hub.wantShares = [SHARE];
  for (let i = 0; i < 3; i++) {
    hub.scriptedUploads.push({ kind: "rejected", status: 413 });
  }
  let calls = 0;
  const sbom = await doc("{}");
  const node = await memberNode(new AtomicMemoryStore(), hub, {
    token: hub.mintToken(),
    shares: source(() => {
      calls++;
      return calls === 2
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(new Map([[SHARE, sbom]]));
    }),
  });
  node.service.start();
  try {
    await waitFor(() => hub.uploads.length >= 4, "uploads past the failures");
  } finally {
    await node.service.stop();
  }
  assertEquals(hub.sentShares[1], undefined);
  const instance = await node.links.readInstance(node.instanceId);
  assertEquals(instance?.result, "ok");
});

Deno.test("MemberCheckInService: starts its share collection with itself and stops it on stop", async () => {
  const hub = fastHub();
  const calls: string[] = [];
  const node = await memberNode(new AtomicMemoryStore(), hub, {
    token: hub.mintToken(),
    shares: {
      collect: () => Promise.resolve(undefined),
      start: () => void calls.push("start"),
      stop: () => {
        calls.push("stop");
        return Promise.reject(new Error("a collector failed to stop"));
      },
    },
  });
  node.service.start();
  try {
    await waitFor(() => hub.checkIns.length >= 1, "a check-in");
  } finally {
    await node.service.stop();
  }
  assertEquals(calls, ["start", "stop"]);
  const instance = await node.links.readInstance(node.instanceId);
  assertEquals(instance?.stoppedAt !== null, true);
});
