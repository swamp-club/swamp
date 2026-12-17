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
import { dirname, join, relative } from "@std/path";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createExtensionListDeps,
  extensionList,
  type ExtensionListEvent,
} from "../src/libswamp/extensions/list.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  bundleNamespace,
  extensionInstallRoots,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import { canonicalLockfilePath } from "../src/infrastructure/persistence/upstream_extensions.ts";

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

const NPM_CACHE = "../../.swamp/deno-cache/npm/registry.npmjs.org";
const SOURCE = `import { join } from "jsr:@std/path@1.1.4";
import lodash from "npm:lodash@4.17.21";
export const model = { join, lodash };
`;
function bundleText(...paths: string[]): string {
  return paths.map((p) => `// ${p}\nvar x;`).join("\n");
}
const GOOD_BUNDLE = bundleText(
  "deno:https://jsr.io/@std/path/1.1.4/join.ts",
  "deno:https://jsr.io/@std/internal/1.0.14/os.ts",
  `${NPM_CACHE}/lodash/4.17.21/lodash.js`,
  `${NPM_CACHE}/Bad\u001b[31mName/1.0.0/x.js`,
  "extensions/models/thing.ts",
);

async function installed(
  repoDir: string,
  name: string,
  opts: { bundle?: string; record?: object; app?: boolean } = {},
): Promise<string[]> {
  const { extensionRoot, bundleRoots } = extensionInstallRoots(repoDir, name);
  const files = [
    join(extensionRoot, "manifest.yaml"),
    join(extensionRoot, "models", "thing.ts"),
  ];
  await write(files[0], `name: ${name}\n`);
  await write(files[1], SOURCE);
  if (opts.bundle !== undefined) {
    const live = bundleRoots.find((r) => r.sourceKind === "models")!.live;
    await write(join(live, "thing.js"), opts.bundle);
  }
  if (opts.record) {
    const path = join(extensionRoot, "dependency-audit.json");
    await write(path, JSON.stringify(opts.record));
    files.push(path);
  }
  if (opts.app) {
    const appDir = join(extensionRoot, "apps", "board");
    await write(
      join(appDir, "package.json"),
      JSON.stringify({ name: "board", dependencies: { "left-pad": "1.3.0" } }),
    );
    await write(
      join(appDir, "bun.lock"),
      JSON.stringify({
        lockfileVersion: 1,
        workspaces: {
          "": { name: "board", dependencies: { "left-pad": "1.3.0" } },
        },
        packages: {
          "left-pad": ["left-pad@1.3.0", "", {}, "sha512-abc"],
        },
      }),
    );
  }
  return files.map((f) => canonicalLockfilePath(relative(repoDir, f)));
}

Deno.test("extension list --packages: inventories pulled, auto-resolved and local extension code from disk", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-ext-inventory-" }),
  );
  try {
    const lockfile = join(repoDir, "upstream_extensions.json");
    const localLockfile = join(repoDir, ".swamp", "local_extensions.json");
    const entry = (files: string[]) => ({
      version: "1.0.0",
      pulledAt: "2026-12-01",
      files,
    });
    await Deno.writeTextFile(
      lockfile,
      JSON.stringify({
        "@acme/plain": entry(
          await installed(repoDir, "@acme/plain", {
            bundle: GOOD_BUNDLE,
            app: true,
          }),
        ),
        "@acme/recorded": entry(
          await installed(repoDir, "@acme/recorded", {
            bundle: GOOD_BUNDLE,
            record: {
              recordVersion: 2,
              bundleFormat: 1,
              bundles: {},
              dependencies: [{
                registry: "npm",
                name: "lodash",
                spec: "4.17.21",
                version: "4.17.21",
                from: "exact",
                locked: true,
                writtenAs: ["npm:lodash@4.17.21"],
              }],
              unaudited: [{
                kind: "url",
                origin: "https://example.com/mod.ts",
                modules: {},
              }],
            },
          }),
        ),
        "@acme/unbuilt": entry(await installed(repoDir, "@acme/unbuilt")),
      }),
    );
    await write(
      localLockfile,
      JSON.stringify({
        "@acme/auto": entry(
          await installed(repoDir, "@acme/auto", { bundle: GOOD_BUNDLE }),
        ),
      }),
    );
    const modelsDir = join(repoDir, "extensions", "models");
    await write(
      join(modelsDir, "own.ts"),
      `import "npm:zod@4.6.7";\nimport "jsr:@std/yaml@1.0.5";\n`,
    );
    await write(
      join(
        swampPath(repoDir, "bundles", bundleNamespace(modelsDir, repoDir)),
        "own.js",
      ),
      bundleText("deno:https://jsr.io/@std/yaml/1.0.5/parse.ts"),
    );

    const deps = await createExtensionListDeps(
      repoDir,
      lockfile,
      localLockfile,
      {
        packages: { ownDirs: new Map([["models", [modelsDir]]]) },
      },
    );
    const events = await collect<ExtensionListEvent>(
      extensionList(createLibSwampContext(), deps),
    );
    const done = events.find((e) => e.kind === "completed") as Extract<
      ExtensionListEvent,
      { kind: "completed" }
    >;
    const byName = new Map(
      done.data.extensions.map((e) => [e.name, e.packages]),
    );

    const plain = byName.get("@acme/plain")!;
    // the bundle carries one module comment with an invalid package name
    assertEquals(plain.completeness, "modules-unrecognised");
    assertEquals(plain.unrecognised, 1);
    assertEquals(
      plain.packages.map((p) => `${p.name}@${p.version}:${p.direct}`),
      [
        "@std/internal@1.0.14:false",
        "@std/path@1.1.4:true",
        "lodash@4.17.21:true",
      ],
    );
    assertEquals(plain.packages.some((p) => "locked" in p), false);
    assertEquals(plain.apps.map((a) => a.name), ["board"]);

    const recorded = byName.get("@acme/recorded")!;
    assertEquals(
      recorded.packages.find((p) => p.name === "lodash")?.locked,
      true,
    );
    assertEquals(recorded.otherCode, ["https://example.com/mod.ts"]);

    assertEquals(byName.get("@acme/unbuilt")!.completeness, "bundle-missing");
    assertEquals(byName.get("@acme/auto")!.packages.length, 3);

    // zod is swamp's own and never the extension's
    assertEquals(done.data.local?.packages.map((p) => p.name), ["@std/yaml"]);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
});
