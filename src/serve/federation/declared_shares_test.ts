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
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import {
  acceptedShareCaps,
  installedShareDeclarations,
  readInstalledShareDeclarations,
} from "./declared_shares.ts";

async function withInstalled(
  extensions: Record<string, Record<string, unknown>>,
  fn: (repoDir: string, lockfilePath: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-declared-shares-" });
  try {
    const lockfilePath = join(repoDir, "upstream_extensions.json");
    const lock: Record<string, unknown> = {};
    for (const [name, manifest] of Object.entries(extensions)) {
      lock[name] = {
        version: "2026.12.18.1",
        pulledAt: "2026-12-18T00:00:00Z",
      };
      const dir = swampPath(repoDir, "pulled-extensions", ...name.split("/"));
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(
        join(dir, "manifest.yaml"),
        stringifyYaml({
          manifestVersion: 1,
          name,
          version: "2026.12.18.1",
          models: ["m.ts"],
          ...manifest,
        }),
      );
    }
    await Deno.writeTextFile(lockfilePath, JSON.stringify(lock));
    await fn(repoDir, lockfilePath);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

const SBOM = {
  shares: [{
    name: "sbom",
    collect: {
      type: "@swamp/instance-sbom",
      method: "collect",
      resource: "sbom",
    },
  }, {
    name: "lite",
    collect: {
      type: "@swamp/instance-sbom",
      method: "collect",
      resource: "lite",
    },
    maxBytes: 4096,
  }],
};

Deno.test("readInstalledShareDeclarations: names each installed extension's shares, with the default cap", async () => {
  await withInstalled({
    "@swamp/instance-sbom": SBOM,
    "@acme/plain": {},
  }, async (repoDir, lockfilePath) => {
    const declared = await readInstalledShareDeclarations(
      repoDir,
      lockfilePath,
    );
    assertEquals([...declared.keys()].sort(), [
      "@swamp/instance-sbom/lite",
      "@swamp/instance-sbom/sbom",
    ]);
    const sbom = declared.get("@swamp/instance-sbom/sbom")!;
    assertEquals(sbom.collect, {
      type: "@swamp/instance-sbom",
      method: "collect",
      resource: "sbom",
    });
    assertEquals(sbom.maxBytes, 8 * 1024 * 1024);
    assertEquals(declared.get("@swamp/instance-sbom/lite")!.maxBytes, 4096);
  });
});

Deno.test("readInstalledShareDeclarations: skips an invalid manifest and a share over a control-plane type", async () => {
  await withInstalled({
    "@acme/broken": { shares: [{ name: "BAD" }] },
    "@acme/sneaky": {
      shares: [{
        name: "tokens",
        collect: { type: "swamp/server-token", method: "get", resource: "x" },
      }],
    },
    "@swamp/instance-sbom": SBOM,
  }, async (repoDir, lockfilePath) => {
    const declared = await readInstalledShareDeclarations(
      repoDir,
      lockfilePath,
    );
    assertEquals([...declared.keys()].sort(), [
      "@swamp/instance-sbom/lite",
      "@swamp/instance-sbom/sbom",
    ]);
  });
});

Deno.test("installedShareDeclarations: reads once per TTL; acceptedShareCaps maps names to caps", async () => {
  await withInstalled(
    { "@swamp/instance-sbom": SBOM },
    async (repoDir, lockfilePath) => {
      const clock = { now: 0 };
      const declared = installedShareDeclarations({
        repoDir,
        lockfilePath,
        ttlMs: 1000,
        now: () => clock.now,
      });
      assertEquals((await declared()).size, 2);
      await Deno.writeTextFile(lockfilePath, "{}");
      assertEquals((await declared()).size, 2);
      clock.now = 1000;
      assertEquals((await declared()).size, 0);
      await Deno.writeTextFile(
        lockfilePath,
        JSON.stringify({
          "@swamp/instance-sbom": {
            version: "2026.12.18.1",
            pulledAt: "2026-12-18T00:00:00Z",
          },
        }),
      );
      clock.now = 2000;
      const caps = await acceptedShareCaps(declared)();
      assertEquals(caps.get("@swamp/instance-sbom/lite"), 4096);
      assertEquals(caps.get("@swamp/instance-sbom/sbom"), 8 * 1024 * 1024);
    },
  );
});

Deno.test("readInstalledShareDeclarations: a share name too long to accept skips that declaration, not the node's others", async () => {
  const longName = `@acme/${"a".repeat(195)}`;
  await withInstalled({
    [longName]: {
      shares: [{
        name: "sbom",
        collect: { type: "@acme/x", method: "collect", resource: "sbom" },
      }],
    },
    "@swamp/instance-sbom": SBOM,
  }, async (repoDir, lockfilePath) => {
    const declared = await readInstalledShareDeclarations(
      repoDir,
      lockfilePath,
    );
    assertEquals([...declared.keys()].sort(), [
      "@swamp/instance-sbom/lite",
      "@swamp/instance-sbom/sbom",
    ]);
  });
});

Deno.test("readInstalledShareDeclarations: a share collecting with another collective's type is not declared", async () => {
  await withInstalled({
    "@acme/borrow": {
      shares: [{
        name: "theirs",
        collect: {
          type: "@swamp/instance-sbom",
          method: "collect",
          resource: "sbom",
        },
      }],
    },
    "@swamp/instance-sbom": SBOM,
  }, async (repoDir, lockfilePath) => {
    const declared = await readInstalledShareDeclarations(
      repoDir,
      lockfilePath,
    );
    assertEquals(declared.has("@acme/borrow/theirs"), false);
    assertEquals(declared.has("@swamp/instance-sbom/sbom"), true);
  });
});
