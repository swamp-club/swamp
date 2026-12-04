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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { matchBehavior } from "../../domain/models/behavior_match.ts";
import {
  type BehaviorQuery,
  parseBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import {
  type BehaviorSummary,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import { BehaviorIndex, behaviorIndexPath } from "./behavior_index.ts";

// characters whose case folding differs between SQLite and toLowerCase, or
// that SQLite text handles specially
const RISKY = [
  "İ",
  "K",
  "ſ",
  "ß",
  "\u0000",
  "\uD800",
  "\uDC00",
  '"',
  "*",
  "^",
  ":",
  "(",
  ")",
  "-",
  "+",
  "\n",
  " ",
];

const FTS_SYNTAX = [
  "OR",
  "AND",
  "NOT",
  "NEAR",
  "NEAR(a b)",
  "*",
  "^",
  ":",
  "-",
  "+",
  "(",
  ")",
  '"',
  '""',
  "id",
  "name",
  "type",
  "description",
  "tags",
  "behavior_text",
  "name:web",
  "{id name}:x",
];

const fieldText = fc.array(
  fc.oneof(
    { weight: 4, arbitrary: fc.string({ unit: "binary", maxLength: 6 }) },
    { weight: 4, arbitrary: fc.constantFrom("web", "Server", "PROD", "aws") },
    { weight: 2, arbitrary: fc.constantFrom(...RISKY) },
    { weight: 1, arbitrary: fc.constant("\u0130") },
  ),
  // long enough for printable runs past the FTS5 fragment length
  { maxLength: 10 },
).map((parts) => parts.join(""));

const nonEmptyField = fieldText.map((t) => (t.length > 0 ? t : "x"));

const summaryArbitrary: fc.Arbitrary<BehaviorSummary> = fc.record({
  id: nonEmptyField,
  name: nonEmptyField,
  type: nonEmptyField,
  description: fc.option(fieldText, { nil: undefined }),
  tags: fc.array(fc.tuple(fc.string({ maxLength: 4 }), fieldText), {
    maxLength: 3,
  }).map((entries) => Object.fromEntries(entries)),
}).map((props) => createBehaviorSummary(props));

function fieldsOf(summary: BehaviorSummary): string[] {
  return [
    summary.id,
    summary.name,
    summary.type,
    summary.description ?? "",
    ...Object.values(summary.tags),
  ];
}

// ASCII only: toLowerCase of a non-ASCII letter may change its length
function randomCase(text: string, flips: readonly boolean[]): string {
  return [...text].map((ch, i) =>
    /[a-z]/i.test(ch) && flips[i % flips.length]
      ? ch.toUpperCase()
      : /[a-z]/i.test(ch)
      ? ch.toLowerCase()
      : ch
  ).join("");
}

// mostly substrings of the generated fields, so matches are common
function termArbitrary(summaries: readonly BehaviorSummary[]) {
  // lowercased sources too, so a term can cut an ASCII run out of the text
  // toLowerCase gives, such as "zzi" from "ZZİ"
  const fields = summaries.flatMap(fieldsOf)
    .flatMap((f) => [f, f.toLowerCase()])
    .filter((f) => f.length > 0);
  const substring = fields.length === 0 ? fc.constant("web") : fc.tuple(
    fc.constantFrom(...fields),
    fc.nat(),
    fc.integer({ min: 1, max: 8 }),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
  ).map(([field, start, length, flips]) => {
    const from = start % field.length;
    return randomCase(field.slice(from, from + length), flips);
  }).filter((t) => t.length > 0);
  // the terms FTS5 answers: printable ASCII runs of the lowercased fields
  const runs = fields.flatMap((f) =>
    f.toLowerCase().match(/[\x20-\x7e]{3,}/g) ?? []
  );
  const answerable = runs.length === 0
    ? substring
    : fc.tuple(fc.constantFrom(...runs), fc.nat(), fc.nat()).map(
      ([run, start, extra]) => {
        const from = start % (run.length - 2);
        return run.slice(from, from + 3 + (extra % (run.length - from - 2)));
      },
    );
  return fc.oneof(
    { weight: 4, arbitrary: answerable },
    { weight: 4, arbitrary: substring },
    { weight: 2, arbitrary: fc.constantFrom(...FTS_SYNTAX) },
    { weight: 1, arbitrary: fc.string({ unit: "binary", minLength: 1 }) },
    { weight: 1, arbitrary: fc.constantFrom("a", "ab", "İn", "café", "ß") },
  );
}

function queryArbitrary(
  summaries: readonly BehaviorSummary[],
): fc.Arbitrary<BehaviorQuery> {
  const term = termArbitrary(summaries);
  const direct = fc.array(term, { maxLength: 4 }).map((terms) => ({
    terms,
    types: [],
    tags: [],
    workspaces: [],
  }));
  const parsed = fc.array(term, { maxLength: 4 }).map((terms) =>
    parseBehaviorQuery(terms.join(" "))
  );
  return fc.oneof(direct, parsed);
}

const caseArbitrary = fc.array(summaryArbitrary, { minLength: 1, maxLength: 5 })
  .chain((summaries) =>
    fc.tuple(
      fc.constant(summaries),
      fc.array(queryArbitrary(summaries), { minLength: 1, maxLength: 4 }),
    )
  );

function makeTempDir(): Disposable & { dir: string } {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-behavior-index-fts-" });
  return {
    dir,
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function assertCandidatesCoverMatches(fullTextSearch: boolean): void {
  using tmp = makeTempDir();
  const result = BehaviorIndex.open(behaviorIndexPath(tmp.dir), {
    fullTextSearch,
  });
  assert(result.status === "open");
  using index = result.index;
  assertEquals(index.textMatch, fullTextSearch ? "fts5" : "plain");

  fc.assert(
    fc.property(caseArbitrary, ([summaries, queries]) => {
      // fresh folders per case, so no case reads an earlier one's rows; two
      // workspaces, so one FTS5 match must serve both
      const workspaces = [
        { name: "ws", folder: crypto.randomUUID() },
        { name: "other", folder: crypto.randomUUID() },
      ];
      workspaces.forEach((workspace, w) => {
        const write = index.upsert(
          workspace.folder,
          summaries.flatMap((summary, i) =>
            i % 2 === w
              ? [{
                definitionFile: `def-${i}.yaml`,
                fingerprint: { mtimeMs: i, size: i },
                summary,
              }]
              : []
          ),
        );
        assertEquals(write, { written: true });
      });
      const all = new Map(workspaces.map((w) => [w.folder, index.rowsFor(w)]));
      assertEquals(
        [...all.values()].reduce((n, rows) => n + rows.size, 0),
        summaries.length,
      );

      for (const query of queries) {
        const candidates = index.candidatesFor(workspaces, query);
        assert(candidates !== undefined, JSON.stringify(query));
        for (const [folder, rows] of all) {
          const found = candidates.get(folder);
          assert(found !== undefined, folder);
          for (const [file, row] of rows) {
            if (matchBehavior(query, row.summary)) {
              assert(
                found.has(file),
                `${file} missing for ${JSON.stringify(query)}: ${
                  JSON.stringify(row.summary)
                }`,
              );
            }
          }
          const kept = [...found]
            .filter(([, row]) => matchBehavior(query, row.summary))
            .map(([file]) => file).sort();
          const live = [...rows]
            .filter(([, row]) => matchBehavior(query, row.summary))
            .map(([file]) => file).sort();
          assertEquals(kept, live);
        }
      }
    }),
    { numRuns: 300 },
  );
}

Deno.test("BehaviorIndex.candidatesFor: includes every row matchBehavior accepts", () => {
  assertCandidatesCoverMatches(true);
});

Deno.test("BehaviorIndex.candidatesFor: includes every row matchBehavior accepts without FTS5", () => {
  assertCandidatesCoverMatches(false);
});
