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
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { getLogger } from "@logtape/logtape";
import { resolveExtensionFiles } from "../src/cli/resolve_extension_files.ts";
import { requireInitializedRepoReadOnly } from "../src/cli/repo_context.ts";
import { UserError } from "../src/domain/errors.ts";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { DenoInfoModuleGraphReader } from "../src/infrastructure/runtime/deno_info_module_graph_reader.ts";

const graphReader = new DenoInfoModuleGraphReader(Deno.execPath());
const logger = getLogger(["test"]);

async function withRangeRepo(
  model: string,
  fn: (repoDir: string, manifestPath: string) => Promise<void>,
  imports: Record<string, string> = {
    "@std/path/": "jsr:/@std/path@>=1.0.0 <2/",
  },
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-range-" });
  try {
    const version = "20260101.120000.0";
    const events = await collect(
      repoInit(createLibSwampContext(), createRepoInitDeps(version), {
        path: repoDir,
        force: false,
        version,
        tools: [],
      }),
    );
    assertEquals(events.some((event) => event.kind === "error"), false);
    // only unloadable package imports: deno info rejects them before any download
    await Deno.writeTextFile(
      join(repoDir, "deno.json"),
      JSON.stringify({ imports }),
    );
    const modelsDir = join(repoDir, "extensions", "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    await Deno.writeTextFile(join(modelsDir, "m.ts"), model);
    const manifestPath = join(repoDir, "manifest.yaml");
    await Deno.writeTextFile(
      manifestPath,
      stringifyYaml({
        manifestVersion: 1,
        name: "@test/range",
        version: "2026.12.15.1",
        models: ["m.ts"],
      }),
    );
    await fn(repoDir, manifestPath);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const cases = [
  {
    name: "a value import through the import map",
    model: 'import { join } from "@std/path/join";\nexport const m = join;\n',
    line: "@std/path/join (jsr:/@std/path@>=1.0.0 <2/join)",
  },
  {
    name: "an npm: import written with a comparator range",
    model: 'import ms from "npm:ms@>=1.0.0";\nexport const m = ms;\n',
    line: "npm:ms@>=1.0.0, imported from",
  },
];

for (const { name, model, line } of cases) {
  Deno.test(`extension push and quality: ${name} whose range Deno cannot load is refused before bundling, with the forms Deno accepts`, async () => {
    await withRangeRepo(model, async (repoDir, manifestPath) => {
      const { repoContext } = await requireInitializedRepoReadOnly({
        repoDir,
        outputMode: "log",
      });
      const error = await assertRejects(
        () =>
          resolveExtensionFiles({
            repoDir,
            manifestPath,
            repoContext,
            logger,
            extensionsDir: undefined,
            moduleGraphReader: graphReader,
          }),
        UserError,
      );
      assertStringIncludes(error.message, "Deno cannot load these imports");
      assertStringIncludes(error.message, `  ${line}`);
      assertStringIncludes(error.message, join("extensions", "models", "m.ts"));
      assertStringIncludes(error.message, "a caret (^1.2.3)");
      assertEquals(error.message.includes("%3E"), false);
      assertEquals(error.message.includes("commit a lock"), false);
    });
  });
}

// each of these is left to pinning, which ships it or names the range itself
const resolving = [
  {
    name: "a type-only import through the import map",
    model: 'import type { ParsedPath } from "@std/path/types";\n' +
      "export const m: ParsedPath | undefined = undefined;\n",
  },
  {
    name: "a type-only zod import",
    model: 'import type { ZodType } from "npm:zod@>=4.0.0";\n' +
      "export const m: ZodType | undefined = undefined;\n",
  },
  {
    name: "a zod value import with a zod 4 range",
    model: 'import { z } from "npm:zod@>=4.1 <5";\nexport const m = z;\n',
  },
  {
    name: "a bare zod import mapped to a zod 4 range",
    model: 'import { z } from "zod";\nexport const m = z;\n',
    imports: { "zod": "npm:zod@>=4.1 <5" },
  },
  {
    name: "a reference types directive",
    model: '/// <reference types="npm:@types/ms@>=0.7.0" />\n' +
      "export const m = 1;\n",
  },
  {
    name: "a ts-types pragma",
    model: '// @ts-types="npm:@types/ms@>=0.7.0"\n' +
      'import ms from "node:path";\nexport const m = ms;\n',
  },
];

for (
  const { name, model, imports } of resolving as {
    name: string;
    model: string;
    imports?: Record<string, string>;
  }[]
) {
  Deno.test(`extension push and quality: ${name} with a range Deno cannot load is not refused before bundling`, async () => {
    await withRangeRepo(model, async (repoDir, manifestPath) => {
      const { repoContext } = await requireInitializedRepoReadOnly({
        repoDir,
        outputMode: "log",
      });
      const result = await resolveExtensionFiles({
        repoDir,
        manifestPath,
        repoContext,
        logger,
        extensionsDir: undefined,
        moduleGraphReader: graphReader,
      });
      assertEquals(result.allModelFiles, [
        join(repoDir, "extensions", "models", "m.ts"),
      ]);
    }, imports);
  });
}
