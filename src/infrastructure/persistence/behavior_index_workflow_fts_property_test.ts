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
import { matchWorkflow } from "../../domain/workflows/workflow_match.ts";
import {
  parseWorkflowQuery,
  type WorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowSummary,
} from "../../domain/workflows/workflow_summary.ts";
import { BehaviorIndex, behaviorIndexPath } from "./behavior_index.ts";
import { MAX_INDEXED_USES } from "./behavior_index_text.ts";

// characters whose case folding differs between SQLite and toLowerCase, that
// SQLite text or LIKE treats specially, or that sit at a type separator or
// at the bound of the type range
const RISKY = [
  "İ",
  "K",
  "ſ",
  "ß",
  "Σ",
  "\u0000",
  "\uD800",
  "\uDC00",
  '"',
  "%",
  "_",
  "*",
  ":",
  "::",
  ".",
  "/",
  "0",
  " ",
];

const FTS_SYNTAX = [
  "OR",
  "AND",
  "NEAR",
  "NEAR(a b)",
  "*",
  "^",
  '"',
  "id",
  "description",
  "workflow_text",
  "name:web",
];

const fieldText = fc.array(
  fc.oneof(
    { weight: 4, arbitrary: fc.string({ unit: "binary", maxLength: 6 }) },
    { weight: 4, arbitrary: fc.constantFrom("deploy", "Web", "PROD", "aws") },
    { weight: 2, arbitrary: fc.constantFrom(...RISKY) },
  ),
  { maxLength: 8 },
).map((parts) => parts.join(""));

const nonEmptyField = fieldText.map((t) => (t.length > 0 ? t : "x"));

const segment = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.constantFrom("@swamp", "aws", "AWS", "s3", "ec2"),
  },
  { weight: 2, arbitrary: fieldText },
);
const typeText = fc.array(segment, { minLength: 1, maxLength: 4 }).map((
  parts,
) => parts.join("/"));

const summaryArbitrary: fc.Arbitrary<WorkflowSummary> = fc.record({
  id: nonEmptyField,
  name: nonEmptyField,
  description: fc.option(fieldText, { nil: undefined }),
  tags: fc.array(fc.tuple(fc.string({ maxLength: 4 }), fieldText), {
    maxLength: 3,
  }).map((entries) => Object.fromEntries(entries)),
  definitions: fc.array(nonEmptyField, { maxLength: 3 }),
  types: fc.array(typeText, { maxLength: 3 }),
  workflows: fc.array(nonEmptyField, { maxLength: 2 }),
}).map((props) =>
  createWorkflowSummary({
    id: props.id,
    name: props.name,
    ...(props.description !== undefined
      ? { description: props.description }
      : {}),
    tags: props.tags,
    references: {
      definitions: props.definitions,
      types: props.types,
      workflows: props.workflows,
    },
  })
);

function fieldsOf(summary: WorkflowSummary): string[] {
  return [
    summary.id,
    summary.name,
    summary.description ?? "",
    ...Object.values(summary.tags),
  ];
}

function referencesOf(summary: WorkflowSummary): string[] {
  const { definitions, types, workflows } = summary.references;
  return [...definitions, ...types, ...workflows];
}

function randomCase(text: string, flips: readonly boolean[]): string {
  return [...text].map((ch, i) =>
    /[a-z]/i.test(ch)
      ? (flips[i % flips.length] ? ch.toUpperCase() : ch.toLowerCase())
      : ch
  ).join("");
}

function termArbitrary(summaries: readonly WorkflowSummary[]) {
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
  return fc.oneof(
    { weight: 4, arbitrary: substring },
    { weight: 2, arbitrary: fc.constantFrom(...FTS_SYNTAX) },
    { weight: 1, arbitrary: fc.string({ unit: "binary", minLength: 1 }) },
    { weight: 1, arbitrary: fc.constantFrom("a", "ab", "İn", "café", "ß") },
  );
}

// a whole reference, a type cut at a segment boundary or mid-segment, or
// rewritten with the separators type: normalization accepts
function usesArbitrary(summaries: readonly WorkflowSummary[]) {
  const references = summaries.flatMap(referencesOf).filter((r) =>
    r.length > 0
  );
  const variant = references.length === 0 ? fc.constant("db") : fc.tuple(
    fc.constantFrom(...references),
    fc.nat(),
    fc.constantFrom("whole", "segments", "cut", "colons", "dots"),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
  ).map(([reference, n, how, flips]) => {
    const parts = reference.split("/");
    const text = how === "segments"
      ? parts.slice(0, 1 + (n % parts.length)).join("/")
      : how === "cut"
      ? reference.slice(0, 1 + (n % reference.length))
      : how === "colons"
      ? parts.join("::")
      : how === "dots"
      ? parts.join(".")
      : reference;
    return randomCase(text, flips);
  }).filter((t) => t.length > 0);
  return fc.oneof(
    { weight: 6, arbitrary: variant },
    { weight: 1, arbitrary: fc.string({ unit: "binary", minLength: 1 }) },
    { weight: 1, arbitrary: fc.constantFrom("%", "_", "/", "::", "@swamp/") },
  );
}

function queryArbitrary(
  summaries: readonly WorkflowSummary[],
): fc.Arbitrary<WorkflowQuery> {
  const term = termArbitrary(summaries);
  const uses = usesArbitrary(summaries);
  const direct = fc.record({
    terms: fc.array(term, { maxLength: 4 }),
    uses: fc.oneof(
      { weight: 4, arbitrary: fc.array(uses, { maxLength: 3 }) },
      // past the cap, so the uses: left to matchWorkflow are exercised
      {
        weight: 1,
        arbitrary: fc.array(uses, {
          minLength: MAX_INDEXED_USES + 1,
          maxLength: MAX_INDEXED_USES + 4,
        }),
      },
    ),
  }).map(({ terms, uses }) => ({ terms, uses, tags: [], workspaces: [] }));
  const parsed = fc.tuple(
    fc.array(term, { maxLength: 3 }),
    fc.array(uses, { maxLength: 2 }),
  ).map(([terms, uses]) =>
    parseWorkflowQuery(
      [...terms, ...uses.map((u) => `uses:${u}`)].join(" "),
    )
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
  const dir = Deno.makeTempDirSync({ prefix: "swamp-workflow-index-fts-" });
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
  let matched = 0;

  fc.assert(
    fc.property(caseArbitrary, ([summaries, queries]) => {
      // fresh folders per case, so no case reads an earlier one's rows; two
      // workspaces, so one statement must serve both
      const workspaces = [
        { name: "ws", folder: crypto.randomUUID() },
        { name: "other", folder: crypto.randomUUID() },
      ];
      workspaces.forEach((workspace, w) => {
        const write = index.upsertWorkflows(
          workspace.folder,
          summaries.flatMap((summary, i) =>
            i % 2 === w
              ? [{
                workflowFile: `workflow-${i}.yaml`,
                fingerprint: { mtimeMs: i, size: i },
                summary,
                requireJobs: i % 3 === 0,
              }]
              : []
          ),
        );
        assertEquals(write, { written: true });
      });
      const all = new Map(
        workspaces.map((w) => [w.folder, index.workflowRowsFor(w)]),
      );
      assertEquals(
        [...all.values()].reduce((n, rows) => n + rows.size, 0),
        summaries.length,
      );

      for (const query of queries) {
        const candidates = index.workflowCandidatesFor(workspaces, query);
        assert(candidates !== undefined, JSON.stringify(query));
        for (const [folder, rows] of all) {
          const found = candidates.get(folder);
          assert(found !== undefined, folder);
          for (const [file, row] of rows) {
            if (!matchWorkflow(query, row.summary)) continue;
            matched++;
            assert(
              found.has(file),
              `${file} missing for ${JSON.stringify(query)}: ${
                JSON.stringify(row.summary)
              }`,
            );
          }
          const kept = [...found]
            .filter(([, row]) => matchWorkflow(query, row.summary))
            .map(([file]) => file).sort();
          const live = [...rows]
            .filter(([, row]) => matchWorkflow(query, row.summary))
            .map(([file]) => file).sort();
          assertEquals(kept, live);
        }
      }
    }),
    { numRuns: 300 },
  );
  // guards the generators: a property over results that are always empty proves nothing
  assert(matched > 0, "no generated query matched a workflow");
}

Deno.test("BehaviorIndex.workflowCandidatesFor: includes every row matchWorkflow accepts", () => {
  assertCandidatesCoverMatches(true);
});

Deno.test("BehaviorIndex.workflowCandidatesFor: includes every row matchWorkflow accepts without FTS5", () => {
  assertCandidatesCoverMatches(false);
});
