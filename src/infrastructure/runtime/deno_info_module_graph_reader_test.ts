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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join, relative, toFileUrl } from "@std/path";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import {
  createDenoInfoModuleGraphReader,
  DenoInfoModuleGraphReader,
  parseDenoInfoGraph,
} from "./deno_info_module_graph_reader.ts";

const ROOT = Deno.build.os === "windows" ? "C:\\ext" : "/ext";
const url = (...parts: string[]) => toFileUrl(join(ROOT, ...parts)).href;
const path = (...parts: string[]) => join(ROOT, ...parts);
const allFiles = {
  exists: () => Promise.resolve(true),
  readText: () => Promise.resolve(undefined),
};
const span = (line: number, start: number, end: number) => ({
  start: { line, character: start },
  end: { line, character: end },
});

Deno.test("parseDenoInfoGraph: keeps local code and data modules and their edges, drops remote ones", async () => {
  const graph = await parseDenoInfoGraph(
    {
      modules: [
        {
          kind: "esm",
          mediaType: "TypeScript",
          specifier: url("models", "m.ts"),
          dependencies: [
            {
              specifier: "../lib/x.ts",
              code: { specifier: url("lib", "x.ts"), span: span(0, 18, 31) },
            },
            {
              specifier: "./d.json",
              code: {
                specifier: url("models", "d.json"),
                span: span(1, 14, 24),
              },
            },
            {
              specifier: "npm:zod@4",
              code: { specifier: "npm:/zod@4", span: span(2, 18, 29) },
            },
          ],
        },
        { kind: "esm", mediaType: "TypeScript", specifier: url("lib", "x.ts") },
        {
          kind: "asserted",
          mediaType: "Json",
          specifier: url("models", "d.json"),
        },
        { kind: "npm", specifier: "npm:/zod@4" },
      ],
    },
    allFiles,
  );
  assertEquals(graph.modules, [
    { path: path("models", "m.ts"), kind: "code" },
    { path: path("lib", "x.ts"), kind: "code" },
    { path: path("models", "d.json"), kind: "data" },
  ]);
  assertEquals(graph.edges.map((e) => [e.target, e.specifier]), [
    [path("lib", "x.ts"), "../lib/x.ts"],
    [path("models", "d.json"), "./d.json"],
  ]);
  assertEquals(graph.missing, []);
});

Deno.test("parseDenoInfoGraph: a module deno cannot load is missing, naming its importer", async () => {
  const graph = await parseDenoInfoGraph(
    {
      modules: [
        {
          kind: "esm",
          mediaType: "TypeScript",
          specifier: url("models", "m.ts"),
          dependencies: [{
            specifier: "./gone.ts",
            code: { specifier: url("models", "gone.ts"), span: span(0, 7, 18) },
          }],
        },
        { specifier: url("models", "gone.ts"), error: "Module not found" },
      ],
    },
    allFiles,
  );
  assertEquals(graph.missing, [{
    path: path("models", "gone.ts"),
    importer: path("models", "m.ts"),
    reason: "Module not found",
  }]);
});

Deno.test("parseDenoInfoGraph: a text import deno reports as external is data when it exists and missing when not", async () => {
  const graph = await parseDenoInfoGraph(
    {
      modules: [
        { kind: "external", mediaType: null, specifier: url("t.txt") },
        { kind: "external", mediaType: null, specifier: url("gone.txt") },
      ],
    },
    {
      exists: (p) => Promise.resolve(p === path("t.txt")),
      readText: () => Promise.resolve(undefined),
    },
  );
  assertEquals(graph.modules, [{ path: path("t.txt"), kind: "data" }]);
  assertEquals(graph.missing.map((m) => m.path), [path("gone.txt")]);
});

Deno.test("parseDenoInfoGraph: a type import is an edge like a code import", async () => {
  const graph = await parseDenoInfoGraph(
    {
      modules: [
        {
          kind: "esm",
          mediaType: "TypeScript",
          specifier: url("m.ts"),
          dependencies: [{
            specifier: "./types.ts",
            type: { specifier: url("types.ts"), span: span(0, 22, 34) },
          }],
        },
        { kind: "esm", mediaType: "TypeScript", specifier: url("types.ts") },
      ],
    },
    allFiles,
  );
  assertEquals(graph.edges.map((e) => e.target), [path("types.ts")]);
});

Deno.test("DenoInfoModuleGraphReader: reads side-effect, JSON and dynamic imports from a real graph", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-" });
  try {
    await Deno.mkdir(join(dir, "models"));
    await Deno.mkdir(join(dir, "lib"));
    await Deno.writeTextFile(join(dir, "lib", "side.ts"), "export {};\n");
    await Deno.writeTextFile(join(dir, "models", "d.json"), "{}\n");
    await Deno.writeTextFile(join(dir, "models", "lazy.ts"), "export {};\n");
    await Deno.writeTextFile(
      join(dir, "models", "m.ts"),
      'import "../lib/side.ts";\n' +
        'import d from "./d.json" with { type: "json" };\n' +
        'export const m = { d, l: () => import("./lazy.ts") };\n',
    );
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "models", "m.ts"),
      {},
    );
    assertEquals(
      graph.modules.map((m) => [relative(dir, m.path), m.kind]).sort(),
      [
        [join("lib", "side.ts"), "code"],
        [join("models", "d.json"), "data"],
        [join("models", "lazy.ts"), "code"],
        [join("models", "m.ts"), "code"],
      ],
    );
    assertEquals(graph.missing, []);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("DenoInfoModuleGraphReader: a failing deno info is a UserError naming the entry point", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-" });
  try {
    const entry = join(dir, "m.ts");
    await Deno.writeTextFile(entry, "export {};\n");
    await assertRejects(
      () =>
        new DenoInfoModuleGraphReader(Deno.execPath()).read(entry, {
          denoConfigPath: join(dir, "missing-deno.json"),
        }),
      UserError,
      `Could not read the module graph of ${entry}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("DenoInfoModuleGraphReader: passes the entry point to deno info as a file URL", async () => {
  const entry = path("models", "m.ts");
  const { result: graph, calls } = await withMockedCommand(
    () => ({
      stdout: JSON.stringify({
        modules: [{
          kind: "esm",
          mediaType: "TypeScript",
          specifier: url("models", "m.ts"),
        }],
      }),
      code: 0,
    }),
    () => new DenoInfoModuleGraphReader("deno").read(entry, {}),
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].args.at(-1), toFileUrl(entry).href);
  assertEquals(graph.modules, [{ path: entry, kind: "code" }]);
});

Deno.test("DenoInfoModuleGraphReader: a graph with no local module is a UserError naming the entry point", async () => {
  const entry = path("models", "m.ts");
  // What deno info printed on Windows for a C:\ path it read as a URL with
  // the scheme c: — one external, non-file root and exit 0.
  await withMockedCommand(
    () => ({
      stdout: JSON.stringify({
        roots: ["c:\\ext\\models\\m.ts"],
        modules: [{ kind: "external", specifier: "c:\\ext\\models\\m.ts" }],
      }),
      code: 0,
    }),
    () =>
      assertRejects(
        () => new DenoInfoModuleGraphReader("deno").read(entry, {}),
        UserError,
        `deno info listed no local module for ${entry}`,
      ),
  );
});

Deno.test("DenoInfoModuleGraphReader: a @ts-types edge carries the pragma's specifier, not the import's", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-" });
  try {
    await Deno.writeTextFile(join(dir, "foo.js"), "export const f = 1;\n");
    await Deno.writeTextFile(
      join(dir, "foo.d.ts"),
      "export declare const f: number;\n",
    );
    await Deno.writeTextFile(
      join(dir, "m.ts"),
      '// @ts-types="./foo.d.ts"\nimport { f } from "./foo.js";\nexport { f };\n',
    );
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "m.ts"),
      {},
    );
    assertEquals(
      graph.edges.map((e) => [relative(dir, e.target), e.specifier]).sort(),
      [["foo.d.ts", "./foo.d.ts"], ["foo.js", "./foo.js"]],
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("DenoInfoModuleGraphReader: an npm package in a manual node_modules directory is not a local module", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-" });
  try {
    const pkg = join(dir, "node_modules", "foo");
    await Deno.mkdir(pkg, { recursive: true });
    await Deno.writeTextFile(
      join(pkg, "package.json"),
      '{"name":"foo","version":"1.0.0","main":"index.js","type":"module"}\n',
    );
    await Deno.writeTextFile(join(pkg, "index.js"), "export const g = 2;\n");
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      '{"nodeModulesDir":"manual"}\n',
    );
    await Deno.writeTextFile(
      join(dir, "package.json"),
      '{"dependencies":{"foo":"1.0.0"}}\n',
    );
    await Deno.writeTextFile(
      join(dir, "m.ts"),
      'import { g } from "foo";\nexport { g };\n',
    );
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "m.ts"),
      { denoConfigPath: join(dir, "deno.json") },
    );
    assertEquals(graph.modules.map((m) => relative(dir, m.path)), ["m.ts"]);
    assertEquals(graph.edges, []);
    assertEquals(graph.missing, []);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

async function treeSnapshot(dir: string): Promise<string[]> {
  const entries: string[] = [];
  const visit = async (path: string) => {
    for await (const entry of Deno.readDir(path)) {
      const child = join(path, entry.name);
      const stat = await Deno.lstat(child);
      entries.push(
        `${relative(dir, child)} ${stat.mtime?.getTime()} ${
          entry.isFile ? await Deno.readTextFile(child) : ""
        }`,
      );
      if (entry.isDirectory) await visit(child);
    }
  };
  await visit(dir);
  return entries.sort();
}

Deno.test("DenoInfoModuleGraphReader: a package.json project resolves bare imports to the installed packages and leaves node_modules unchanged (swamp-club#3630)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-pkg-" });
  try {
    const pkg = join(dir, "node_modules", "foo");
    await Deno.mkdir(pkg, { recursive: true });
    await Deno.writeTextFile(
      join(pkg, "package.json"),
      '{"name":"foo","version":"1.2.0","main":"index.js","type":"module"}\n',
    );
    await Deno.writeTextFile(join(pkg, "index.js"), "export const g = 2;\n");
    await Deno.writeTextFile(
      join(dir, "package.json"),
      '{"dependencies":{"foo":"^1.0.0","bar":"^2.0.0"}}\n',
    );
    await Deno.writeTextFile(
      join(dir, "m.ts"),
      'import { g } from "foo";\nimport b from "bar";\nexport { b, g };\n',
    );
    const before = await treeSnapshot(join(dir, "node_modules"));
    const graph = await new DenoInfoModuleGraphReader(
      Deno.execPath(),
      undefined,
      { readOnlyLock: true },
    ).read(join(dir, "m.ts"), { packageJsonDir: dir });
    assertEquals(await treeSnapshot(join(dir, "node_modules")), before);
    assertEquals(
      graph.bareImports?.map((b) => [b.specifier, b.target, b.declared]),
      [["foo", "npm:foo@1.2.0", "npm:foo@^1.0.0"], [
        "bar",
        undefined,
        undefined,
      ]],
    );
    assertEquals(graph.staleInstalls, [{
      importer: join(dir, "m.ts"),
      specifier: "bar",
      packageName: "bar",
      declaredRange: "^2.0.0",
    }]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

/**
 * a package.json project in a real directory, read through a symlink to it;
 * fn gets the symlinked project dir, or the test ends early where the platform
 * refuses the symlink
 */
async function withSymlinkedPackageProject(
  write: (realDir: string) => Promise<void>,
  fn: (linkedDir: string) => Promise<void>,
): Promise<void> {
  const outer = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "graph-reader-symlink-" }),
  );
  try {
    const realDir = join(outer, "real");
    await Deno.mkdir(realDir);
    await write(realDir);
    const linkedDir = join(outer, "link");
    try {
      await Deno.symlink(realDir, linkedDir, { type: "dir" });
    } catch (error) {
      if (Deno.build.os === "windows") return;
      throw error;
    }
    await fn(linkedDir);
  } finally {
    await Deno.remove(outer, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function writeInstalled(
  dir: string,
  name: string,
  version: string,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    join(dir, "package.json"),
    JSON.stringify({ name, version, main: "index.js", type: "module" }),
  );
  const source = "export const g = 2;\n";
  await Deno.writeTextFile(join(dir, "index.js"), source);
  return source;
}

Deno.test("DenoInfoModuleGraphReader: a package.json project read through a symlink lists its installed packages, so package-lock.json is checked against them", async () => {
  await withSymlinkedPackageProject(
    async (dir) => {
      await writeInstalled(join(dir, "node_modules", "foo"), "foo", "1.2.0");
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"foo":"^1.0.0"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "foo";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await new DenoInfoModuleGraphReader(
        Deno.execPath(),
        undefined,
        { readOnlyLock: true },
      ).read(join(dir, "m.ts"), { packageJsonDir: dir });
      assertEquals(graph.installedPackages, [{
        path: "node_modules/foo",
        version: "1.2.0",
      }]);
    },
  );
});

Deno.test("DenoInfoModuleGraphReader: a package.json project read through a symlink lists a file: dependency as unaudited", async () => {
  let source = "";
  await withSymlinkedPackageProject(
    async (dir) => {
      await writeInstalled(
        join(dir, "vendor", "local-dep"),
        "local-dep",
        "1.0.0",
      );
      source = await writeInstalled(
        join(dir, "node_modules", "local-dep"),
        "local-dep",
        "1.0.0",
      );
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"local-dep":"file:./vendor/local-dep"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "local-dep";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await new DenoInfoModuleGraphReader(
        Deno.execPath(),
        undefined,
        { readOnlyLock: true },
      ).read(join(dir, "m.ts"), { packageJsonDir: dir });
      const digest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(source),
        ),
      );
      const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
        .join("");
      assertEquals(graph.unaudited, [{
        kind: "package-json",
        origin: "file:./vendor/local-dep",
        modules: { "node_modules/local-dep/index.js": `sha256:${hex}` },
      }]);
    },
  );
});

/**
 * a package.json project in a real directory whose node_modules links
 * elsewhere; fn gets the project dir, or the test ends early where the
 * platform refuses the symlink
 */
async function withLinkedNodeModules(
  write: (outer: string, dir: string) => Promise<void>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const outer = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "graph-reader-nm-link-" }),
  );
  try {
    const dir = join(outer, "project");
    await Deno.mkdir(dir);
    try {
      await write(outer, dir);
    } catch (error) {
      if (
        Deno.build.os === "windows" &&
        error instanceof Deno.errors.PermissionDenied
      ) {
        return;
      }
      throw error;
    }
    await fn(dir);
  } finally {
    await Deno.remove(outer, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function readPackageProject(dir: string) {
  return new DenoInfoModuleGraphReader(
    Deno.execPath(),
    undefined,
    { readOnlyLock: true },
  ).read(join(dir, "m.ts"), { packageJsonDir: dir });
}

async function sha256Tagged(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return `sha256:${
    Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")
  }`;
}

Deno.test("DenoInfoModuleGraphReader: a file: dependency npm installs as a node_modules symlink is listed as unaudited under its node_modules path", async () => {
  let source = "";
  await withLinkedNodeModules(
    async (_outer, dir) => {
      source = await writeInstalled(
        join(dir, "vendor", "local-dep"),
        "local-dep",
        "1.0.0",
      );
      await Deno.mkdir(join(dir, "node_modules"));
      await Deno.symlink(
        join("..", "vendor", "local-dep"),
        join(dir, "node_modules", "local-dep"),
        { type: "dir" },
      );
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"local-dep":"file:./vendor/local-dep"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "local-dep";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await readPackageProject(dir);
      assertEquals(graph.unaudited, [{
        kind: "package-json",
        origin: "file:./vendor/local-dep",
        modules: {
          "node_modules/local-dep/index.js": await sha256Tagged(source),
        },
      }]);
      assertEquals(graph.installedPackages, [{
        path: "node_modules/local-dep",
        version: "1.0.0",
      }]);
    },
  );
});

async function writeFileDependencyProject(dir: string): Promise<string> {
  await writeInstalled(join(dir, "vendor", "local-dep"), "local-dep", "1.0.0");
  const source = await writeInstalled(
    join(dir, "node_modules", "local-dep"),
    "local-dep",
    "1.0.0",
  );
  await Deno.writeTextFile(
    join(dir, "package.json"),
    '{"dependencies":{"local-dep":"file:./vendor/local-dep"}}\n',
  );
  await Deno.writeTextFile(
    join(dir, "m.ts"),
    'import { g } from "local-dep";\nexport { g };\n',
  );
  return source;
}

Deno.test("DenoInfoModuleGraphReader: a node_modules link to the project or above it cannot take a file: dependency out of the audit", async () => {
  let source = "";
  await withLinkedNodeModules(
    async (_outer, dir) => {
      source = await writeFileDependencyProject(dir);
      await Deno.symlink("..", join(dir, "node_modules", "x"), {
        type: "dir",
      });
      await Deno.symlink(join("..", ".."), join(dir, "node_modules", "y"), {
        type: "dir",
      });
    },
    async (dir) => {
      const graph = await readPackageProject(dir);
      assertEquals(graph.unaudited, [{
        kind: "package-json",
        origin: "file:./vendor/local-dep",
        modules: {
          "node_modules/local-dep/index.js": await sha256Tagged(source),
        },
      }]);
      assertEquals(graph.installedPackages, [{
        path: "node_modules/local-dep",
        version: "1.0.0",
      }]);
    },
  );
});

Deno.test("DenoInfoModuleGraphReader: a second node_modules link to a file: dependency's target cannot take it out of the audit", async () => {
  let source = "";
  await withLinkedNodeModules(
    async (_outer, dir) => {
      source = await writeInstalled(
        join(dir, "vendor", "local-dep"),
        "local-dep",
        "1.0.0",
      );
      await Deno.mkdir(join(dir, "node_modules"));
      for (const name of ["aaa", "local-dep", "zzz"]) {
        await Deno.symlink(
          join("..", "vendor", "local-dep"),
          join(dir, "node_modules", name),
          { type: "dir" },
        );
      }
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"local-dep":"file:./vendor/local-dep"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "local-dep";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await readPackageProject(dir);
      assertEquals(graph.unaudited, [{
        kind: "package-json",
        origin: "file:./vendor/local-dep",
        modules: {
          "node_modules/local-dep/index.js": await sha256Tagged(source),
        },
      }]);
    },
  );
});

Deno.test("DenoInfoModuleGraphReader: a node_modules that cannot be read as a directory refuses rather than audit less", async () => {
  await withLinkedNodeModules(
    async (_outer, dir) => {
      await Deno.writeTextFile(join(dir, "node_modules"), "not a directory\n");
      await Deno.writeTextFile(join(dir, "package.json"), "{}\n");
      await Deno.writeTextFile(join(dir, "m.ts"), "export const g = 2;\n");
    },
    async (dir) => {
      const error = await assertRejects(
        () => readPackageProject(dir),
        UserError,
      );
      assertStringIncludes(error.message, "dependency audit");
    },
  );
});

Deno.test("DenoInfoModuleGraphReader: a node_modules that is a symlink still lists its installed packages", async () => {
  await withLinkedNodeModules(
    async (outer, dir) => {
      await writeInstalled(
        join(outer, "shared-node-modules", "foo"),
        "foo",
        "1.2.0",
      );
      await Deno.symlink(
        join(outer, "shared-node-modules"),
        join(dir, "node_modules"),
        { type: "dir" },
      );
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"foo":"^1.0.0"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "foo";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await readPackageProject(dir);
      assertEquals(graph.installedPackages, [{
        path: "node_modules/foo",
        version: "1.2.0",
      }]);
    },
  );
});

Deno.test("DenoInfoModuleGraphReader: a package linked in from outside the project (npm link) is listed as installed", async () => {
  await withLinkedNodeModules(
    async (outer, dir) => {
      await writeInstalled(join(outer, "linked", "foo"), "foo", "1.2.0");
      await Deno.mkdir(join(dir, "node_modules", "@scope"), {
        recursive: true,
      });
      await Deno.symlink(
        join(outer, "linked", "foo"),
        join(dir, "node_modules", "@scope", "foo"),
        { type: "dir" },
      );
      await Deno.writeTextFile(
        join(dir, "package.json"),
        '{"dependencies":{"@scope/foo":"^1.0.0"}}\n',
      );
      await Deno.writeTextFile(
        join(dir, "m.ts"),
        'import { g } from "@scope/foo";\nexport { g };\n',
      );
    },
    async (dir) => {
      const graph = await readPackageProject(dir);
      assertEquals(graph.installedPackages, [{
        path: "node_modules/@scope/foo",
        version: "1.2.0",
      }]);
    },
  );
});

// Deno itself refuses TypeScript under node_modules once a project config
// or package.json is in play (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING),
// so the no-project case is the one swamp alone could break.
Deno.test("DenoInfoModuleGraphReader: a repository checked out under a directory named node_modules keeps its local modules", async () => {
  // resolved: below a node_modules, deno info reports imports by real path, so
  // an entry point read through a symlinked temp dir would be read in two
  // spellings
  const outer = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "graph-reader-ancestor-" }),
  );
  try {
    const dir = join(outer, "node_modules", "repo");
    await Deno.mkdir(join(dir, "lib"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "lib", "two.ts"),
      "export const t = 2;\n",
    );
    await Deno.writeTextFile(
      join(dir, "m.ts"),
      'import { t } from "./lib/two.ts";\nexport { t };\n',
    );
    const graph = await new DenoInfoModuleGraphReader(
      Deno.execPath(),
      undefined,
      { readOnlyLock: true },
    ).read(join(dir, "m.ts"), {});
    assertEquals(
      graph.modules.map((m) => relative(dir, m.path)).sort(),
      [join("lib", "two.ts"), "m.ts"],
    );
    assertEquals(graph.edges.map((e) => relative(dir, e.target)), [
      join("lib", "two.ts"),
    ]);
    assertEquals(graph.missing, []);
  } finally {
    await Deno.remove(outer, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("DenoInfoModuleGraphReader: a package.json project whose package.json does not parse fails the read, rather than checking nothing it declares (swamp-club#3630)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-pkg-bad-" });
  try {
    await Deno.mkdir(join(dir, "node_modules"));
    await Deno.writeTextFile(join(dir, "package.json"), "{ not json");
    await Deno.writeTextFile(join(dir, "m.ts"), "export const m = 1;\n");
    await withMockedCommand(
      () => ({
        stdout: JSON.stringify({
          modules: [{
            kind: "esm",
            mediaType: "TypeScript",
            specifier: toFileUrl(join(dir, "m.ts")).href,
          }],
        }),
        code: 0,
      }),
      async () => {
        const error = await assertRejects(
          () =>
            new DenoInfoModuleGraphReader("deno").read(join(dir, "m.ts"), {
              packageJsonDir: dir,
            }),
          UserError,
        );
        assertStringIncludes(
          error.message,
          `Could not read ${join(dir, "package.json")}`,
        );
      },
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

const STALE_LOCK_STDERR = "error: Prepare module load error\n\nCaused by:\n" +
  "    The lockfile is out of date. Run `deno install --frozen=false`, or " +
  "rerun with `--frozen=false` to update it.\n    changes:\n" +
  '     4 | -    "npm:ms@2": "2.1.3"\n';

async function withLockedProject(
  fn: (dir: string, entry: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-lock-" });
  try {
    const entry = join(dir, "m.ts");
    await Deno.writeTextFile(entry, "export {};\n");
    await Deno.writeTextFile(join(dir, "deno.json"), "{}");
    await Deno.writeTextFile(join(dir, "deno.lock"), '{"version":"5"}');
    await fn(dir, entry);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("DenoInfoModuleGraphReader: readOnlyLock reads with --frozen and reports a stale lock", async () => {
  await withLockedProject(async (dir, entry) => {
    const { calls } = await withMockedCommand(
      [{ stdout: "", stderr: STALE_LOCK_STDERR, code: 1 }],
      async () => {
        await assertRejects(
          () =>
            new DenoInfoModuleGraphReader("deno", undefined, {
              readOnlyLock: true,
            }).read(entry, { denoConfigPath: join(dir, "deno.json") }),
          UserError,
          `${join(dir, "deno.lock")} is out of date`,
        );
      },
    );
    assertEquals(calls[0].args.includes("--frozen"), true);
  });
});

Deno.test("DenoInfoModuleGraphReader: readOnlyLock reads a project without a lock with --no-lock", async () => {
  await withLockedProject(async (dir, entry) => {
    await Deno.remove(join(dir, "deno.lock"));
    const { calls } = await withMockedCommand(
      () => ({
        stdout: JSON.stringify({
          modules: [{
            kind: "esm",
            mediaType: "TypeScript",
            specifier: toFileUrl(entry).href,
          }],
        }),
        code: 0,
      }),
      () =>
        new DenoInfoModuleGraphReader("deno", undefined, {
          readOnlyLock: true,
        }).read(entry, { denoConfigPath: join(dir, "deno.json") }),
    );
    assertEquals(calls[0].args.includes("--no-lock"), true);
    assertEquals(calls[0].args.includes("--frozen"), false);
  });
});

Deno.test("DenoInfoModuleGraphReader: without readOnlyLock the lock flags are Deno's defaults", async () => {
  await withLockedProject(async (dir, entry) => {
    const { calls } = await withMockedCommand(
      [{ stdout: "", stderr: STALE_LOCK_STDERR, code: 1 }],
      async () => {
        await assertRejects(
          () =>
            new DenoInfoModuleGraphReader("deno").read(entry, {
              denoConfigPath: join(dir, "deno.json"),
            }),
          UserError,
          `Could not read the module graph of ${entry}`,
        );
      },
    );
    assertEquals(calls[0].args.includes("--frozen"), false);
    assertEquals(calls[0].args.includes("--no-lock"), false);
  });
});

Deno.test("DenoInfoModuleGraphReader: readPastStaleLock reads a stale lock's graph again with --no-lock", async () => {
  await withLockedProject(async (dir, entry) => {
    const { calls } = await withMockedCommand(
      [
        { stdout: "", stderr: STALE_LOCK_STDERR, code: 1 },
        {
          stdout: JSON.stringify({
            modules: [{
              kind: "esm",
              mediaType: "TypeScript",
              specifier: toFileUrl(entry).href,
            }],
          }),
          code: 0,
        },
      ],
      async () => {
        const graph = await new DenoInfoModuleGraphReader("deno", undefined, {
          readOnlyLock: true,
          readPastStaleLock: true,
        }).read(entry, { denoConfigPath: join(dir, "deno.json") });
        assertEquals(graph.modules.map((m) => m.path), [entry]);
      },
    );
    assertEquals(calls.length, 2);
    assertEquals(calls[0].args.includes("--frozen"), true);
    assertEquals(calls[1].args.includes("--no-lock"), true);
    assertEquals(calls[1].args.includes("--frozen"), false);
  });
});

Deno.test("createDenoInfoModuleGraphReader: the loader's reader never writes the lock", async () => {
  await withLockedProject(async (dir, entry) => {
    const { calls } = await withMockedCommand(
      [
        { stdout: "", stderr: STALE_LOCK_STDERR, code: 1 },
        {
          stdout: JSON.stringify({
            modules: [{
              kind: "esm",
              mediaType: "TypeScript",
              specifier: toFileUrl(entry).href,
            }],
          }),
          code: 0,
        },
      ],
      () =>
        createDenoInfoModuleGraphReader("deno", {}).read(entry, {
          denoConfigPath: join(dir, "deno.json"),
        }),
    );
    assertEquals(calls[0].args.includes("--frozen"), true);
    assertEquals(calls[1].args.includes("--no-lock"), true);
  });
});

async function withProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "graph-reader-" });
  try {
    for (const [rel, text] of Object.entries(files)) {
      await Deno.mkdir(join(dir, rel, ".."), { recursive: true });
      await Deno.writeTextFile(join(dir, rel), text);
    }
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function bareImportsOf(
  dir: string,
  graph: {
    bareImports?: { importer: string; specifier: string; target?: string }[];
  },
): Array<[string, string, string | undefined]> {
  return (graph.bareImports ?? []).map((b): [
    string,
    string,
    string | undefined,
  ] => [relative(dir, b.importer), b.specifier, b.target]).sort();
}

// node: targets resolve without network access, so these read real graphs.

Deno.test("DenoInfoModuleGraphReader: a bare import resolves through the scope covering its importer (swamp-club#3612)", async () => {
  await withProject({
    "deno.json": JSON.stringify({
      imports: { "fs": "node:fs", "path": "node:path" },
      scopes: { "./extensions/": { "fs": "node:os" } },
    }),
    "extensions/models/m.ts":
      'import fs from "fs";\nimport path from "path";\nimport { l } from "../../lib/l.ts";\nexport const m = [fs, path, l];\n',
    "lib/l.ts": 'import fs from "fs";\nexport const l = fs;\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "extensions", "models", "m.ts"),
      { denoConfigPath: join(dir, "deno.json") },
    );
    assertEquals(bareImportsOf(dir, graph), [
      [join("extensions", "models", "m.ts"), "fs", "node:os"],
      [join("extensions", "models", "m.ts"), "path", "node:path"],
      [join("lib", "l.ts"), "fs", "node:fs"],
    ]);
  });
});

Deno.test("DenoInfoModuleGraphReader: a deno.jsonc and the importMap file it references resolve bare imports (swamp-club#3612)", async () => {
  await withProject({
    "deno.jsonc":
      '// project config\n{ "importMap": "./maps/import_map.json", }\n',
    "maps/import_map.json": JSON.stringify({ imports: { "fs": "node:fs" } }),
    "models/m.ts": 'import fs from "fs";\nexport const m = fs;\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "models", "m.ts"),
      { denoConfigPath: join(dir, "deno.jsonc") },
    );
    assertEquals(bareImportsOf(dir, graph), [
      [join("models", "m.ts"), "fs", "node:fs"],
    ]);
  });
});

Deno.test("DenoInfoModuleGraphReader: a workspace member inherits the root's imports (swamp-club#3612)", async () => {
  await withProject({
    "deno.json": JSON.stringify({
      workspace: ["./member"],
      imports: { "fs": "node:fs" },
    }),
    "member/deno.json": JSON.stringify({ imports: { "path": "node:path" } }),
    "member/models/m.ts":
      'import fs from "fs";\nimport path from "path";\nexport const m = [fs, path];\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "member", "models", "m.ts"),
      { denoConfigPath: join(dir, "member", "deno.json") },
    );
    assertEquals(bareImportsOf(dir, graph), [
      [join("member", "models", "m.ts"), "fs", "node:fs"],
      [join("member", "models", "m.ts"), "path", "node:path"],
    ]);
  });
});

Deno.test("DenoInfoModuleGraphReader: a bare import nothing maps is unresolved", async () => {
  await withProject({
    "deno.json": JSON.stringify({ imports: { "fs": "node:fs" } }),
    "models/m.ts":
      'import fs from "fs";\nimport x from "unmapped";\nexport const m = [fs, x];\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "models", "m.ts"),
      { denoConfigPath: join(dir, "deno.json") },
    );
    assertEquals(bareImportsOf(dir, graph), [
      [join("models", "m.ts"), "fs", "node:fs"],
      [join("models", "m.ts"), "unmapped", undefined],
    ]);
  });
});

Deno.test("DenoInfoModuleGraphReader: a remote importMap is refused as Deno refuses it, never resolved another way", async () => {
  await withProject({
    "deno.json": JSON.stringify({
      importMap: "https://example.invalid/import_map.json",
    }),
    "models/m.ts": 'import fs from "fs";\nexport const m = fs;\n',
  }, async (dir) => {
    await assertRejects(
      () =>
        new DenoInfoModuleGraphReader(Deno.execPath()).read(
          join(dir, "models", "m.ts"),
          { denoConfigPath: join(dir, "deno.json") },
        ),
      UserError,
      "Only file: specifiers are supported",
    );
  });
});

function zodInfo(code: Record<string, string>) {
  return JSON.stringify({
    modules: [{
      kind: "esm",
      mediaType: "TypeScript",
      specifier: url("models", "m.ts"),
      dependencies: [{ specifier: "zod", code }],
    }],
  });
}

Deno.test("DenoInfoModuleGraphReader: an import unresolved under a manual node_modules is read again with --node-modules-dir=none (swamp-club#3612)", async () => {
  const entry = path("models", "m.ts");
  const { result: graph, calls } = await withMockedCommand(
    [
      {
        stdout: zodInfo({
          error: 'Could not find "zod" in a node_modules folder.',
        }),
        code: 0,
      },
      { stdout: zodInfo({ specifier: "npm:zod@4" }), code: 0 },
    ],
    () =>
      new DenoInfoModuleGraphReader("deno").read(entry, {
        denoConfigPath: path("deno.json"),
      }),
  );
  assertEquals(calls.length, 2);
  assertEquals(calls[0].args.includes("--node-modules-dir=none"), false);
  assertEquals(calls[1].args.includes("--node-modules-dir=none"), true);
  assertEquals(calls[1].args.includes(path("deno.json")), true);
  assertEquals(graph.bareImports, [
    { importer: entry, specifier: "zod", target: "npm:zod@4" },
  ]);
});

Deno.test("DenoInfoModuleGraphReader: a second read that fails leaves the import unresolved", async () => {
  const entry = path("models", "m.ts");
  const { result: graph } = await withMockedCommand(
    [
      { stdout: zodInfo({ error: "not found" }), code: 0 },
      { stdout: "", stderr: "boom", code: 1 },
    ],
    () =>
      new DenoInfoModuleGraphReader("deno").read(entry, {
        denoConfigPath: path("deno.json"),
      }),
  );
  assertEquals(graph.bareImports, [{ importer: entry, specifier: "zod" }]);
});

Deno.test("DenoInfoModuleGraphReader: no second read when every bare import resolves, or without a Deno config", async () => {
  const entry = path("models", "m.ts");
  const resolved = await withMockedCommand(
    () => ({ stdout: zodInfo({ specifier: "npm:zod@4" }), code: 0 }),
    () =>
      new DenoInfoModuleGraphReader("deno").read(entry, {
        denoConfigPath: path("deno.json"),
      }),
  );
  assertEquals(resolved.calls.length, 1);
  const noConfig = await withMockedCommand(
    () => ({ stdout: zodInfo({ error: "not found" }), code: 0 }),
    () => new DenoInfoModuleGraphReader("deno").read(entry, {}),
  );
  assertEquals(noConfig.calls.length, 1);
});

Deno.test("DenoInfoModuleGraphReader: the second read never freezes the lock, even when push reads under --frozen", async () => {
  await withProject({
    "deno.json": JSON.stringify({ imports: { "zod": "npm:zod@4" } }),
    "deno.lock": '{ "version": "5" }',
    "models/m.ts": 'import { z } from "zod";\nexport const m = z;\n',
  }, async (dir) => {
    const modelUrl = toFileUrl(join(dir, "models", "m.ts")).href;
    const info = (code: Record<string, string>) =>
      JSON.stringify({
        modules: [{
          kind: "esm",
          mediaType: "TypeScript",
          specifier: modelUrl,
          dependencies: [{ specifier: "zod", code }],
        }],
      });
    const { calls, result: graph } = await withMockedCommand(
      [
        { stdout: info({ error: "not in node_modules" }), code: 0 },
        { stdout: info({ specifier: "npm:zod@4" }), code: 0 },
      ],
      () =>
        new DenoInfoModuleGraphReader("deno", undefined, {
          readOnlyLock: true,
        }).read(join(dir, "models", "m.ts"), {
          denoConfigPath: join(dir, "deno.json"),
        }),
    );
    assertEquals(calls[0].args.includes("--frozen"), true);
    assertEquals(calls[1].args.includes("--frozen"), false);
    assertEquals(calls[1].args.includes("--no-lock"), true);
    assertEquals(graph.bareImports?.[0].target, "npm:zod@4");
  });
});

Deno.test("DenoInfoModuleGraphReader: a static value import whose range Deno cannot load is listed with its decoded target; type, reference and dynamic imports are not", async () => {
  // only unloadable specifiers: deno info rejects them before any download
  await withProject({
    "deno.json": JSON.stringify({
      imports: { "@std/path/": "jsr:/@std/path@>=1.0.0 <2/" },
    }),
    "extensions/models/m.ts": 'import { join } from "@std/path/join";\n' +
      'import type { ParsedPath } from "@std/path/types";\n' +
      'import ms from "npm:ms@^1 || ^2";\n' +
      '/// <reference types="npm:@types/ms@>=0.7.0" />\n' +
      "export const m: [unknown, ParsedPath | undefined, unknown] = " +
      "[join, undefined, ms];\n" +
      'export const l = () => import("npm:other@<2");\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "extensions", "models", "m.ts"),
      { denoConfigPath: join(dir, "deno.json") },
    );
    const importer = join(dir, "extensions", "models", "m.ts");
    const found = (graph.unloadablePackageImports ?? [])
      .map((u) => {
        assertEquals(u.importer, importer);
        assertStringIncludes(u.reason, u.target);
        return [u.specifier, u.target];
      })
      .sort();
    assertEquals(found, [
      ["@std/path/join", "jsr:/@std/path@>=1.0.0 <2/join"],
      ["npm:ms@^1 || ^2", "npm:ms@^1 || ^2"],
    ]);
  });
});

Deno.test("DenoInfoModuleGraphReader: a graph whose package imports load lists none Deno cannot load", async () => {
  await withProject({
    "extensions/models/m.ts": 'import "node:path";\nexport const m = 1;\n',
  }, async (dir) => {
    const graph = await new DenoInfoModuleGraphReader(Deno.execPath()).read(
      join(dir, "extensions", "models", "m.ts"),
      {},
    );
    assertEquals(graph.unloadablePackageImports, undefined);
  });
});

Deno.test("DenoInfoModuleGraphReader: a package Deno could not find, a type-only range or a dynamic range is not listed", async () => {
  await withProject({
    "extensions/models/m.ts": "export const m = 1;\n",
  }, async (dir) => {
    const entry = join(dir, "extensions", "models", "m.ts");
    const at = (specifier: string, line: number) => ({
      specifier,
      span: span(line, 7, 7 + specifier.length + 2),
    });
    const dep = (specifier: string, line: number) => ({
      specifier,
      code: at(specifier, line),
    });
    await withMockedCommand(
      [{
        stdout: JSON.stringify({
          roots: [toFileUrl(entry).href],
          modules: [
            {
              kind: "esm",
              mediaType: "TypeScript",
              specifier: toFileUrl(entry).href,
              dependencies: [
                dep("jsr:@swamp/types@0.1.0", 0),
                dep("npm:ms@<2", 1),
                { specifier: "npm:t@<2", type: at("npm:t@<2", 2) },
                { ...dep("npm:d@<2", 3), isDynamic: true },
              ],
            },
            {
              specifier: "npm:t@<2",
              error: "Invalid package specifier 'npm:t@<2'",
            },
            {
              specifier: "npm:d@<2",
              error: "Invalid package specifier 'npm:d@<2'",
            },
            {
              specifier: "jsr:@swamp/types@0.1.0",
              error: "JSR package not found: @swamp/types",
            },
            {
              specifier: "npm:ms@<2",
              error: "Invalid package specifier 'npm:ms@<2'",
            },
          ],
        }),
        code: 0,
      }],
      async () => {
        const graph = await new DenoInfoModuleGraphReader("deno").read(
          entry,
          {},
        );
        assertEquals(graph.unloadablePackageImports, [{
          importer: entry,
          specifier: "npm:ms@<2",
          target: "npm:ms@<2",
          reason: "Invalid package specifier 'npm:ms@<2'",
        }]);
      },
    );
  });
});
