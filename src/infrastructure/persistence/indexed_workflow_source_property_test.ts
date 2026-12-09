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
import { dirname, join } from "@std/path";
import fc from "fast-check";
import {
  parseWorkflowQuery,
  type WorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createCrossWorkspaceWorkflowSearchDeps,
  crossWorkspaceWorkflowSearch,
  type CrossWorkspaceWorkflowSearchData,
  type CrossWorkspaceWorkflowSearchDeps,
} from "../../libswamp/workspace/cross_workspace_workflow_search.ts";
import { behaviorIndexPath } from "./behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
} from "./definition_scan_source.ts";
import { IndexedWorkflowSource } from "./indexed_workflow_source.ts";
import { WorkflowScanSource } from "./workflow_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "./workspace_registry_file_repository.ts";

const ctx = createLibSwampContext();

const WORDS = [
  "deploy",
  "Backup",
  "PROD",
  "aws",
  "a",
  "ab",
  "İn",
  "café",
  "ß",
  'say "hi"',
  "NEAR",
  "OR",
  "*",
  "x:y",
];
const FILES = ["w0", "w1", "w2", "w3"];
const REFERENCES = ["db", "Web", "@swamp/aws/s3", "@swamp/aws/ec2", "child"];

type Content =
  | {
    readonly kind: "valid";
    readonly name: string;
    readonly description?: string;
    readonly tag?: readonly [string, string];
    readonly calls: string;
    readonly via: "model" | "type" | "workflow";
  }
  | { readonly kind: "broken" }
  | { readonly kind: "empty" }
  /** parses as YAML, but an extension workflow needs a top-level jobs key */
  | { readonly kind: "rows" };

const contentArb: fc.Arbitrary<Content> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("valid" as const),
      name: fc.constantFrom(...WORDS),
      description: fc.option(fc.constantFrom(...WORDS), { nil: undefined }),
      tag: fc.option(
        fc.tuple(fc.constantFrom("env", "team"), fc.constantFrom(...WORDS)),
        { nil: undefined },
      ),
      calls: fc.constantFrom(...REFERENCES),
      via: fc.constantFrom(
        "model" as const,
        "type" as const,
        "workflow" as const,
      ),
    }, { requiredKeys: ["kind", "name", "calls", "via"] }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "broken" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "empty" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "rows" as const }) },
);

interface FileSpec {
  readonly workspace: 0 | 1;
  /** flows is the marker's workflowsDir, read as extension workflows */
  readonly folder: "workflows" | "flows";
  readonly file: string;
}

const fileSpecArb: fc.Arbitrary<FileSpec> = fc.record({
  workspace: fc.constantFrom(0 as const, 1 as const),
  folder: fc.constantFrom("workflows" as const, "flows" as const),
  file: fc.constantFrom(...FILES),
});

type Mutation =
  | { readonly op: "write"; readonly at: FileSpec; readonly content: Content }
  | { readonly op: "delete"; readonly at: FileSpec };

const mutationArb: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({
    op: fc.constant("write" as const),
    at: fileSpecArb,
    content: contentArb,
  }),
  fc.record({ op: fc.constant("delete" as const), at: fileSpecArb }),
);

const termArb = fc.oneof(
  fc.constantFrom(...WORDS),
  fc.constantFrom("ep", "ack", "rod", "AWS", "afé", '"', "NEAR(a b)"),
);

const quoted = (t: string) =>
  `"${t.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const queryArb: fc.Arbitrary<WorkflowQuery> = fc.tuple(
  fc.array(termArb, { maxLength: 3 }),
  fc.option(
    fc.constantFrom(
      "uses:db",
      "uses:WEB",
      "uses:@swamp/aws",
      "uses:@swamp::aws::s3",
      "uses:child",
    ),
    { nil: undefined, freq: 1 },
  ),
  fc.option(fc.constantFrom("tag:env", "tag:team=deploy"), {
    nil: undefined,
    freq: 1,
  }),
  fc.option(fc.constantFrom("workspace:w0", "workspace:w1"), {
    nil: undefined,
    freq: 1,
  }),
).map(([terms, uses, tag, workspace]) =>
  parseWorkflowQuery(
    [
      ...terms.map(quoted),
      ...[uses, tag, workspace].filter((f) => f !== undefined),
    ].join(" "),
  )
);

function taskYaml(content: Content & { kind: "valid" }): string {
  const ref = JSON.stringify(content.calls);
  switch (content.via) {
    case "model":
      return `type: model_method\n          modelIdOrName: ${ref}\n          methodName: get`;
    case "type":
      return `type: model_method\n          modelType: ${ref}\n          modelName: m\n          methodName: get`;
    case "workflow":
      return `type: workflow\n          workflowIdOrName: ${ref}`;
  }
}

function yamlText(content: Content): string {
  switch (content.kind) {
    case "broken":
      return "name: [unclosed\n";
    case "empty":
      return "";
    case "rows":
      return "rows: [1, 2]\n";
    case "valid":
      return [
        `id: ${crypto.randomUUID()}`,
        `name: ${JSON.stringify(content.name)}`,
        "version: 1",
        ...(content.description !== undefined
          ? [`description: ${JSON.stringify(content.description)}`]
          : []),
        ...(content.tag !== undefined
          ? [`tags:\n  ${content.tag[0]}: ${JSON.stringify(content.tag[1])}`]
          : []),
        "jobs:",
        "  - name: main",
        "    steps:",
        "      - name: s",
        "        task:",
        `          ${taskYaml(content)}`,
        "",
      ].join("\n");
  }
}

function pathOf(repos: readonly string[], at: FileSpec): string {
  return at.folder === "workflows"
    ? join(repos[at.workspace], "workflows", `workflow-${at.file}.yaml`)
    : join(repos[at.workspace], "flows", `${at.file}.yaml`);
}

// the settled clock turns off the racy-stat window, so each write gets its own mtime
let writes = 0;
const MTIME_BASE_MS = Date.now() - 1_000_000_000;

async function apply(
  repos: readonly string[],
  mutation: Mutation,
): Promise<void> {
  const path = pathOf(repos, mutation.at);
  if (mutation.op === "delete") {
    await Deno.remove(path).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    return;
  }
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, yamlText(mutation.content));
  const mtime = new Date(MTIME_BASE_MS + (writes++) * 1000);
  await Deno.utime(path, mtime, mtime);
}

async function searchData(
  deps: CrossWorkspaceWorkflowSearchDeps,
  query: WorkflowQuery,
): Promise<CrossWorkspaceWorkflowSearchData> {
  let data: CrossWorkspaceWorkflowSearchData | undefined;
  for await (
    const event of crossWorkspaceWorkflowSearch(ctx, deps, {
      query,
      workspaces: "all",
    })
  ) {
    if (event.kind === "completed") data = event.data;
    if (event.kind === "error") throw new Error(JSON.stringify(event));
  }
  if (data === undefined) throw new Error("no completed event");
  return data;
}

Deno.test("IndexedWorkflowSource: a search through the index returns what a live scan returns, cold and warm, across edits", async () => {
  // guards the generators: a property over results that are always empty proves nothing
  let matched = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(mutationArb, { minLength: 1, maxLength: 10 }),
      fc.array(fc.array(mutationArb, { maxLength: 3 }), { maxLength: 3 }),
      fc.array(queryArb, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      fc.record({
        maxFiles: fc.integer({ min: 2, max: 8 }),
        maxTotalBytes: fc.integer({ min: 200, max: 3_000 }),
      }),
      async (initial, rounds, queries, fullTextSearch, limitOverrides) => {
        const dir = await Deno.realPath(await Deno.makeTempDir());
        try {
          const configDir = join(dir, "config");
          const dataDir = join(dir, "data");
          const repos = [join(dir, "w0"), join(dir, "w1")];
          const registry = new WorkspaceRegistryFileRepository(configDir);
          await registry.update((r) => {
            repos.forEach((path, i) =>
              r.register({
                name: `w${i}`,
                path,
                createdAt: "2026-12-08T10:00:00.000Z",
                origin: "imported",
              })
            );
          });
          for (const repo of repos) {
            await Deno.mkdir(join(repo, "workflows"), { recursive: true });
            await Deno.writeTextFile(
              join(repo, ".swamp.yaml"),
              "swampVersion: '1'\nworkflowsDir: flows\n",
            );
          }
          for (const mutation of initial) await apply(repos, mutation);

          const limits: DefinitionScanLimits = {
            ...DEFAULT_DEFINITION_SCAN_LIMITS,
            ...limitOverrides,
          };
          using base = createCrossWorkspaceWorkflowSearchDeps({
            configDir,
            dataDir,
            limits,
          });
          const liveDeps: CrossWorkspaceWorkflowSearchDeps = {
            registryAccess: base.registryAccess,
            concurrency: base.concurrency,
            scanTimeoutMs: base.scanTimeoutMs,
            source: new WorkflowScanSource(limits),
          };
          using indexed = new IndexedWorkflowSource({
            indexPath: behaviorIndexPath(dataDir),
            limits,
            index: { fullTextSearch },
            now: () => Date.now() + 60_000,
          });
          const indexedDeps: CrossWorkspaceWorkflowSearchDeps = {
            ...liveDeps,
            source: indexed,
            forgetUnregistered: (registered) =>
              indexed.forgetUnregistered(registered),
          };

          for (const round of [[], ...rounds]) {
            for (const mutation of round) await apply(repos, mutation);
            for (const query of queries) {
              const expected = await searchData(liveDeps, query);
              matched += expected.results.length;
              assertEquals(await searchData(indexedDeps, query), expected);
              assertEquals(await searchData(indexedDeps, query), expected);
            }
          }
        } finally {
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    { numRuns: 60 },
  );
  assert(matched > 0, "no generated query matched a workflow");
});
