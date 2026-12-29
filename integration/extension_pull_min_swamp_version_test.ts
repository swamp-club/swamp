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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { walk } from "@std/fs";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createExtensionPullDeps,
  installExtension,
} from "../src/libswamp/extensions/pull.ts";
import {
  exitCodeForError,
  renderError,
} from "../src/presentation/output/error_output.ts";
import { computeChecksum } from "../src/domain/models/checksum.ts";
import { UserError } from "../src/domain/errors.ts";
import { SWAMP_TOO_OLD_CODE } from "../src/domain/extensions/minimum_swamp_version.ts";
import { buildRawTarGz } from "../src/infrastructure/archive/raw_tar_test_helpers.ts";

await initializeLogging({});

const EXT_VERSION = "2026.12.11.1";
const MINIMUM = "20261211.120000.0";
const RELEASE_BELOW = "20261210.000000.0-sha.abc12345";
const RELEASE_AT = "20261211.120000.0-sha.abc12345";
const RELEASE_ABOVE = "20270101.000000.0-sha.abc12345";
const DEV_BUILD = "20260206.200442.0-sha.";

async function archiveFor(
  name: string,
  opts: { minSwampVersion?: string; dependencies?: string[] },
) {
  const skill = `skill-${name.split("/").pop()}`;
  return await buildRawTarGz([
    { path: "extension/", typeflag: "5" },
    {
      path: "extension/manifest.yaml",
      typeflag: "0",
      body: [
        "manifestVersion: 1",
        `name: "${name}"`,
        `version: "${EXT_VERSION}"`,
        ...(opts.minSwampVersion
          ? [`minSwampVersion: "${opts.minSwampVersion}"`]
          : []),
        "skills:",
        `  - ${skill}`,
        ...(opts.dependencies
          ? ["dependencies:", ...opts.dependencies.map((d) => `  - "${d}"`)]
          : []),
      ].join("\n"),
    },
    { path: `extension/skills/${skill}/SKILL.md`, typeflag: "0", body: name },
  ]);
}

async function serveRegistry(archives: Map<string, Uint8Array<ArrayBuffer>>) {
  const checksums = new Map<string, string>();
  for (const [name, archive] of archives) {
    checksums.set(name, await computeChecksum(archive));
  }
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      for (const [name, archive] of archives) {
        if (path === `/api/v1/extensions/${name}`) {
          return Response.json({
            name,
            description: "",
            latestVersion: EXT_VERSION,
          });
        }
        if (path === `/api/v1/extensions/${name}/latest`) {
          return Response.json({ latestVersion: EXT_VERSION });
        }
        if (path === `/api/v1/extensions/${name}@${EXT_VERSION}/download`) {
          return new Response(null, {
            status: 302,
            headers: {
              location: `${url.origin}/archive/${encodeURIComponent(name)}`,
            },
          });
        }
        if (path === `/archive/${name}`) return new Response(archive);
        if (path === `/api/v1/extensions/${name}@${EXT_VERSION}/checksum`) {
          return Response.json({ checksum: checksums.get(name) });
        }
      }
      return new Response(null, { status: 404 });
    },
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    async [Symbol.asyncDispose]() {
      await server.shutdown();
    },
  };
}

function captureStderr(run: () => void): string {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    run();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

async function pulledTree(repoDir: string): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of walk(repoDir, { followSymlinks: false })) {
    if (entry.path.includes("pulled-extensions")) paths.push(entry.path);
  }
  return paths;
}

async function withRepo(
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-pull-min-version-" }),
  );
  try {
    const repoDir = join(root, "repo");
    await Deno.mkdir(repoDir);
    await fn(repoDir);
  } finally {
    await Deno.remove(root, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function pull(
  repoDir: string,
  registryUrl: string,
  name: string,
  runningSwampVersion: string,
) {
  const lockfilePath = join(repoDir, "upstream_extensions.json");
  const skillsDirs = [join(repoDir, ".claude", "skills")];
  const deps = await createExtensionPullDeps(
    registryUrl,
    lockfilePath,
    skillsDirs,
    repoDir,
  );
  return await installExtension({ name, version: null }, {
    getExtension: deps.getExtension,
    downloadArchive: deps.downloadArchive,
    getChecksum: deps.getChecksum,
    lockfileRepository: deps.lockfileRepository,
    skillsDirs,
    repoDir,
    force: false,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    runningSwampVersion,
  });
}

async function lockfileText(repoDir: string): Promise<string> {
  return await Deno.readTextFile(join(repoDir, "upstream_extensions.json"))
    .catch(() => "");
}

for (const outputMode of ["log", "json"] as const) {
  Deno.test(`extension pull (${outputMode}): an extension needing a newer swamp is refused with swamp_too_old and nothing is installed`, async () => {
    await withRepo(async (repoDir) => {
      const name = `@test/min-${crypto.randomUUID().slice(0, 8)}`;
      await using registry = await serveRegistry(
        new Map([[name, await archiveFor(name, { minSwampVersion: MINIMUM })]]),
      );
      let thrown: unknown;
      try {
        await pull(repoDir, registry.url, name, RELEASE_BELOW);
      } catch (error) {
        thrown = error;
      }
      assert(thrown instanceof UserError, String(thrown));
      assertEquals(thrown.code, SWAMP_TOO_OLD_CODE);
      assertEquals(exitCodeForError(thrown), 1);

      const stderr = captureStderr(() => renderError(thrown, outputMode));
      if (outputMode === "json") {
        const parsed = JSON.parse(stderr);
        assertEquals(parsed.code, SWAMP_TOO_OLD_CODE);
        assertStringIncludes(parsed.error, `${name}@${EXT_VERSION}`);
        assertStringIncludes(parsed.error, MINIMUM);
        assertStringIncludes(parsed.error, RELEASE_BELOW);
      } else {
        assertStringIncludes(stderr, `${name}@${EXT_VERSION}`);
        assertStringIncludes(stderr, MINIMUM);
        assertStringIncludes(stderr, RELEASE_BELOW);
      }

      assertEquals(await pulledTree(repoDir), []);
      assertEquals((await lockfileText(repoDir)).includes(name), false);
    });
  });
}

for (
  const [label, minimum, running] of [
    ["the release equals the minimum", MINIMUM, RELEASE_AT],
    ["the release is newer than the minimum", MINIMUM, RELEASE_ABOVE],
    ["the running swamp is a dev build", MINIMUM, DEV_BUILD],
    ["the manifest declares no minimum", undefined, RELEASE_BELOW],
  ] as const
) {
  Deno.test(`extension pull: an extension installs when ${label}`, async () => {
    await withRepo(async (repoDir) => {
      const name = `@test/min-${crypto.randomUUID().slice(0, 8)}`;
      await using registry = await serveRegistry(
        new Map([[name, await archiveFor(name, { minSwampVersion: minimum })]]),
      );
      await pull(repoDir, registry.url, name, running);
      assertStringIncludes(await lockfileText(repoDir), name);
      const manifest = await Deno.readTextFile(
        join(
          repoDir,
          ".swamp",
          "pulled-extensions",
          ...name.split("/"),
          "manifest.yaml",
        ),
      ).catch(() =>
        Deno.readTextFile(
          join(
            repoDir,
            ".swamp",
            "config",
            "pulled-extensions",
            ...name.split("/"),
            "manifest.yaml",
          ),
        )
      );
      assertEquals(manifest.includes(MINIMUM), minimum !== undefined);
    });
  });
}

// the parent rolls forward as it does for any failed dependency; only what the
// refusal owns is asserted
Deno.test("extension pull: a dependency needing a newer swamp is refused and is neither installed nor locked", async () => {
  await withRepo(async (repoDir) => {
    const id = crypto.randomUUID().slice(0, 8);
    const parent = `@test/parent-${id}`;
    const child = `@test/child-${id}`;
    await using registry = await serveRegistry(
      new Map([
        [parent, await archiveFor(parent, { dependencies: [child] })],
        [child, await archiveFor(child, { minSwampVersion: MINIMUM })],
      ]),
    );
    let thrown: unknown;
    try {
      await pull(repoDir, registry.url, parent, RELEASE_BELOW);
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof UserError, String(thrown));
    assertEquals(thrown.code, SWAMP_TOO_OLD_CODE);
    assertStringIncludes(thrown.message, child);
    assertEquals(
      (await pulledTree(repoDir)).filter((p) => p.includes(child)),
      [],
    );
    // the parent's entry names it as a dependency; it has no entry of its own
    const locked = JSON.parse(await lockfileText(repoDir));
    assertEquals(Object.hasOwn(locked, child), false);
  });
});

for (
  const line of [
    "minSwampVersion:",
    "minSwampVersion: null",
    'minSwampVersion: ""',
    'minSwampVersion: "  "',
  ]
) {
  Deno.test(`extension pull: \`${line}\` means no minimum, so a pre-minimum swamp installs it as without the field`, async () => {
    await withRepo(async (repoDir) => {
      const name = `@test/blank-${crypto.randomUUID().slice(0, 8)}`;
      const skill = `skill-${name.split("/").pop()}`;
      const archive = await buildRawTarGz([
        { path: "extension/", typeflag: "5" },
        {
          path: "extension/manifest.yaml",
          typeflag: "0",
          body: [
            "manifestVersion: 1",
            `name: "${name}"`,
            `version: "${EXT_VERSION}"`,
            line,
            "skills:",
            `  - ${skill}`,
          ].join("\n"),
        },
        {
          path: `extension/skills/${skill}/SKILL.md`,
          typeflag: "0",
          body: name,
        },
      ]);
      await using registry = await serveRegistry(new Map([[name, archive]]));
      await pull(repoDir, registry.url, name, RELEASE_BELOW);
      assertStringIncludes(await lockfileText(repoDir), name);
    });
  });
}

// the registry refuses the download itself for a client below the minimum, so
// this passes only when the refusal's code survives the API client
function serveRefusingRegistry(name: string) {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path === `/api/v1/extensions/${name}`) {
        return Response.json({
          name,
          description: "",
          latestVersion: EXT_VERSION,
        });
      }
      if (path === `/api/v1/extensions/${name}/latest`) {
        return Response.json({ latestVersion: EXT_VERSION });
      }
      if (path === `/api/v1/extensions/${name}@${EXT_VERSION}/download`) {
        return Response.json({
          error:
            `Extension ${name}@${EXT_VERSION} requires swamp ${MINIMUM} or newer; this swamp is ${RELEASE_BELOW}. Run 'swamp update' to upgrade.`,
          code: SWAMP_TOO_OLD_CODE,
        }, { status: 409 });
      }
      return new Response(null, { status: 404 });
    },
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    async [Symbol.asyncDispose]() {
      await server.shutdown();
    },
  };
}

Deno.test("extension pull (json): the registry's own 409 swamp_too_old refusal keeps its code in the --json envelope", async () => {
  await withRepo(async (repoDir) => {
    const name = `@test/min-${crypto.randomUUID().slice(0, 8)}`;
    await using registry = await serveRefusingRegistry(name);
    let thrown: unknown;
    try {
      await pull(repoDir, registry.url, name, RELEASE_BELOW);
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof UserError, String(thrown));
    assertEquals(thrown.code, SWAMP_TOO_OLD_CODE);
    const parsed = JSON.parse(captureStderr(() => renderError(thrown, "json")));
    assertEquals(parsed.code, SWAMP_TOO_OLD_CODE);
    assertStringIncludes(parsed.error, MINIMUM);
    assertEquals(await pulledTree(repoDir), []);
  });
});
