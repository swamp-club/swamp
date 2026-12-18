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
import type { MergedServeOptions } from "../../serve/serve_config.ts";
import {
  buildServeFederationHub,
  hubRuntime,
  type ServeFederationHubDeps,
} from "./serve_federation_hub.ts";

function deps(
  federation: MergedServeOptions["federation"],
): ServeFederationHubDeps {
  return {
    merged: { federation } as MergedServeOptions,
  } as ServeFederationHubDeps;
}

Deno.test("buildServeFederationHub: builds nothing on a serve that is not a hub", () => {
  for (
    const federation of [
      undefined,
      { hub: "https://hub.example", "join-token-file": "token" },
    ] as const
  ) {
    assertEquals(
      buildServeFederationHub(
        deps(federation as MergedServeOptions["federation"]),
      ),
      undefined,
    );
  }
});

Deno.test("hubRuntime: the hub reports serve's own readiness, read each time", async () => {
  let ready = false;
  const runtime = () =>
    hubRuntime({
      team: () => Promise.resolve(null),
      startedAt: "2026-11-26T11:00:00.000Z",
      ready: () => ready,
    });
  assertEquals((await runtime()).ready, false);
  ready = true;
  assertEquals(await runtime(), {
    team: null,
    startedAt: "2026-11-26T11:00:00.000Z",
    ready: true,
  });
});

Deno.test("buildServeFederationHub: the hub takes shares only with SWAMP_EXPERIMENTAL_FEDERATION_SHARE=1", () => {
  for (const gate of [undefined, "0", "1"]) {
    const built = buildServeFederationHub({
      merged: { federation: { role: "hub" } } as MergedServeOptions,
      repoDir: "/nonexistent",
      repoContext: {},
      lockfilePath: "/nonexistent/lock.json",
      ownExtensionDirs: [],
      instanceId: crypto.randomUUID(),
      auditEmitter: () => undefined,
      env: (name: string) =>
        name === "SWAMP_EXPERIMENTAL_FEDERATION_SHARE" ? gate : undefined,
    } as unknown as ServeFederationHubDeps);
    assertEquals(built?.hub.sharesEnabled, gate === "1");
  }
});
