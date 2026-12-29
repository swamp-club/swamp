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
import { join } from "@std/path";
import { EXTENSION_CONTENT_TYPES } from "../src/domain/repo/swamp_sources.ts";
import {
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

// a file that lists extension kinds names the oldest and a newer one together
const LIST_MARKERS: readonly [anchor: string, kinds: readonly string[]][] = [
  ['"reports"', ['"webhooks"', '"auditSinks"', '"eventSources"']],
  ['"report"', ['"webhook"', '"auditSink"', '"eventSource"']],
  ['"report-bundles"', [
    '"webhook-bundles"',
    '"audit-sink-bundles"',
    '"event-source-bundles"',
  ]],
];

function withoutComments(source: string): string {
  return source.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

function count(source: string, token: string): number {
  return source.split(token).length - 1;
}

Deno.test("extension kinds: a file that lists webhooks beside reports lists every newer kind as often", async () => {
  const uneven: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const source = withoutComments(await Deno.readTextFile(file));
    for (const [anchor, kinds] of LIST_MARKERS) {
      const counts = kinds.map((kind) => count(source, kind));
      if (!source.includes(anchor) || new Set(counts).size === 1) continue;
      uneven.push(
        `${repoRelative(file)}: ${
          kinds.map((kind, i) => `${kind} x${counts[i]}`).join(", ")
        }`,
      );
    }
  }
  assertEquals(uneven, []);
});

Deno.test("extension kinds: a list that spreads webhook files spreads the newer kinds' next", async () => {
  const missing: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const lines = (await Deno.readTextFile(file)).split("\n");
    for (const [i, line] of lines.entries()) {
      // only a list of every kind; one kind's own list spreads no report files
      const mixed = /^\s*\.\.\.[\w.]*(report|Report)\w*(Files|EntryPoints),$/
        .test(lines[i - 1] ?? "");
      if (!mixed) continue;
      if (
        !/^\s*\.\.\.[\w.]*(webhook|Webhook)\w*(Files|EntryPoints),$/.test(line)
      ) {
        continue;
      }
      for (const [offset, kind] of ["auditSink", "eventSource"].entries()) {
        const wanted = line
          .replace("Webhook", kind[0].toUpperCase() + kind.slice(1))
          .replace("webhook", kind);
        if (lines[i + 1 + offset] !== wanted) {
          missing.push(`${repoRelative(file)}:${i + 1}: ${kind}`);
        }
      }
    }
  }
  assertEquals(missing, []);
});

Deno.test("extension kinds: search can filter by every kind a manifest can ship", async () => {
  const manifest = await Deno.readTextFile(
    join(SRC_DIR, "domain", "extensions", "extension_manifest.ts"),
  );
  const shippable = [
    ...manifest.matchAll(/\(data\.(\w+) && data\.\1\.length > 0\)/g),
  ].map((match) => match[1]);
  assertEquals(shippable.sort(), [...EXTENSION_CONTENT_TYPES].sort());
});
