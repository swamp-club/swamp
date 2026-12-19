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
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  swampPath,
  swampSourcesPath,
} from "../../infrastructure/persistence/paths.ts";
import {
  acceptedShareCaps,
  installedShareDeclarations,
  readShareDeclarations,
} from "./declared_shares.ts";

async function readInstalledShareDeclarations(
  repoDir: string,
  lockfilePath: string,
) {
  return (await readShareDeclarations({ repoDir, lockfilePath, localDirs: [] }))
    .declared;
}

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
        localDirs: [],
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

async function removeDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

async function writeManifest(
  dir: string,
  name: string,
  shares: unknown[],
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  const path = join(dir, "manifest.yaml");
  await Deno.writeTextFile(
    path,
    stringifyYaml({
      manifestVersion: 1,
      name,
      version: "2026.12.18.1",
      models: ["m.ts"],
      shares,
    }),
  );
  return path;
}

function share(name: string, type: string, maxBytes?: number) {
  return {
    name,
    collect: { type, method: "collect", resource: name },
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };
}

const LOCAL_TYPE = "@acme/thing";

Deno.test("readShareDeclarations: the repo's own extensions declare shares from the loader's dirs", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const modelsDir = join(repoDir, "extensions", "models");
    await writeManifest(join(modelsDir, "thing"), "@acme/thing", [
      share("report", LOCAL_TYPE, 2048),
    ]);
    const unlisted = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals(unlisted.declared.size, 0);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [modelsDir, join(repoDir, "extensions", "vaults")],
    });
    assertEquals([...read.declared.keys()], ["@acme/thing/report"]);
    assertEquals(read.declared.get("@acme/thing/report")!.maxBytes, 2048);
    assertEquals(read.warnings, []);
  });
});

Deno.test("readShareDeclarations: a repo's extension whose share is refused declares nothing, warned, and the others still declare", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const modelsDir = join(repoDir, "extensions", "models");
    const refused: Array<[string, string]> = [
      ["tokens", "swamp/server-token"],
      ["borrowed", "@swamp/instance-sbom"],
      ["builtin", "command/shell"],
    ];
    for (const [name, type] of refused) {
      await writeManifest(join(modelsDir, name), "@acme/thing", [
        share(name, type),
      ]);
    }
    await writeManifest(join(modelsDir, "fine"), "@acme/thing", [
      share("fine", LOCAL_TYPE),
    ]);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [modelsDir],
    });
    assertEquals([...read.declared.keys()], ["@acme/thing/fine"]);
    assertEquals(read.warnings.length, refused.length);
  });
});

Deno.test("readShareDeclarations: a mounted source declares shares in either layout, unless its only: leaves out models", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const root = await Deno.makeTempDir({ prefix: "swamp-share-sources-" });
    try {
      const standard = join(root, "standard");
      await writeManifest(
        join(standard, "extensions", "models", "a"),
        "@acme/standard",
        [share("s", "@acme/standard")],
      );
      await Deno.writeTextFile(
        join(standard, "extensions", "models", "a", "m.ts"),
        "export const model = {};\n",
      );
      const flat = join(root, "flat");
      await writeManifest(flat, "@acme/flat", [share("f", "@acme/flat")]);
      const vaultsOnly = join(root, "vaults-only");
      await writeManifest(vaultsOnly, "@acme/vaulted", [
        share("v", "@acme/vaulted"),
      ]);
      const modelsOnly = join(root, "models-only");
      await writeManifest(modelsOnly, "@acme/modelled", [
        share("m", "@acme/modelled"),
      ]);
      await Deno.writeTextFile(
        swampSourcesPath(repoDir),
        stringifyYaml({
          sources: [
            { path: standard },
            { path: flat },
            { path: vaultsOnly, only: ["vaults"] },
            { path: modelsOnly, only: ["models"] },
          ],
        }),
      );
      const read = await readShareDeclarations({
        repoDir,
        lockfilePath,
        localDirs: [],
      });
      assertEquals([...read.declared.keys()].sort(), [
        "@acme/flat/f",
        "@acme/modelled/m",
        "@acme/standard/s",
      ]);
      assertEquals(read.warnings, []);
    } finally {
      await removeDir(root);
    }
  });
});

Deno.test("readShareDeclarations: the repo's own extension wins over a source, a source over a pulled one, and the first source over a later one, each warned naming both", async () => {
  await withInstalled({
    "@swamp/instance-sbom": SBOM,
  }, async (repoDir, lockfilePath) => {
    const root = await Deno.makeTempDir({ prefix: "swamp-share-sources-" });
    try {
      const modelsDir = join(repoDir, "extensions", "models");
      const localPath = await writeManifest(
        join(modelsDir, "sbom"),
        "@swamp/instance-sbom",
        [share("sbom", "@swamp/instance-sbom", 100)],
      );
      const first = join(root, "first");
      const firstPath = await writeManifest(first, "@swamp/instance-sbom", [
        share("lite", "@swamp/instance-sbom", 200),
      ]);
      const second = join(root, "second");
      const secondPath = await writeManifest(second, "@swamp/instance-sbom", [
        share("lite", "@swamp/instance-sbom", 300),
      ]);
      await Deno.writeTextFile(
        swampSourcesPath(repoDir),
        stringifyYaml({ sources: [{ path: first }, { path: second }] }),
      );
      const read = await readShareDeclarations({
        repoDir,
        lockfilePath,
        localDirs: [modelsDir],
      });
      assertEquals(
        read.declared.get("@swamp/instance-sbom/sbom")!.maxBytes,
        100,
      );
      assertEquals(
        read.declared.get("@swamp/instance-sbom/lite")!.maxBytes,
        200,
      );
      const shadows = read.warnings.map((w) => w.properties);
      assertEquals(shadows, [
        {
          share: "@swamp/instance-sbom/lite",
          kept: `the mounted source extension at ${firstPath}`,
          shadowed: `the mounted source extension at ${secondPath}`,
        },
        {
          share: "@swamp/instance-sbom/sbom",
          kept: `the repo's extension at ${localPath}`,
          shadowed: "pulled extension @swamp/instance-sbom",
        },
        {
          share: "@swamp/instance-sbom/lite",
          kept: `the mounted source extension at ${firstPath}`,
          shadowed: "pulled extension @swamp/instance-sbom",
        },
      ]);
    } finally {
      await removeDir(root);
    }
  });
});

Deno.test("readShareDeclarations: a broken sources file or manifest is warned and leaves pulled declarations intact", async () => {
  await withInstalled({
    "@swamp/instance-sbom": SBOM,
  }, async (repoDir, lockfilePath) => {
    const modelsDir = join(repoDir, "extensions", "models");
    await Deno.mkdir(join(modelsDir, "broken"), { recursive: true });
    await Deno.writeTextFile(
      join(modelsDir, "broken", "manifest.yaml"),
      "manifestVersion: [",
    );
    await Deno.writeTextFile(swampSourcesPath(repoDir), "sources: 7\n");
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [modelsDir],
    });
    assertEquals([...read.declared.keys()].sort(), [
      "@swamp/instance-sbom/lite",
      "@swamp/instance-sbom/sbom",
    ]);
    assertEquals(read.warnings.length, 2);
  });
});

Deno.test("installedShareDeclarations: a warning is logged once across refreshes, and again once the warnings change", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const modelsDir = join(repoDir, "extensions", "models");
    await writeManifest(join(modelsDir, "thing"), "@acme/thing", [
      share("borrowed", "@swamp/instance-sbom"),
    ]);
    const records: LogRecord[] = [];
    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["serve", "federation"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    try {
      const clock = { now: 0 };
      const declared = installedShareDeclarations({
        repoDir,
        lockfilePath,
        localDirs: [modelsDir],
        ttlMs: 10,
        now: () => clock.now,
      });
      for (let i = 0; i < 3; i++) {
        clock.now += 10;
        await declared();
      }
      assertEquals(records.length, 1);
      await writeManifest(join(modelsDir, "other"), "@acme/other", [
        share("tokens", "swamp/server-token"),
      ]);
      clock.now += 10;
      await declared();
      clock.now += 10;
      await declared();
      assertEquals(records.length, 3);
    } finally {
      await reset();
      await initializeLogging({});
    }
    assert(records.every((r) => r.level === "warning"));
  });
});

async function standardSource(dir: string): Promise<void> {
  await Deno.mkdir(join(dir, "extensions", "models", "a"), { recursive: true });
  await Deno.writeTextFile(
    join(dir, "extensions", "models", "a", "m.ts"),
    "export const model = {};\n",
  );
}

async function withSources(
  fn: (
    repoDir: string,
    lockfilePath: string,
    root: string,
    mount: (sources: unknown[]) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const root = await Deno.makeTempDir({ prefix: "swamp-share-sources-" });
    try {
      await fn(repoDir, lockfilePath, root, async (sources) => {
        await Deno.writeTextFile(
          swampSourcesPath(repoDir),
          stringifyYaml({ sources }),
        );
      });
    } finally {
      await removeDir(root);
    }
  });
}

Deno.test("readShareDeclarations: a standard-layout source declares from its root manifest", async () => {
  await withSources(async (repoDir, lockfilePath, root, mount) => {
    const source = join(root, "standard");
    await standardSource(source);
    await writeManifest(source, "@acme/rooted", [share("r", "@acme/rooted")]);
    await mount([{ path: source }]);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals([...read.declared.keys()], ["@acme/rooted/r"]);
    assertEquals(read.warnings, []);
  });
});

Deno.test("readShareDeclarations: the repo's own root manifest declares, as in an extension checkout", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    await writeManifest(repoDir, "@acme/checkout", [
      share("c", "@acme/checkout"),
    ]);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [join(repoDir, "extensions", "models")],
    });
    assertEquals([...read.declared.keys()], ["@acme/checkout/c"]);
  });
});

Deno.test("readShareDeclarations: a root manifest.yml declares, and manifest.yaml wins when both exist", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    await Deno.writeTextFile(
      join(repoDir, "manifest.yml"),
      stringifyYaml({
        manifestVersion: 1,
        name: "@acme/yml",
        version: "2026.12.18.1",
        models: ["m.ts"],
        shares: [share("s", "@acme/yml")],
      }),
    );
    const yml = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals([...yml.declared.keys()], ["@acme/yml/s"]);
    await writeManifest(repoDir, "@acme/yaml", [share("s", "@acme/yaml")]);
    const both = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals([...both.declared.keys()], ["@acme/yaml/s"]);
  });
});

Deno.test("readShareDeclarations: a manifest beside a kind the source is not mounted for is not read", async () => {
  await withSources(async (repoDir, lockfilePath, root, mount) => {
    const source = join(root, "standard");
    await standardSource(source);
    await writeManifest(
      join(source, "extensions", "vaults"),
      "@acme/vaulted",
      [share("v", "@acme/vaulted")],
    );
    await mount([{ path: source, only: ["models"] }]);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals(read.declared.size, 0);
  });
});

Deno.test("readShareDeclarations: the source listed first wins even when its path sorts after the other's", async () => {
  await withSources(async (repoDir, lockfilePath, root, mount) => {
    const later = join(root, "zz-first");
    const earlier = join(root, "aa-second");
    await writeManifest(later, "@swamp/instance-sbom", [
      share("lite", "@swamp/instance-sbom", 111),
    ]);
    await writeManifest(earlier, "@swamp/instance-sbom", [
      share("lite", "@swamp/instance-sbom", 222),
    ]);
    await mount([{ path: later }, { path: earlier }]);
    const read = await readShareDeclarations({
      repoDir,
      lockfilePath,
      localDirs: [],
    });
    assertEquals(
      read.declared.get("@swamp/instance-sbom/lite")!.maxBytes,
      111,
    );
  });
});

Deno.test("readShareDeclarations: within one dir the first path in sorted order wins, whatever order the filesystem lists", async () => {
  await withInstalled({}, async (repoDir, lockfilePath) => {
    const modelsDir = join(repoDir, "extensions", "models");
    const names = ["zeta", "beta", "yak", "mid", "omega", "c", "b", "alpha"];
    for (const [i, name] of names.entries()) {
      await writeManifest(join(modelsDir, name), "@acme/thing", [
        share("dup", LOCAL_TYPE, 1000 + i),
      ]);
    }
    for (let i = 0; i < 3; i++) {
      const read = await readShareDeclarations({
        repoDir,
        lockfilePath,
        localDirs: [modelsDir],
      });
      assertEquals(
        read.declared.get("@acme/thing/dup")!.maxBytes,
        1000 + names.indexOf("alpha"),
      );
      assertEquals(
        read.warnings.map((w) => w.properties.shadowed),
        [...names].sort().slice(1).map((name) =>
          `the repo's extension at ${join(modelsDir, name, "manifest.yaml")}`
        ),
      );
    }
  });
});

Deno.test("installedShareDeclarations: the same warnings in another order are not logged again", async () => {
  const first = { message: "first {n}", properties: { n: "1" } };
  const second = { message: "second {n}", properties: { n: "2" } };
  const orders = [[first, second], [second, first], [first, second]];
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "federation"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const clock = { now: 0 };
    const declared = installedShareDeclarations({
      repoDir: "unused",
      lockfilePath: "unused",
      localDirs: [],
      ttlMs: 10,
      now: () => clock.now,
      read: () =>
        Promise.resolve({ declared: new Map(), warnings: orders.shift()! }),
    });
    for (let i = 0; i < 3; i++) {
      clock.now += 10;
      await declared();
    }
  } finally {
    await reset();
    await initializeLogging({});
  }
  assertEquals(records.length, 2);
});
