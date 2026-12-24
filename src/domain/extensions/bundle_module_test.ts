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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { basename, dirname, join, toFileUrl } from "@std/path";
import { z } from "zod";
import { installZodGlobal } from "../models/bundle.ts";
import { ProcessRuntime } from "../../infrastructure/runtime/process_runtime.ts";
import { liveHeapBytes } from "../../infrastructure/runtime/live_heap.ts";
import {
  type BundleModule,
  loadBundleModule,
  releaseReplacedBundles,
} from "./bundle_module.ts";
import { bundleReplacements, loadedBundleCounts } from "./loaded_bundles.ts";

type Load = (js: string, version?: string) => Promise<BundleModule>;

async function withBundle(
  releasing: boolean,
  fn: (load: Load, path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_module_" });
  const path = join(dir, "ext.js");
  try {
    await new ProcessRuntime(crypto.randomUUID()).run(async () => {
      if (releasing) releaseReplacedBundles();
      await fn(async (js, version = "1") => {
        await Deno.writeTextFile(path, js);
        return await loadBundleModule(`${toFileUrl(path).href}?h=${version}`);
      }, path);
    });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function collectGarbage(): Promise<void> {
  // a WeakRef read in this turn keeps its target until the turn ends
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert(liveHeapBytes() !== undefined);
  }
}

// serve and the CLI load bundles differently, so each case holds for both
for (const releasing of [false, true]) {
  const loader = releasing ? "releasing" : "import";
  const contract = (
    name: string,
    fn: (load: Load, path: string) => Promise<void>,
  ) =>
    Deno.test(`loadBundleModule (${loader}): ${name}`, () =>
      withBundle(releasing, fn));

  contract("named, default and star imports of a builtin", async (load) => {
    const module = await load(`
      import path, { join } from "node:path";
      import * as all from "node:path";
      export const kinds = [path.join, join, all.join].map((f) => typeof f);
    `);
    assertEquals(module.kinds, ["function", "function", "function"]);
  });

  contract("top-level await and exports by any name", async (load) => {
    const module = await load(`
      const value = await Promise.resolve(7);
      export { value, value as other };
      export default "d";
    `);
    assertEquals(Object.keys(module).sort(), ["default", "other", "value"]);
    assertEquals([module.value, module.default], [7, "d"]);
  });

  contract("import.meta names the bundle", async (load, path) => {
    const { meta } = await load(`
      const { url, filename, dirname, main } = import.meta;
      export const meta = {
        url, filename, dirname, main,
        sibling: import.meta.resolve("./sibling.js"),
        builtin: import.meta.resolve("node:fs"),
      };
    `) as { meta: Record<string, unknown> };
    assertEquals(meta, {
      url: `${toFileUrl(path).href}?h=1`,
      filename: path,
      dirname: dirname(path),
      main: false,
      sibling: toFileUrl(join(dirname(path), "sibling.js")).href,
      builtin: "node:fs",
    });
  });

  contract(
    "a static import of a file beside the bundle",
    async (load, path) => {
      await Deno.writeTextFile(
        join(dirname(path), "sibling.js"),
        "export const near = true;",
      );
      const module = await load(`export { near } from "./sibling.js";`);
      assertEquals(module.near, true);
    },
  );

  contract("import.meta.resolve refuses a bare name", async (load) => {
    const module = await load(
      `export const go = () => import.meta.resolve("no-such-name");`,
    );
    await assertRejects(async () => {
      await Promise.resolve();
      (module.go as () => string)();
    }, TypeError);
  });

  contract("a dynamic import in a method", async (load, path) => {
    await Deno.writeTextFile(
      join(dirname(path), "sibling.js"),
      "export const near = true;",
    );
    const module = await load(`
      export const run = async () => [
        typeof (await import("node:path")).join,
        (await import("./sibling.js")).near,
      ];
    `);
    assertEquals(await (module.run as () => Promise<unknown>)(), [
      "function",
      true,
    ]);
  });

  contract("shares globals and the one Zod instance", async (load) => {
    installZodGlobal();
    const module = await load(`
      const { z } = globalThis.__swamp_zod;
      export const schema = z.object({ a: z.string() });
      export const error = new Error("x");
      export const list = [new Date(), new Uint8Array(1)];
    `);
    assert(module.schema instanceof z.ZodObject);
    assert(module.error instanceof Error);
    assert(Array.isArray(module.list));
    assert(module.list[0] instanceof Date);
    assert(module.list[1] instanceof Uint8Array);
  });

  contract("a stack trace names the bundle and line", async (load, path) => {
    const module = await load(
      `export function boom() {\n  throw new Error("bad");\n}\n`,
    );
    const error = await assertRejects(async () => {
      await Promise.resolve();
      (module.boom as () => void)();
    }, Error);
    assert(error.stack?.includes(basename(path)), error.stack);
    assert(/:2:9\)/.test(error.stack ?? ""), error.stack);
  });

  contract("an error thrown at the top level is the caller's", async (load) => {
    await assertRejects(
      () => load(`throw new RangeError("mine");`),
      RangeError,
      "mine",
    );
  });

  contract("text that does not parse is a parse failure", async (load) => {
    const error = await assertRejects(() => load("export const a = ;"), Error);
    assert(
      error instanceof SyntaxError || error.message.includes("SyntaxError"),
      `${error}`,
    );
  });

  contract("a name the builtin does not export is refused", async (load) => {
    await assertRejects(
      () => load(`import { nope } from "node:path"; export { nope };`),
      SyntaxError,
    );
  });

  contract(
    "one URL is one module, loads at once included",
    async (_load, path) => {
      // written once: a second write could leave the first load half a file
      await Deno.writeTextFile(
        path,
        `globalThis[import.meta.url] = (globalThis[import.meta.url] ?? 0) + 1;
       export const runs = () => globalThis[import.meta.url];`,
      );
      const url = `${toFileUrl(path).href}?h=1`;
      const [first, second] = await Promise.all([
        loadBundleModule(url),
        loadBundleModule(url),
      ]);
      assertStrictEquals(first, second);
      assertStrictEquals(await loadBundleModule(url), first);
      assertEquals((first.runs as () => number)(), 1);
    },
  );

  contract(
    "going back to a version still in use gives it back",
    async (load) => {
      const one = await load("export const v = 1;", "1");
      const two = await load("export const v = 2;", "2");
      assertEquals([one.v, two.v], [1, 2]);
      assertStrictEquals(await load("export const v = 1;", "1"), one);
    },
  );
}

Deno.test("loadBundleModule (releasing): a version asked for again while it loads is evaluated once", () =>
  withBundle(true, async (_load, path) => {
    const base = toFileUrl(path).href;
    await Deno.writeTextFile(
      path,
      `await new Promise((resolve) => setTimeout(resolve, 5));
       export const at = import.meta.url;`,
    );
    const [first, other, again] = await Promise.all(
      ["1", "2", "1"].map((v) => loadBundleModule(`${base}?h=${v}`)),
    );
    assertStrictEquals(again, first);
    assertEquals([first.at, other.at], [`${base}?h=1`, `${base}?h=2`]);
  }));

const version = (n: number) =>
  `export const run = async () => (await import("node:path")).sep + ${n};`;

Deno.test("loadBundleModule (releasing): replaced versions are freed, dynamic imports included", () =>
  withBundle(true, async (load) => {
    for (let n = 0; n < 10; n++) {
      const module = await load(version(n), `${n}`);
      await (module.run as () => Promise<string>)();
    }
    await collectGarbage();
    assertEquals(loadedBundleCounts(), {
      loaded: 1,
      replaced: 0,
    });
    assertEquals(bundleReplacements(), 9);
  }));

Deno.test("loadBundleModule (releasing): a version in use outlives its replacement and still runs", () =>
  withBundle(true, async (load) => {
    const { run } = await load(version(1), "1") as {
      run: () => Promise<string>;
    };
    await load(version(2), "2");
    await load(version(3), "3");
    await collectGarbage();
    assertEquals(loadedBundleCounts().replaced, 1);
    assertEquals((await run()).at(-1), "1");
  }));

Deno.test("loadBundleModule (releasing): a timer an extension leaves running keeps its version", () =>
  withBundle(true, async (load) => {
    const ticking = await load(
      `let ticks = 0;
       const timer = setInterval(() => ticks++, 60_000);
       export const stop = () => clearInterval(timer);`,
      "1",
    );
    const holder = new Map([["stop", ticking.stop as () => void]]);
    await load(version(2), "2");
    await collectGarbage();
    assertEquals(loadedBundleCounts().replaced, 1);
    holder.get("stop")!();
    holder.clear();
  }));

Deno.test("loadBundleModule (import): keeps every version", () =>
  withBundle(false, async (load) => {
    for (let n = 0; n < 3; n++) await load(version(n), `${n}`);
    await collectGarbage();
    assertEquals(loadedBundleCounts(), {
      loaded: 3,
      replaced: 2,
    });
    assertEquals(bundleReplacements(), 2);
  }));

Deno.test("loadBundleModule (releasing): a load that failed is tried again", () =>
  withBundle(true, async (load) => {
    const js = `if (!globalThis.__ready) throw new Error("not yet");
      export const v = 1;`;
    await assertRejects(() => load(js), Error, "not yet");
    try {
      Object.assign(globalThis, { __ready: true });
      assertEquals((await load(js)).v, 1);
    } finally {
      Reflect.deleteProperty(globalThis, "__ready");
    }
  }));
