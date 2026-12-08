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
import { join } from "@std/path";
import fc from "fast-check";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  DefinitionScanSource,
  liveFileReader,
  liveWorkflowReader,
  scanWorkspace,
} from "./definition_scan_source.ts";

type Content = "valid" | "broken" | "empty" | "other";

interface TreeFile {
  readonly segments: readonly string[];
  readonly name: string;
  readonly content: Content;
}

const fileArb: fc.Arbitrary<TreeFile> = fc.record({
  segments: fc.array(fc.constantFrom("d0", "d1", "d2"), { maxLength: 4 }),
  name: fc.constantFrom("f0", "f1", "f2", "f3"),
  content: fc.constantFrom<Content>("valid", "broken", "empty", "other"),
});

const treeArb = fc.uniqueArray(fileArb, {
  maxLength: 12,
  selector: (f) => [...f.segments, f.name].join("/"),
});

function fileName(file: TreeFile): string {
  return file.content === "other" ? `${file.name}.txt` : `${file.name}.yaml`;
}

function fileText(file: TreeFile): string {
  switch (file.content) {
    case "valid":
      return `id: ${crypto.randomUUID()}\nname: n\nversion: 1\n`;
    case "broken":
      return "a: b: [";
    case "empty":
      return "";
    case "other":
      return "not a definition";
  }
}

/** every folder and file the walk would list, keyed by path */
function entryCount(tree: readonly TreeFile[]): number {
  const entries = new Set<string>();
  for (const file of tree) {
    for (let i = 1; i <= file.segments.length; i++) {
      entries.add(file.segments.slice(0, i).join("/") + "/");
    }
    entries.add([...file.segments, fileName(file)].join("/"));
  }
  return entries.size;
}

Deno.test("DefinitionScanSource: a workspace under every limit returns each valid file once; over any limit it is skipped whole", async () => {
  await fc.assert(
    fc.asyncProperty(
      treeArb,
      fc.integer({ min: 1, max: 4 }),
      fc.integer({ min: 1, max: 10 }),
      fc.integer({ min: 1, max: 30 }),
      async (tree, maxDepth, maxFiles, maxEntries) => {
        const dir = await Deno.makeTempDir();
        try {
          await Deno.writeTextFile(join(dir, ".swamp.yaml"), "a: 1\n");
          await Deno.mkdir(join(dir, "models"));
          for (const file of tree) {
            const folder = join(dir, "models", ...file.segments);
            await Deno.mkdir(folder, { recursive: true });
            await Deno.writeTextFile(
              join(folder, fileName(file)),
              fileText(file),
            );
          }

          const result = await new DefinitionScanSource({
            maxDepth,
            maxFiles,
            maxEntries,
            maxFileBytes: 1024,
            maxTotalBytes: 1024 * 1024,
          }).summaries({ name: "w", folder: dir });

          const crossed = [
            ...(Math.max(0, ...tree.map((f) => f.segments.length)) > maxDepth
              ? ["depth"]
              : []),
            ...(tree.filter((f) => f.content !== "other").length > maxFiles
              ? ["files"]
              : []),
            ...(entryCount(tree) > maxEntries ? ["entries"] : []),
          ];
          if (crossed.length > 0) {
            assert(result.kind === "skipped");
            assertEquals(result.reason, "too_large");
            assert(crossed.includes(result.limit!.name));
            return;
          }
          assert(result.kind === "scanned");
          // with no declared type, a file directly in models/ has no type
          const typed = (f: TreeFile) => f.segments.length > 0;
          assertEquals(
            result.summaries.length,
            tree.filter((f) => f.content === "valid" && typed(f)).length,
          );
          assertEquals(
            result.brokenFiles,
            tree.filter((f) =>
              f.content === "broken" || (f.content === "valid" && !typed(f))
            ).length,
          );
        } finally {
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    { numRuns: 150 },
  );
});

interface WorkflowFile {
  readonly name: string;
  readonly primary: boolean;
  readonly content: Exclude<Content, "other">;
}

const workflowFilesArb = fc.uniqueArray(
  fc.record({
    name: fc.constantFrom("w0", "w1", "w2", "w3"),
    primary: fc.boolean(),
    content: fc.constantFrom<WorkflowFile["content"]>(
      "valid",
      "broken",
      "empty",
    ),
  }),
  { maxLength: 6, selector: (f) => `${f.primary}/${f.name}` },
);

function workflowText(content: WorkflowFile["content"]): string {
  switch (content) {
    case "valid":
      return `id: ${crypto.randomUUID()}\nname: n\nversion: 1\njobs:\n  - name: j\n    steps:\n      - name: s\n        task:\n          type: workflow\n          workflowIdOrName: child\n`;
    case "broken":
      return "a: b: [";
    case "empty":
      return "";
  }
}

Deno.test("scanWorkspace: asking for workflows too never changes the behaviors found, and the limits count both kinds", async () => {
  await fc.assert(
    fc.asyncProperty(
      treeArb,
      workflowFilesArb,
      fc.integer({ min: 1, max: 14 }),
      fc.integer({ min: 1, max: 40 }),
      async (tree, workflowFiles, maxFiles, maxEntries) => {
        const dir = await Deno.makeTempDir();
        try {
          await Deno.writeTextFile(join(dir, ".swamp.yaml"), "a: 1\n");
          await Deno.mkdir(join(dir, "models"));
          await Deno.mkdir(join(dir, "workflows"));
          for (const file of tree) {
            const folder = join(dir, "models", ...file.segments);
            await Deno.mkdir(folder, { recursive: true });
            await Deno.writeTextFile(
              join(folder, fileName(file)),
              fileText(file),
            );
          }
          for (const file of workflowFiles) {
            const name = file.primary
              ? `workflow-${file.name}.yaml`
              : `${file.name}.yaml`;
            await Deno.writeTextFile(
              join(dir, "workflows", name),
              workflowText(file.content),
            );
          }
          const limits = {
            ...DEFAULT_DEFINITION_SCAN_LIMITS,
            maxFiles,
            maxEntries,
          };
          const workspace = { name: "w", folder: dir };
          const behaviorsOnly = await new DefinitionScanSource(limits)
            .summaries(workspace);
          const both = await scanWorkspace(
            workspace,
            limits,
            (scanned) => liveFileReader(scanned, limits.maxFileBytes),
            undefined,
            {
              workflowReaderFor: (scanned) =>
                liveWorkflowReader(scanned, limits.maxFileBytes),
            },
          );

          const primary = workflowFiles.filter((f) => f.primary);
          const files = tree.filter((f) => f.content !== "other").length +
            primary.length;
          const entries = entryCount(tree) + workflowFiles.length;
          if (
            behaviorsOnly.kind === "skipped" || files > maxFiles ||
            entries > maxEntries
          ) {
            assert(both.result.kind === "skipped");
            assertEquals(both.workflows, both.result);
            return;
          }
          assertEquals(both.result, behaviorsOnly);
          assert(both.workflows?.kind === "scanned");
          assertEquals(
            both.workflows.summaries.length,
            primary.filter((f) => f.content === "valid").length,
          );
          assertEquals(
            both.workflows.brokenFiles,
            primary.filter((f) => f.content === "broken").length,
          );
        } finally {
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});
