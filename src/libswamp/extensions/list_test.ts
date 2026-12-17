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
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createExtensionListDeps,
  extensionList,
  type ExtensionListDeps,
  type ExtensionListEvent,
} from "./list.ts";
import { join } from "@std/path";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";
import { assertPathEquals } from "../../infrastructure/persistence/path_test_helpers.ts";
import type { UpstreamExtensionsMap } from "../../infrastructure/persistence/upstream_extensions.ts";
import { readInstalledExtensionDigest } from "../../infrastructure/persistence/installed_extension_digest_reader.ts";
import {
  findStalePulledExtensions,
  readInstalledEntries,
} from "../../infrastructure/persistence/installed_entries.ts";

function makeDeps(upstream?: UpstreamExtensionsMap): ExtensionListDeps {
  const cache: UpstreamExtensionsMap = upstream ?? {
    "@ns/beta": { version: "1.0.0", pulledAt: "2026-01-02" },
    "@ns/alpha": {
      version: "2.0.0",
      pulledAt: "2026-01-01",
      files: ["a.ts"],
    },
  };
  return {
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      cache,
    ),
  };
}

Deno.test("extensionList yields sorted extensions", async () => {
  const deps = makeDeps();
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), deps),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    ExtensionListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.extensions.length, 2);
  assertEquals(completed.data.extensions[0].name, "@ns/alpha");
  assertEquals(completed.data.extensions[1].name, "@ns/beta");
});

Deno.test("extensionList yields empty list when no extensions", async () => {
  const deps = makeDeps({});
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), deps),
  );

  const completed = events[1] as Extract<
    ExtensionListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.extensions.length, 0);
});

async function listed(deps: ExtensionListDeps) {
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), deps),
  );
  return (events[1] as Extract<ExtensionListEvent, { kind: "completed" }>)
    .data.extensions;
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp_list_" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("extensionList flags an on-disk version that differs from the lockfile pin", async () => {
  const deps: ExtensionListDeps = {
    ...makeDeps({
      "@ns/skewed": { version: "1.0.0", pulledAt: "2026-01-01" },
      "@ns/matching": { version: "2.0.0", pulledAt: "2026-01-01" },
      "@ns/unknown": { version: "3.0.0", pulledAt: "2026-01-01" },
    }),
    readOnDiskVersion: (name) =>
      name === "@ns/skewed"
        ? "1.1.0"
        : name === "@ns/matching"
        ? "2.0.0"
        : null,
  };
  const exts = await listed(deps);
  const byName = Object.fromEntries(exts.map((e) => [e.name, e]));
  assertEquals(byName["@ns/skewed"].onDiskVersion, "1.1.0");
  assertEquals("onDiskVersion" in byName["@ns/matching"], false);
  assertEquals("onDiskVersion" in byName["@ns/unknown"], false);
});

Deno.test("extensionList does not flag skew for an entry without a pinned version", async () => {
  const deps: ExtensionListDeps = {
    ...makeDeps({
      "@ns/unpinned": { version: "", pulledAt: "2026-01-01" },
    }),
    readOnDiskVersion: () => "1.1.0",
  };
  const exts = await listed(deps);
  assertEquals("onDiskVersion" in exts[0], false);
});

Deno.test("extensionList does not flag skew for a version-constraint pin", async () => {
  const deps: ExtensionListDeps = {
    ...makeDeps({
      "@ns/ranged": { version: "^1.0.0", pulledAt: "2026-01-01" },
    }),
    readOnDiskVersion: () => "1.2.0",
  };
  const exts = await listed(deps);
  assertEquals("onDiskVersion" in exts[0], false);
});

Deno.test("createExtensionListDeps reads the given managed lockfile and the transitional local one", async () => {
  await withTempDir(async (dir) => {
    const managed = join(dir, "cache", "upstream_extensions.json");
    const local = join(dir, ".swamp", "config", "upstream_extensions.json");
    await Deno.mkdir(join(dir, "cache"), { recursive: true });
    await Deno.mkdir(join(dir, ".swamp", "config"), { recursive: true });
    await Deno.mkdir(join(resolvePulledExtensionsRoot(dir), "@ns", "auto"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      managed,
      JSON.stringify({ "@ns/team": { version: "1", pulledAt: "x" } }),
    );
    await Deno.writeTextFile(
      local,
      JSON.stringify({
        "@ns/auto": {
          version: "2",
          pulledAt: "y",
          files: [".swamp/pulled-extensions/skills/auto/SKILL.md"],
        },
        "@ns/team": { version: "local", pulledAt: "z" },
        "@ns/gone": {
          version: "3",
          pulledAt: "w",
          files: [".swamp/bundles/abc/gone.js"],
        },
        "@ns/null": null,
      }),
    );
    const exts = await listed(
      await createExtensionListDeps(dir, managed, local),
    );
    assertEquals(exts.map((e) => [e.name, e.version, e.autoResolved]), [
      ["@ns/auto", "2", true],
      ["@ns/team", "1", undefined],
    ]);
    assertEquals(exts[0].removeToReinstall?.length, 2);
    assertPathEquals(
      exts[0].removeToReinstall?.[1] ?? "",
      ".swamp/pulled-extensions/skills/auto",
    );
    assertEquals("removeToReinstall" in exts[1], false);
  });
});

Deno.test("createExtensionListDeps retries once when the lockfile is caught mid-write", async () => {
  await withTempDir(async (dir) => {
    const managed = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(managed, "{ truncated");
    let retries = 0;
    const deps = await createExtensionListDeps(dir, managed, undefined, {
      waitBeforeRetry: async () => {
        retries++;
        await Deno.writeTextFile(
          managed,
          JSON.stringify({ "@ns/team": { version: "1", pulledAt: "x" } }),
        );
      },
    });
    assertEquals(retries, 1);
    assertEquals((await listed(deps)).map((e) => e.name), ["@ns/team"]);
  });
});

Deno.test("createExtensionListDeps lists nothing from install staging", async () => {
  await withTempDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({ "@ns/team": { version: "1", pulledAt: "x" } }),
    );
    const pulled = resolvePulledExtensionsRoot(dir);
    await Deno.mkdir(join(pulled, "@ns", "team"), { recursive: true });
    await Deno.writeTextFile(
      join(pulled, "@ns", "team", "manifest.yaml"),
      'name: "@ns/team"\nversion: "1"\n',
    );
    const staged = join(pulled, ".swamp-staging", crypto.randomUUID());
    await Deno.mkdir(join(staged, "new", "0"), { recursive: true });
    await Deno.writeTextFile(
      join(staged, "manifest.yaml"),
      'name: "@ns/team"\nversion: "2"\n',
    );

    const exts = await listed(await createExtensionListDeps(dir, lockfile));
    assertEquals(exts.map((e) => [e.name, e.version]), [["@ns/team", "1"]]);
    assertEquals("onDiskVersion" in exts[0], false);
  });
});

Deno.test("extensionList reports a recorded published channel, and ignores a hand-edited one", async () => {
  const deps = makeDeps({
    "@ns/exact": {
      version: "2026.10.01.1",
      pulledAt: "2026-01-01",
      publishedChannel: "beta",
    },
    "@ns/edited": {
      version: "2026.10.01.1",
      pulledAt: "2026-01-01",
      publishedChannel: "nightly",
    },
  });
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    ExtensionListEvent,
    { kind: "completed" }
  >;
  const [edited, exact] = completed.data.extensions;
  assertEquals(exact.publishedChannel, "beta");
  assertEquals(exact.channel, undefined);
  assertEquals("publishedChannel" in edited, false);
});

Deno.test("createExtensionListDeps marks a pinned entry whose files are not on disk as missing", async () => {
  await withTempDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    const file = (name: string, rel: string) =>
      `.swamp/pulled-extensions/${name}/${rel}`;
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@ns/absent": {
          version: "1",
          pulledAt: "x",
          files: [file("@ns/absent", "manifest.yaml")],
        },
        "@ns/truncated": {
          version: "1",
          pulledAt: "x",
          files: [
            file("@ns/truncated", "manifest.yaml"),
            file("@ns/truncated", "models/m.ts"),
          ],
        },
        "@ns/intact": {
          version: "1",
          pulledAt: "x",
          files: [file("@ns/intact", "manifest.yaml")],
        },
      }),
    );
    const pulled = resolvePulledExtensionsRoot(dir);
    for (const name of ["@ns/truncated", "@ns/intact"]) {
      await Deno.mkdir(join(pulled, name), { recursive: true });
      await Deno.writeTextFile(
        join(pulled, name, "manifest.yaml"),
        `name: "${name}"\nversion: "1"\n`,
      );
    }

    const exts = await listed(await createExtensionListDeps(dir, lockfile));
    assertEquals(
      exts.map((e) => [e.name, e.missing, e.missingFiles]),
      [
        ["@ns/absent", "absent", [file("@ns/absent", "manifest.yaml")]],
        ["@ns/intact", undefined, undefined],
        ["@ns/truncated", "truncated", [
          file("@ns/truncated", "models/m.ts"),
        ]],
      ],
    );
  });
});

Deno.test("createExtensionListDeps marks a shared entry gone from disk as installed on next use in a checkout with a transitional lockfile", async () => {
  await withTempDir(async (dir) => {
    const managed = join(dir, "cache", "upstream_extensions.json");
    const local = join(dir, ".swamp", "config", "upstream_extensions.json");
    await Deno.mkdir(join(dir, "cache"), { recursive: true });
    const manifest = ".swamp/pulled-extensions/@ns/team/manifest.yaml";
    await Deno.writeTextFile(
      managed,
      JSON.stringify({
        "@ns/team": { version: "1", pulledAt: "x", files: [manifest] },
      }),
    );

    const [withLocal] = await listed(
      await createExtensionListDeps(dir, managed, local),
    );
    assertEquals(
      [withLocal.missing, withLocal.installsOnNextUse],
      ["absent", true],
    );

    const [withoutLocal] = await listed(
      await createExtensionListDeps(dir, managed),
    );
    assertEquals(withoutLocal.missing, "absent");
    assertEquals("installsOnNextUse" in withoutLocal, false);
  });
});

async function writeAutoResolved(
  dir: string,
  names: string[],
  checksums: Record<string, string> = {},
): Promise<{ managed: string; local: string }> {
  const managed = join(dir, "cache", "upstream_extensions.json");
  const local = join(dir, ".swamp", "config", "upstream_extensions.json");
  await Deno.mkdir(join(dir, "cache"), { recursive: true });
  await Deno.mkdir(join(dir, ".swamp", "config"), { recursive: true });
  await Deno.writeTextFile(managed, "{}");
  const entries: Record<string, unknown> = {};
  for (const name of names) {
    await Deno.mkdir(join(resolvePulledExtensionsRoot(dir), name), {
      recursive: true,
    });
    entries[name] = {
      version: "1",
      pulledAt: "x",
      files: [],
      ...(checksums[name] ? { filesChecksum: checksums[name] } : {}),
    };
  }
  await Deno.writeTextFile(local, JSON.stringify(entries));
  return { managed, local };
}

Deno.test("createExtensionListDeps classifies auto-resolved rows by the repository's trusted collectives", async () => {
  await withTempDir(async (dir) => {
    const { managed, local } = await writeAutoResolved(dir, [
      "@swamp/aws",
      "@acme/tool",
    ]);
    const exts = await listed(
      await createExtensionListDeps(dir, managed, local, {
        repoTrustedCollectives: ["swamp"],
      }),
    );
    assertEquals(exts.map((e) => [e.name, e.trust]), [
      ["@acme/tool", "login"],
      ["@swamp/aws", "repo"],
    ]);
  });
});

Deno.test("createExtensionListDeps reports no trust when the caller passes none", async () => {
  await withTempDir(async (dir) => {
    const { managed, local } = await writeAutoResolved(dir, ["@swamp/aws"]);
    const exts = await listed(
      await createExtensionListDeps(dir, managed, local),
    );
    assertEquals("trust" in exts[0], false);
    assertEquals("localEdits" in exts[0], false);
  });
});

Deno.test("createExtensionListDeps flags an auto-resolved row whose files differ from what was recorded", async () => {
  await withTempDir(async (dir) => {
    const root = join(resolvePulledExtensionsRoot(dir), "@swamp/aws");
    await Deno.mkdir(root, { recursive: true });
    await Deno.writeTextFile(join(root, "m.ts"), "original");
    const checksum = await readInstalledExtensionDigest(root) ?? "";
    const { managed, local } = await writeAutoResolved(dir, ["@swamp/aws"], {
      "@swamp/aws": checksum,
    });
    const deps = () =>
      createExtensionListDeps(dir, managed, local, {
        repoTrustedCollectives: ["swamp"],
      });

    assertEquals("localEdits" in (await listed(await deps()))[0], false);
    await Deno.writeTextFile(join(root, "m.ts"), "edited");
    assertEquals((await listed(await deps()))[0].localEdits, true);
  });
});

Deno.test("createExtensionListDeps: onDiskVersion names the same entries the startup stale-version check reports", async () => {
  await withTempDir(async (dir) => {
    const lockfile = join(dir, "upstream_extensions.json");
    const root = resolvePulledExtensionsRoot(dir);
    const manifests: Record<string, string> = {
      "@ns/older": "2026.05.26.1",
      "@ns/matching": "2026.10.23.1",
      "@ns/newer": "2026.12.01.1",
      "@ns/ranged": "2026.05.26.1",
    };
    for (const [name, version] of Object.entries(manifests)) {
      await Deno.mkdir(join(root, name), { recursive: true });
      await Deno.writeTextFile(
        join(root, name, "manifest.yaml"),
        `name: '${name}'\nversion: ${version}\n`,
      );
    }
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@ns/older": { version: "2026.10.23.1", pulledAt: "x" },
        "@ns/matching": { version: "2026.10.23.1", pulledAt: "x" },
        "@ns/newer": { version: "2026.10.23.1", pulledAt: "x" },
        "@ns/ranged": { version: "^2026.10.23.1", pulledAt: "x" },
        "@ns/no-manifest": { version: "2026.10.23.1", pulledAt: "x" },
      }),
    );

    const exts = await listed(await createExtensionListDeps(dir, lockfile));
    const fromList = exts
      .filter((e) => e.onDiskVersion !== undefined)
      .map((e) => [e.name, e.onDiskVersion])
      .sort();
    const fromStartup = findStalePulledExtensions(
      dir,
      await readInstalledEntries(lockfile),
    ).map((s) => [s.name, s.onDiskVersion]).sort();

    assertEquals(fromList, [
      ["@ns/newer", "2026.12.01.1"],
      ["@ns/older", "2026.05.26.1"],
    ]);
    assertEquals(fromStartup, fromList);
  });
});

Deno.test("extensionList adds each extension's packages and the repository's own when asked", async () => {
  const inventory = {
    packages: [],
    otherCode: [],
    apps: [],
    completeness: "complete" as const,
    unrecognised: 0,
    unversioned: [],
  };
  const asked: string[] = [];
  const deps: ExtensionListDeps = {
    ...makeDeps(),
    readPackages: (name) => {
      asked.push(name);
      return Promise.resolve(name === "@ns/beta" ? null : inventory);
    },
    readLocalPackages: () => Promise.resolve(inventory),
  };
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    ExtensionListEvent,
    { kind: "completed" }
  >;
  assertEquals(asked.sort(), ["@ns/alpha", "@ns/beta"]);
  assertEquals(completed.data.extensions[0].packages, inventory);
  assertEquals(completed.data.extensions[1].packages, null);
  assertEquals(completed.data.local, inventory);
});

Deno.test("extensionList leaves packages out unless asked", async () => {
  const events = await collect<ExtensionListEvent>(
    extensionList(createLibSwampContext(), makeDeps()),
  );
  const completed = events[1] as Extract<
    ExtensionListEvent,
    { kind: "completed" }
  >;
  assertEquals("packages" in completed.data.extensions[0], false);
  assertEquals("local" in completed.data, false);
});
