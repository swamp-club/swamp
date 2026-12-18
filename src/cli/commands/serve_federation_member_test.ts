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
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  buildServeFederationMember,
  memberWorkers,
  type ServeFederationMemberDeps,
} from "./serve_federation_member.ts";
import { MemoryControlPlaneStore } from "../../serve/federation/federation_hub_test_helpers.ts";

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

Deno.test("buildServeFederationMember: federation.share without the gate is a warning that it is ignored", async () => {
  for (const gate of [undefined, "1"]) {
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
      env: (name: string) =>
        name === "SWAMP_EXPERIMENTAL_FEDERATION_SHARE" ? gate : undefined,
    } as unknown as ServeFederationMemberDeps;
    const records: string[] = [];
    await configure({
      sinks: {
        capture: (record: LogRecord) => records.push(JSON.stringify(record)),
      },
      loggers: [{
        category: ["serve"],
        lowestLevel: "debug",
        sinks: ["capture"],
      }],
      reset: true,
    });
    try {
      assertEquals(buildServeFederationMember(deps) !== undefined, true);
    } finally {
      await reset();
    }
    assertEquals(
      records.some((line) => line.includes("ignored without")),
      gate === undefined,
    );
  }
});
