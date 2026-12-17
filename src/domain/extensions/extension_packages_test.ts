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
import {
  buildInventory,
  packagesFromBundle,
  readModuleLabel,
} from "./extension_packages.ts";

const NPM_CACHE =
  "../../../../../../../.swamp/deno-cache/npm/registry.npmjs.org";

function bundle(...modulePaths: string[]): string {
  return modulePaths.map((p) => `// ${p}\nvar x = 1;`).join("\n");
}

Deno.test("readModuleLabel: reads an npm cache path, scoped and unscoped", () => {
  assertEquals(readModuleLabel("npm:@smithy/types/4.21.0/dist-es/index.js"), {
    kind: "package",
    pkg: { registry: "npm", name: "@smithy/types", version: "4.21.0" },
  });
  assertEquals(readModuleLabel("npm:lodash/4.17.21/lodash.js"), {
    kind: "package",
    pkg: { registry: "npm", name: "lodash", version: "4.17.21" },
  });
});

Deno.test("packagesFromBundle: reads Deno's node_modules layout from the raw module path", () => {
  const found = packagesFromBundle(bundle(
    "node_modules/.deno/@smithy+types@4.21.0/node_modules/@smithy/types/dist-es/index.js",
    "node_modules/.deno/lodash@4.17.21/node_modules/lodash/lodash.js",
  ));
  assertEquals(found.packages, [
    { registry: "npm", name: "@smithy/types", version: "4.21.0" },
    { registry: "npm", name: "lodash", version: "4.17.21" },
  ]);
  assertEquals(found.unrecognised, 0);
});

Deno.test("packagesFromBundle: a hoisted node_modules path is a package with no version", () => {
  const found = packagesFromBundle(bundle(
    "node_modules/lodash/lodash.js",
    "node_modules/@scope/pkg/index.js",
  ));
  assertEquals(found.packages, []);
  assertEquals(found.unversioned, ["@scope/pkg", "lodash"]);
});

Deno.test("readModuleLabel: reads a jsr module URL", () => {
  assertEquals(readModuleLabel("https://jsr.io/@std/path/1.1.4/join.ts"), {
    kind: "package",
    pkg: { registry: "jsr", name: "@std/path", version: "1.1.4" },
  });
});

Deno.test("readModuleLabel: other URLs are code by origin", () => {
  assertEquals(readModuleLabel("https://example.com/lib/v2/mod.ts"), {
    kind: "other",
    origin: "https://example.com/lib/v2/",
  });
});

Deno.test("readModuleLabel: refuses names and versions outside the registry grammar", () => {
  assertEquals(readModuleLabel("npm:lodash/latest/x.js"), {
    kind: "unrecognised",
  });
  assertEquals(readModuleLabel("npm:Bad\u001b[31mName/1.0.0/x.js"), {
    kind: "unrecognised",
  });
  assertEquals(readModuleLabel("https://jsr.io/@std/path/not-a-version/x.ts"), {
    kind: "unrecognised",
  });
  assertEquals(readModuleLabel("npm:lodash"), { kind: "unrecognised" });
});

Deno.test("packagesFromBundle: finds direct and indirect packages, ignores the author's modules", () => {
  const found = packagesFromBundle(bundle(
    "deno:https://jsr.io/@std/path/1.1.4/join.ts",
    "deno:https://jsr.io/@std/internal/1.0.14/os.ts",
    `${NPM_CACHE}/@aws-sdk/core/3.982.0/dist-es/index.js`,
    `${NPM_CACHE}/@aws-sdk/core/3.982.0/dist-es/other.js`,
    "extensions/models/route.ts",
  ));
  assertEquals(found.packages, [
    { registry: "jsr", name: "@std/internal", version: "1.0.14" },
    { registry: "jsr", name: "@std/path", version: "1.1.4" },
    { registry: "npm", name: "@aws-sdk/core", version: "3.982.0" },
  ]);
  assertEquals(found.moduleComments, 5);
  assertEquals(found.unrecognised, 0);
});

Deno.test("packagesFromBundle: a bundle with no module comments reports none", () => {
  const found = packagesFromBundle("var a = 1;\nexport { a };\n");
  assertEquals(found.moduleComments, 0);
  assertEquals(found.packages, []);
});

Deno.test("buildInventory: marks the packages the source imports as direct", () => {
  const inv = buildInventory({
    bundles: [{
      state: "read",
      text: bundle(
        "deno:https://jsr.io/@std/path/1.1.4/join.ts",
        "deno:https://jsr.io/@std/internal/1.0.14/os.ts",
      ),
    }],
    installed: true,
    directImports: [{ registry: "jsr", name: "@std/path", version: "1.1.4" }],
    record: null,
    apps: [],
  });
  assertEquals(inv.completeness, "complete");
  assertEquals(inv.packages, [
    {
      registry: "jsr",
      name: "@std/internal",
      version: "1.0.14",
      direct: false,
    },
    { registry: "jsr", name: "@std/path", version: "1.1.4", direct: true },
  ]);
});

Deno.test("buildInventory: a missing bundle is incomplete, never an empty complete list", () => {
  const inv = buildInventory({
    bundles: [{ state: "missing" }],
    installed: true,
    directImports: [{ registry: "npm", name: "zod", version: "4.6.7" }],
    record: null,
    apps: [],
  });
  assertEquals(inv.completeness, "bundle-missing");
  assertEquals(inv.packages, []);
});

Deno.test("buildInventory: unreadable and comment-less bundles say so", () => {
  assertEquals(
    buildInventory({
      bundles: [{ state: "unreadable" }],
      installed: true,
      directImports: [],
      record: null,
      apps: [],
    }).completeness,
    "bundle-unreadable",
  );
  assertEquals(
    buildInventory({
      bundles: [{ state: "read", text: "var a = 1;" }],
      installed: true,
      directImports: [],
      record: null,
      apps: [],
    }).completeness,
    "no-module-comments",
  );
});

Deno.test("buildInventory: a kept record adds locked and URL code", () => {
  const inv = buildInventory({
    bundles: [{
      state: "read",
      text: bundle(`${NPM_CACHE}/lodash/4.17.21/lodash.js`),
    }],
    installed: true,
    directImports: [],
    record: {
      recordVersion: 2,
      bundleFormat: 1,
      bundles: {},
      dependencies: [{
        registry: "npm",
        name: "lodash",
        spec: "4.17.21",
        version: "4.17.21",
        from: "lockfile",
        locked: true,
        writtenAs: ["npm:lodash@^4"],
      }],
      unaudited: [{
        kind: "url",
        origin: "https://example.com/mod.ts",
        modules: {},
      }],
    },
    apps: [],
  });
  assertEquals(inv.packages[0].locked, true);
  assertEquals(inv.otherCode, ["https://example.com/mod.ts"]);
});

Deno.test("buildInventory: an extension with no code expects no bundles", () => {
  assertEquals(
    buildInventory({
      bundles: [],
      installed: true,
      directImports: [],
      record: null,
      apps: [],
    }).completeness,
    "complete",
  );
});

Deno.test("buildInventory: a hoisted package takes its version from the kept record, else the list is partial", () => {
  const input = {
    bundles: [{
      state: "read" as const,
      text: bundle("node_modules/lodash/lodash.js"),
    }],
    installed: true,
    directImports: [],
    apps: [],
  };
  const partial = buildInventory({ ...input, record: null });
  assertEquals(partial.completeness, "versions-unknown");
  assertEquals(partial.packages, []);
  assertEquals(partial.unversioned, ["lodash"]);
  const resolved = buildInventory({
    ...input,
    record: {
      recordVersion: 2,
      bundleFormat: 1,
      bundles: {},
      dependencies: [{
        registry: "npm",
        name: "lodash",
        spec: "4.17.21",
        version: "4.17.21",
        from: "installed",
        locked: false,
        writtenAs: ["lodash"],
      }],
      unaudited: [],
    },
  });
  assertEquals(resolved.completeness, "complete");
  assertEquals(resolved.packages.map((p) => `${p.name}@${p.version}`), [
    "lodash@4.17.21",
  ]);
});

Deno.test("buildInventory: an extension gone from disk is not installed and lists nothing from leftover bundles", () => {
  const inv = buildInventory({
    installed: false,
    bundles: [{
      state: "read",
      text: bundle(`${NPM_CACHE}/lodash/4.17.21/lodash.js`),
    }],
    directImports: [],
    record: null,
    apps: [],
  });
  assertEquals(inv.completeness, "not-installed");
  assertEquals(inv.packages, []);
});

Deno.test("buildInventory: an unrecognised dependency module makes the list partial", () => {
  const inv = buildInventory({
    installed: true,
    bundles: [{
      state: "read",
      text: bundle(
        `${NPM_CACHE}/lodash/4.17.21/lodash.js`,
        `${NPM_CACHE}/lodash/latest/x.js`,
      ),
    }],
    directImports: [],
    record: null,
    apps: [],
  });
  assertEquals(inv.completeness, "modules-unrecognised");
  assertEquals(inv.unrecognised, 1);
});

Deno.test("packagesFromBundle: reads Deno's peer-dependency copies and npm cache copy folders", () => {
  const found = packagesFromBundle(bundle(
    "node_modules/.deno/react-dom@18.2.0_react@18.2.0/node_modules/react-dom/index.js",
    `${NPM_CACHE}/lodash/4.17.21_1/lodash.js`,
  ));
  assertEquals(found.packages, [
    { registry: "npm", name: "lodash", version: "4.17.21" },
    { registry: "npm", name: "react-dom", version: "18.2.0" },
  ]);
  assertEquals(found.unrecognised, 0);
});
