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
  assertPinnedSet,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const INK_IMPORT =
  /import\s+([^;]*?)\s+from\s+["'](?:npm:)?ink(?:@[^"']*)?["']/g;

function importsInkRender(source: string): boolean {
  for (const match of source.matchAll(INK_IMPORT)) {
    const clause = match[1].trim();
    if (clause.startsWith("type ")) continue;
    const named = /\{([^}]*)\}/.exec(clause);
    const rest = named ? clause.replace(named[0], "") : clause;
    // a default or namespace binding reaches render without naming it
    if (rest.replace(/[\s,]/g, "") !== "") return true;
    for (const specifier of named?.[1].split(",") ?? []) {
      const name =
        specifier.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
      if (name === "render") return true;
    }
  }
  return false;
}

Deno.test("ink render: only runInkPrompt and the inbox mount an Ink app", async () => {
  const mounting: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    if (importsInkRender(await Deno.readTextFile(path))) {
      mounting.push(repoRelative(path));
    }
  }
  assertPinnedSet(
    mounting,
    [
      "src/presentation/output/ink_lifecycle.ts",
      "src/presentation/renderers/inbox_tui.tsx",
    ],
    "Files that import render from ink",
    "Mount an interactive prompt with runInkPrompt from src/presentation/output/ink_lifecycle.ts. Ink's own Ctrl-C exit skips the prompt's input handler and leaves the prompt unsettled.",
  );
});

Deno.test("importsInkRender: recognises the ways render can be imported", () => {
  const cases: Array<[string, boolean]> = [
    ['import { Box, render, Text } from "ink";', true],
    ['import {\n  render,\n  useInput,\n} from "ink";', true],
    ['import { render as mount } from "ink";', true],
    ['import * as ink from "ink";', true],
    ['import ink from "npm:ink@6";', true],
    ['import { Box, Text, useInput } from "ink";', false],
    ['import { type RenderOptions, useInput } from "ink";', false],
    ['import type { Instance } from "ink";', false],
    ['import { render } from "ink-testing-library";', false],
  ];
  for (const [source, expected] of cases) {
    if (importsInkRender(source) !== expected) {
      throw new Error(
        `importsInkRender(${JSON.stringify(source)}) should be ${expected}`,
      );
    }
  }
});
