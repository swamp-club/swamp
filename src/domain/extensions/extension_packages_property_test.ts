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
import fc from "fast-check";
import { buildInventory, type BundleRead } from "./extension_packages.ts";

const NPM_CACHE = "../../.swamp/deno-cache/npm/registry.npmjs.org";

const modulePath = fc.oneof(
  fc.tuple(
    fc.constantFrom("lodash", "zod", "@smithy/types", "@aws-sdk/core"),
    fc.constantFrom("1.0.0", "4.17.21", "3.982.0"),
  ).map(([n, v]) => `${NPM_CACHE}/${n}/${v}/index.js`),
  fc.tuple(
    fc.constantFrom("@std/path", "@std/internal"),
    fc.constantFrom("1.1.4", "1.0.14"),
  ).map(([n, v]) => `deno:https://jsr.io/${n}/${v}/mod.ts`),
  fc.constantFrom("extensions/models/a.ts", "models/_lib/b.ts"),
);

const bundleText = fc.array(modulePath, { maxLength: 8 }).map((paths) =>
  paths.map((p) => `// ${p}\nvar x;`).join("\n")
);

const bundles = fc.array(
  fc.oneof(
    bundleText.map((text): BundleRead => ({ state: "read", text })),
    fc.constant<BundleRead>({ state: "unreadable" }),
  ),
  { maxLength: 5 },
);

const imports = fc.array(
  fc.record({
    registry: fc.constantFrom("npm" as const, "jsr" as const),
    name: fc.constantFrom("lodash", "zod", "@std/path"),
    version: fc.option(fc.constantFrom("1.0.0", "4.17.21", "1.1.4"), {
      nil: null,
    }),
  }),
  { maxLength: 5 },
);

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

Deno.test("buildInventory: the inventory does not depend on read order", () => {
  fc.assert(
    fc.property(bundles, imports, fc.nat(), (bs, imps, seed) => {
      const a = buildInventory({
        bundles: bs,
        expectsBundles: true,
        directImports: imps,
        record: null,
        apps: [],
      });
      const b = buildInventory({
        bundles: shuffle(bs, seed),
        expectsBundles: true,
        directImports: shuffle(imps, seed + 1),
        record: null,
        apps: [],
      });
      assertEquals(a, b);
    }),
  );
});

Deno.test("buildInventory: each package version appears once", () => {
  fc.assert(
    fc.property(bundles, imports, (bs, imps) => {
      const inv = buildInventory({
        bundles: bs,
        expectsBundles: true,
        directImports: imps,
        record: null,
        apps: [],
      });
      const keys = inv.packages.map((p) =>
        `${p.registry}:${p.name}@${p.version}`
      );
      assertEquals(new Set(keys).size, keys.length);
    }),
  );
});
