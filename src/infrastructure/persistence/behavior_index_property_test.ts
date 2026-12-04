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
import {
  type BehaviorSummary,
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import { BehaviorIndex, behaviorIndexPath } from "./behavior_index.ts";
import {
  fingerprintMatches,
  type RecordFingerprint,
} from "./workflow_run_index.ts";

// binary units include lone surrogates, which only survive SQLite as JSON escapes
const text = fc.string({ unit: "binary", maxLength: 12 });
const tagKey = fc.oneof(
  text,
  fc.constantFrom("__proto__", "constructor", "toString"),
);

const summaryArbitrary: fc.Arbitrary<BehaviorSummary> = fc
  .record({
    workspace: fc.record({ name: text, folder: text }),
    id: text,
    name: text,
    type: text,
    typeVersion: fc.string({ maxLength: 4 }),
    description: fc.string({ unit: "binary", maxLength: 40 }),
    tags: fc.array(fc.tuple(tagKey, text), { maxLength: 4 })
      .map((entries) => Object.fromEntries(entries)),
    methods: fc.array(text, { maxLength: 4 }),
    methodOverrides: fc.array(text, { maxLength: 4 }),
  }, {
    requiredKeys: ["id", "name", "type", "tags", "methodOverrides"],
  })
  .map(createBehaviorSummary);

const fingerprintArbitrary: fc.Arbitrary<RecordFingerprint> = fc.record({
  mtimeMs: fc.integer({ min: 0, max: 2 ** 47 }),
  size: fc.nat(),
  ctimeMs: fc.integer({ min: 0, max: 2 ** 47 }),
  ino: fc.nat(),
}, { requiredKeys: ["mtimeMs", "size"] });

const filesArbitrary = fc.uniqueArray(
  fc.tuple(text, fingerprintArbitrary, summaryArbitrary),
  { minLength: 1, maxLength: 4, selector: ([file]) => file },
);

function makeTempDir(): Disposable & { dir: string } {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-behavior-index-prop-" });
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

function withWorkspace(
  summary: BehaviorSummary,
  workspace: BehaviorWorkspace,
): BehaviorSummary {
  return createBehaviorSummary({ ...summary, workspace });
}

Deno.test("BehaviorIndex: a summary and fingerprint read back as written, and across a reopen", () => {
  using tmp = makeTempDir();
  const path = behaviorIndexPath(tmp.dir);
  const written: {
    workspace: BehaviorWorkspace;
    files: [string, RecordFingerprint, BehaviorSummary][];
  }[] = [];
  {
    const result = BehaviorIndex.open(path);
    assert(result.status === "open");
    using index = result.index;

    fc.assert(
      fc.property(text, filesArbitrary, (name, files) => {
        // a fresh folder per case, so no case reads an earlier one's rows
        const workspace = { name, folder: crypto.randomUUID() };
        const write = index.upsert(
          workspace.folder,
          files.map(([definitionFile, fingerprint, summary]) => ({
            definitionFile,
            fingerprint,
            summary,
          })),
        );
        assertEquals(write, { written: true });

        const rows = index.rowsFor(workspace);
        assertEquals(rows.size, files.length);
        for (const [file, fingerprint, summary] of files) {
          const row = rows.get(file);
          assert(row !== undefined);
          assertEquals(row.summary, withWorkspace(summary, workspace));
          assert(fingerprintMatches(row.fingerprint, fingerprint));
        }
        written.push({ workspace, files });
      }),
      { numRuns: 100 },
    );
    index.close();

    const reopened = BehaviorIndex.open(path);
    assert(reopened.status === "open");
    using again = reopened.index;
    for (const { workspace, files } of written) {
      const rows = again.rowsFor(workspace);
      for (const [file, fingerprint, summary] of files) {
        const row = rows.get(file);
        assert(row !== undefined);
        assertEquals(row.summary, withWorkspace(summary, workspace));
        assert(fingerprintMatches(row.fingerprint, fingerprint));
      }
    }
  }
});
