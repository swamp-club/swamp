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

/**
 * the real install-context factories read extensionInstallPolicy from
 * .swamp.yaml and refuse against a fake registry before any archive is fetched
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createExtensionPullDeps,
  createInstallContext,
  extensionPull,
  installExtension,
} from "../src/libswamp/extensions/pull.ts";
import { extensionInstall } from "../src/libswamp/extensions/install.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { ExtensionInstallRefusedError } from "../src/domain/extensions/extension_install_policy.ts";
import { buildExtensionArchive } from "./extension_registry_fixture.ts";

await initializeLogging({});

const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";
const VERSION = "2026.01.01.1";
const PARENT = "@swamp/policy-parent";
const CHILD = "@acme/policy-child";

interface Registry {
  /** per name; null makes the version detail omit its dependency list */
  readonly dependencies: Record<string, string[] | null>;
  readonly archives: Record<string, Uint8Array>;
}

function registry(reg: Registry, downloads: string[]) {
  return (request: Request): Response => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    if (url.origin === ARCHIVE_HOST) {
      const name = path.slice(1);
      downloads.push(name);
      return new Response(new Uint8Array(reg.archives[name]));
    }
    const versioned = path.match(
      /^\/api\/v1\/extensions\/(.+)@([^/]+)(\/.*)?$/,
    );
    if (versioned) {
      const [, name, version, rest] = versioned;
      if (rest === "/download") {
        return new Response(null, {
          status: 302,
          headers: { location: `${ARCHIVE_HOST}/${encodeURIComponent(name)}` },
        });
      }
      if (rest === "/checksum") return new Response(null, { status: 404 });
      const deps = reg.dependencies[name];
      return Response.json({
        name,
        version: {
          version,
          channel: "stable",
          publishedAt: "2026-01-01T00:00:00Z",
          ...(deps === null ? {} : { dependencies: deps ?? [] }),
        },
      });
    }
    const name = path.replace(/^\/api\/v1\/extensions\//, "");
    if (name in reg.archives) {
      return Response.json({
        name,
        description: "policy fixture",
        latestVersion: VERSION,
      });
    }
    return Response.json({ error: "Extension not found" }, { status: 404 });
  };
}

async function withRepo(
  marker: string,
  fn: (repoDir: string, lockfilePath: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp_install_policy_" });
  try {
    const repoDir = join(root, "repo");
    const home = join(root, "home");
    await Deno.mkdir(repoDir, { recursive: true });
    await Deno.mkdir(home, { recursive: true });
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      `swampVersion: "20261218.000000.0"\ninitializedAt: "2026-12-18T00:00:00.000Z"\n${marker}`,
    );
    await withMockedEnv(
      {
        HOME: home,
        SWAMP_HOME: home,
        SWAMP_CONFIG_DIR: join(home, ".config", "swamp"),
        SWAMP_CLUB_URL: REGISTRY,
        SWAMP_API_KEY: undefined,
      },
      () => fn(repoDir, join(repoDir, "upstream_extensions.json")),
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

async function fixture(): Promise<Registry> {
  return {
    dependencies: { [PARENT]: [CHILD], [CHILD]: [] },
    archives: {
      [PARENT]: await buildExtensionArchive(PARENT, VERSION, [CHILD]),
      [CHILD]: await buildExtensionArchive(CHILD, VERSION),
    },
  };
}

const TRUSTED = "extensionInstallPolicy: trusted\n";

Deno.test("extension pull: a trusted policy refuses an untrusted dependency before any download", async () => {
  const reg = await fixture();
  const downloads: string[] = [];
  await withRepo(TRUSTED, async (repoDir, lockfilePath) => {
    await withMockedFetch(registry(reg, downloads), async () => {
      const deps = await createExtensionPullDeps(
        REGISTRY,
        lockfilePath,
        [join(repoDir, ".claude", "skills")],
        repoDir,
      );
      const error = await assertRejects(
        () =>
          collect(
            extensionPull(createLibSwampContext(), deps, {
              ref: { name: PARENT, version: VERSION },
              force: false,
            }),
          ),
        ExtensionInstallRefusedError,
      );
      assertEquals(error.refused.map((r) => [r.name, r.requiredBy]), [
        [CHILD, PARENT],
      ]);
    });
    assertEquals(downloads, []);
    await assertRejects(() => Deno.stat(lockfilePath), Deno.errors.NotFound);
  });
});

Deno.test("extension install: a lockfile entry with an untrusted dependency fails and downloads nothing", async () => {
  const reg = await fixture();
  const downloads: string[] = [];
  await withRepo(TRUSTED, async (repoDir, lockfilePath) => {
    await Deno.writeTextFile(
      lockfilePath,
      JSON.stringify({
        [PARENT]: {
          version: VERSION,
          files: [`.swamp/pulled-extensions/${PARENT}/manifest.yaml`],
        },
      }),
    );
    await withMockedFetch(registry(reg, downloads), async () => {
      const events = await collect(
        extensionInstall(createLibSwampContext(), {
          lockfilePath,
          repoDir,
          refreshFromDatastore: false,
          createInstallContext: () =>
            createInstallContext(REGISTRY, {
              lockfilePath,
              skillsDirs: [join(repoDir, ".claude", "skills")],
              repoDir,
              force: false,
            }),
        }),
      );
      const completed = events.find((e) => e.kind === "completed");
      assert(completed?.kind === "completed");
      assertEquals(completed.data.failed, 1);
      const entry = completed.data.entries[0];
      assert(entry.status === "failed");
      assertStringIncludes(
        String(entry.error),
        "swamp extension trust add acme",
      );
    });
    assertEquals(downloads, []);
  });
});

Deno.test("extension update path: the install context refuses when the registry omits a version's dependencies", async () => {
  const reg = await fixture();
  reg.dependencies[PARENT] = null;
  const downloads: string[] = [];
  await withRepo(
    "trustedCollectives: [swamp, acme]\n" + TRUSTED,
    async (repoDir, lockfilePath) => {
      await withMockedFetch(registry(reg, downloads), async () => {
        const ctx = await createInstallContext(REGISTRY, {
          lockfilePath,
          skillsDirs: [join(repoDir, ".claude", "skills")],
          repoDir,
          force: false,
        });
        const error = await assertRejects(
          () => installExtension({ name: PARENT, version: VERSION }, ctx),
          ExtensionInstallRefusedError,
        );
        assertEquals(error.refused[0].reason, "dependencies-unknown");
      });
      assertEquals(downloads, []);
    },
  );
});

Deno.test("extension pull: trusting the collective lets the same tree install", async () => {
  const reg = await fixture();
  const downloads: string[] = [];
  await withRepo(
    "trustedCollectives: [swamp, acme]\n" + TRUSTED,
    async (repoDir, lockfilePath) => {
      await withMockedFetch(registry(reg, downloads), async () => {
        const ctx = await createInstallContext(REGISTRY, {
          lockfilePath,
          skillsDirs: [join(repoDir, ".claude", "skills")],
          repoDir,
          force: false,
        });
        const result = await installExtension(
          { name: PARENT, version: VERSION },
          ctx,
        );
        assertEquals(result?.dependencyResults.map((d) => d.name), [CHILD]);
      });
      assertEquals(downloads.sort(), [CHILD, PARENT].sort());
    },
  );
});

for (
  const [label, marker] of [["a missing key", ""], [
    "off",
    "extensionInstallPolicy: off\n",
  ]]
) {
  Deno.test(`extension pull: ${label} installs an untrusted tree as before`, async () => {
    const reg = await fixture();
    const downloads: string[] = [];
    await withRepo(marker, async (repoDir, lockfilePath) => {
      await withMockedFetch(registry(reg, downloads), async () => {
        const ctx = await createInstallContext(REGISTRY, {
          lockfilePath,
          skillsDirs: [join(repoDir, ".claude", "skills")],
          repoDir,
          force: false,
        });
        assertEquals(ctx.installPolicy, null);
        await installExtension({ name: PARENT, version: VERSION }, ctx);
      });
      assertEquals(downloads.sort(), [CHILD, PARENT].sort());
    });
  });
}
