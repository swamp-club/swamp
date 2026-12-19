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
import { waitFor } from "@swamp-club/swamp-testing";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  buildServeFederationMember,
  memberShares,
  memberWorkers,
  type ServeFederationMemberDeps,
} from "./serve_federation_member.ts";
import { MemoryControlPlaneStore } from "../../serve/federation/federation_hub_test_helpers.ts";
import {
  AtomicMemoryStore,
  FakeHub,
  memberNode,
} from "../../serve/federation/member_check_in_test_helpers.ts";

const SHARE = "@swamp/instance-sbom/sbom";

const LIVE = [
  { swampVersion: "1.0.0", labelKeys: ["region", "gpu"] },
  { swampVersion: "1.0.0", labelKeys: ["region"] },
  { swampVersion: "1.1.0", labelKeys: [] },
];

Deno.test("memberWorkers: a serve on its own counts the workers connected to it", () => {
  assertEquals(memberWorkers({ teamMode: "local", liveWorkers: () => LIVE }), {
    workers: {
      total: 3,
      byVersion: { "1.0.0": 2, "1.1.0": 1 },
      byLabelKey: { region: 2, gpu: 1 },
    },
  });
});

Deno.test("memberWorkers: a team counts the shared worker records, so instances never disagree", () => {
  for (const teamMode of ["v3", "v2-shared"] as const) {
    assertEquals(memberWorkers({ teamMode, liveWorkers: () => LIVE }), {});
  }
});

Deno.test("buildServeFederationMember: an error while building is logged and leaves serve without a member", () => {
  const deps = {
    merged: { federation: { hub: "https://hub.example.com" } },
    instanceId: "not-a-uuid",
  } as unknown as ServeFederationMemberDeps;
  assertEquals(buildServeFederationMember(deps), undefined);
});

Deno.test("buildServeFederationMember: reports whether serve.yaml names a join-token-file", () => {
  for (const tokenFile of [undefined, "/repo/join-token.txt"]) {
    const deps = {
      merged: {
        federation: {
          hub: "https://hub.example.com",
          ...(tokenFile !== undefined ? { "join-token-file": tokenFile } : {}),
        },
      },
      instanceId: crypto.randomUUID(),
      store: new MemoryControlPlaneStore(),
    } as unknown as ServeFederationMemberDeps;
    const member = buildServeFederationMember(deps);
    assertEquals(member?.joinTokenFileSet, tokenFile !== undefined);
  }
});

Deno.test("buildServeFederationMember: federation.share is honoured with no environment variable, and nothing warns", async () => {
  const deps = {
    merged: {
      federation: {
        hub: "https://hub.example.com",
        share: ["@swamp/instance-sbom/sbom"],
      },
    },
    instanceId: crypto.randomUUID(),
    store: new MemoryControlPlaneStore(),
    repoDir: "/nonexistent",
    lockfilePath: "/nonexistent/lock.json",
    ownExtensionDirs: [],
    repoContext: { unifiedDataRepo: {} },
  } as unknown as ServeFederationMemberDeps;
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [{
      category: ["serve"],
      lowestLevel: "warning",
      sinks: ["capture"],
    }],
    reset: true,
  });
  try {
    assertEquals(buildServeFederationMember(deps) !== undefined, true);
  } finally {
    await reset();
  }
  assertEquals(records, []);
  assert(memberShares(deps, ["@swamp/instance-sbom/sbom"]) !== undefined);
});

Deno.test("memberShares: a member naming no share reads no declarations and sends no shares key; one naming shares sends its map, even empty", async () => {
  for (const names of [undefined, [], [SHARE]]) {
    let declarationReads = 0;
    const shares = memberShares({
      repoDir: "/nonexistent",
      lockfilePath: "/nonexistent/lock.json",
      ownExtensionDirs: [],
      instanceId: crypto.randomUUID(),
      declaredShares: () => {
        declarationReads++;
        return Promise.resolve(new Map());
      },
    }, names);
    const hub = new FakeHub();
    hub.intervalSeconds = 0.01;
    const node = await memberNode(new AtomicMemoryStore(), hub, {
      token: hub.mintToken(),
      ...(shares !== undefined ? { shares } : {}),
    });
    node.service.start();
    try {
      await waitFor(() => hub.sentShares.length >= 3, "three check-ins");
    } finally {
      await node.service.stop();
    }
    const label = JSON.stringify(names);
    if (names === undefined || names.length === 0) {
      assertEquals(declarationReads, 0, label);
      assertEquals(hub.sentShares.every((s) => s === undefined), true, label);
    } else {
      assert(declarationReads > 0, label);
      assertEquals(hub.sentShares.at(-1), {}, label);
    }
  }
});
