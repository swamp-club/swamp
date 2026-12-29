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
import { matchBehavior } from "../../domain/models/behavior_match.ts";
import { parseBehaviorQuery } from "../../domain/models/behavior_query.ts";
import {
  type BehaviorSummary,
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import type { WorkspaceBehaviors } from "../../domain/models/workspace_behavior_source.ts";
import { WorkspaceRegistry } from "../../domain/workspace/workspace_registry.ts";
import { createLibSwampContext } from "../context.ts";
import {
  type CrossWorkspaceBehaviorResult,
  crossWorkspaceBehaviorSearch,
} from "./cross_workspace_search.ts";

const ctx = createLibSwampContext();

// A small alphabet, so random queries and definitions often overlap.
const word = fc.stringOf(fc.constantFrom("a", "b", "A", "/"), {
  minLength: 1,
  maxLength: 3,
});

const definition = fc.record({
  id: word,
  name: word,
  type: word,
  description: word,
  tags: fc.dictionary(word, word, { maxKeys: 2 }),
}, { requiredKeys: ["id", "name", "type"] });

const workspaceNames = fc.uniqueArray(
  fc.stringOf(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 2 }),
  { minLength: 1, maxLength: 4 },
);

const queryText = fc.array(
  fc.oneof(
    word,
    word.map((w) => `type:${w}`),
    word.map((w) => `tag:${w}`),
    fc.constantFrom("workspace:a", "workspace:b", "workspace:c"),
  ),
  { maxLength: 2 },
).map((tokens) => tokens.join(" "));

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

Deno.test("crossWorkspaceBehaviorSearch: results are the sorted matchBehavior filter of every summary, whatever order scans finish in", async () => {
  await fc.assert(
    fc.asyncProperty(
      workspaceNames.chain((names) =>
        fc.tuple(
          fc.constant(names),
          fc.array(fc.array(definition, { maxLength: 4 }), {
            minLength: names.length,
            maxLength: names.length,
          }),
          fc.array(fc.nat(5), {
            minLength: names.length,
            maxLength: names.length,
          }),
          queryText,
        )
      ),
      async ([names, definitions, delays, text]) => {
        const query = parseBehaviorQuery(text);
        const byName = new Map<string, BehaviorSummary[]>();
        names.forEach((name, i) => {
          const workspace = { name, folder: `/w/${name}` };
          byName.set(
            name,
            definitions[i].map((d) =>
              createBehaviorSummary({ ...d, workspace })
            ),
          );
        });
        const delayOf = new Map(names.map((n, i) => [n, delays[i]]));
        const source = {
          async summaries(w: BehaviorWorkspace): Promise<WorkspaceBehaviors> {
            for (let i = 0; i < (delayOf.get(w.name) ?? 0); i++) {
              await Promise.resolve();
            }
            return {
              kind: "scanned",
              workspace: w,
              summaries: byName.get(w.name) ?? [],
              brokenFiles: 0,
            };
          },
        };
        const registry = WorkspaceRegistry.fromEntries(
          names.map((name) => ({
            name,
            path: `/w/${name}`,
            createdAt: "2026-10-14T10:00:00.000Z",
          })),
        );
        let results: readonly CrossWorkspaceBehaviorResult[] = [];
        for await (
          const event of crossWorkspaceBehaviorSearch(ctx, {
            registryAccess: {
              dataDir: "/unused",
              registry: {
                load: () => Promise.resolve(registry),
                update: () => Promise.reject(new Error("no writes")),
              },
              now: () => new Date(0),
              repo: { isRepo: () => Promise.resolve(false) },
            },
            source,
            concurrency: 3,
            scanTimeoutMs: 10_000,
          }, { query, workspaces: "all" })
        ) {
          if (event.kind === "completed") results = event.data.results;
        }

        const expected = [...byName.values()].flat()
          .filter((s) => matchBehavior(query, s))
          .sort((a, b) =>
            compare(a.workspace!.name, b.workspace!.name) ||
            compare(a.name, b.name) || compare(a.id, b.id)
          );
        assertEquals(
          results.map((r) => [r.workspace.name, r.name, r.id]),
          expected.map((s) => [s.workspace!.name, s.name, s.id]),
        );
      },
    ),
    { numRuns: 100 },
  );
});
