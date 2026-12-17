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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { basename, join } from "@std/path";
import { bundleNamespace } from "../../infrastructure/persistence/paths.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../../infrastructure/logging/extension_load_warnings.ts";
import { modelRegistry } from "../models/model.ts";
import type { DenoRuntime } from "../runtime/deno_runtime.ts";
import { ExtensionLoader } from "./extension_loader.ts";
import { modelKindAdapter } from "./model_kind_adapter.ts";

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => ({}),
};

function modelSource(type: string, lifecycle: boolean): string {
  const schema =
    "{ _def: {}, parse: () => ({}), safeParse: () => ({ success: true, data: {} }) }";
  const block = lifecycle
    ? `, lifecycle: { states: ["draft", "done"], initial: "missing", final: ["done"], transitions: { greet: { from: ["draft"], to: "done" } } }`
    : "";
  return `export const model = { type: "${type}", version: "2026.12.12.1", ` +
    `methods: { greet: { description: "Greet", arguments: ${schema}, ` +
    `execute: () => Promise.resolve({}) } }${block} };\n`;
}

Deno.test("load: a type refused for an invalid lifecycle does not stop another type in the same extension", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const withLifecycle = `@test/with-lifecycle-${id}`;
  const without = `@test/without-lifecycle-${id}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_lifecycle_load_" });
  try {
    // a pulled extension with prebuilt bundles loads without a Deno subprocess
    const modelsDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@test",
      "ext",
      "models",
    );
    const bundleDir = join(
      dir,
      ".swamp",
      "bundles",
      bundleNamespace(modelsDir, dir),
    );
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.mkdir(bundleDir, { recursive: true });
    for (
      const [file, type, lifecycle] of [
        ["with_lifecycle", withLifecycle, true],
        ["without_lifecycle", without, false],
      ] as const
    ) {
      const source = modelSource(type, lifecycle);
      await Deno.writeTextFile(join(modelsDir, `${file}.ts`), source);
      await Deno.writeTextFile(join(bundleDir, `${file}.js`), source);
    }

    const result = await new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      dir,
    ).load(modelsDir);

    assertEquals(result.loaded.map((f) => basename(f)), [
      "without_lifecycle.ts",
    ]);
    assertEquals(result.failed.map((f) => basename(f.file)), [
      "with_lifecycle.ts",
    ]);
    assertStringIncludes(result.failed[0].error, "invalid lifecycle");
    assertEquals(modelRegistry.get(without)?.lifecycle, undefined);
    assertEquals(modelRegistry.has(withLifecycle), false);
  } finally {
    modelRegistry.invalidateType(withLifecycle);
    modelRegistry.invalidateType(without);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("load: a lifecycle with an unknown key loads and warns unknown_field with the key's path", async () => {
  const type = `@test/unknown-field-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir({ prefix: "swamp_lifecycle_unknown_" });
  resetExtensionLoadWarnings();
  try {
    const modelsDir = join(
      dir,
      ".swamp",
      "pulled-extensions",
      "@test",
      "ext",
      "models",
    );
    const bundleDir = join(
      dir,
      ".swamp",
      "bundles",
      bundleNamespace(modelsDir, dir),
    );
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.mkdir(bundleDir, { recursive: true });
    const schema =
      "{ _def: {}, parse: () => ({}), safeParse: () => ({ success: true, data: {} }) }";
    const source =
      `export const model = { type: "${type}", version: "2026.12.12.1", ` +
      `methods: { greet: { description: "Greet", arguments: ${schema}, ` +
      `execute: () => Promise.resolve({}) } }, lifecycle: { states: ` +
      `["draft", "done"], transitions: { greet: { from: ["draft"], ` +
      `to: "done", require: "x" } } } };\n`;
    await Deno.writeTextFile(join(modelsDir, "typo.ts"), source);
    await Deno.writeTextFile(join(bundleDir, "typo.js"), source);

    const result = await new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      dir,
    ).load(modelsDir);

    assertEquals(result.failed, []);
    assertEquals(modelRegistry.get(type)?.lifecycle?.states, ["draft", "done"]);
    const warnings = getExtensionLoadWarnings().filter((w) =>
      w.category === "LifecycleUnknownField"
    );
    assertEquals(warnings.length, 1);
    assertEquals(basename(warnings[0].file), "typo.ts");
    assertStringIncludes(warnings[0].error, "transitions.greet.require");
    assertStringIncludes(warnings[0].error, "unknown_field");
  } finally {
    modelRegistry.invalidateType(type);
    resetExtensionLoadWarnings();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
