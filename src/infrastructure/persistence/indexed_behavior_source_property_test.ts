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
import { dirname, join } from "@std/path";
import fc from "fast-check";
import {
  type BehaviorQuery,
  parseBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchData,
  type CrossWorkspaceSearchDeps,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import { behaviorIndexPath } from "./behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
} from "./definition_scan_source.ts";
import { IndexedBehaviorSource } from "./indexed_behavior_source.ts";
import { WorkspaceRegistryFileRepository } from "./workspace_registry_file_repository.ts";

const ctx = createLibSwampContext();

const WORDS = [
  "web",
  "Server",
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
const FILES = ["f0", "f1", "f2", "f3"];
const FOLDERS = [["command", "shell"], ["aws", "ec2"]];

type Content =
  | {
    readonly kind: "valid";
    readonly name: string;
    readonly description?: string;
    readonly tag?: readonly [string, string];
  }
  | { readonly kind: "broken" }
  | { readonly kind: "empty" };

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
    }, { requiredKeys: ["kind", "name"] }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "broken" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "empty" as const }) },
);

interface FileSpec {
  readonly workspace: 0 | 1;
  readonly folder: 0 | 1;
  readonly file: string;
}

const fileSpecArb: fc.Arbitrary<FileSpec> = fc.record({
  workspace: fc.constantFrom(0 as const, 1 as const),
  folder: fc.constantFrom(0 as const, 1 as const),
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
  fc.constantFrom("we", "erv", "rod", "AWS", "afé", '"', "NEAR(a b)"),
);

const queryArb: fc.Arbitrary<BehaviorQuery> = fc.tuple(
  fc.array(termArb, { maxLength: 3 }),
  fc.option(fc.constantFrom("type:aws", "type:command/shell"), {
    nil: undefined,
  }),
  fc.option(fc.constantFrom("tag:env", "tag:team=web"), { nil: undefined }),
  fc.option(fc.constantFrom("workspace:w0", "workspace:w1"), {
    nil: undefined,
  }),
).map(([terms, type, tag, workspace]) =>
  parseBehaviorQuery(
    [
      ...terms.map((t) =>
        `"${t.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
      ),
      ...[type, tag, workspace].filter((f) => f !== undefined),
    ].join(" "),
  )
);

function yamlText(content: Content): string {
  switch (content.kind) {
    case "broken":
      return "name: [unclosed\n";
    case "empty":
      return "";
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
        "",
      ].join("\n");
  }
}

function pathOf(repos: readonly string[], at: FileSpec): string {
  return join(
    repos[at.workspace],
    "models",
    ...FOLDERS[at.folder],
    `${at.file}.yaml`,
  );
}

// in-place writes can land in one millisecond at one size, which only the
// racy-stat window guards; the tests turn that window off with their clock,
// so each write gets a distinct mtime instead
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
  deps: CrossWorkspaceSearchDeps,
  query: BehaviorQuery,
): Promise<CrossWorkspaceSearchData> {
  let data: CrossWorkspaceSearchData | undefined;
  for await (
    const event of crossWorkspaceBehaviorSearch(ctx, deps, {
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

Deno.test("IndexedBehaviorSource: a search through the index returns what a live scan returns, cold and warm, across edits", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(mutationArb, { minLength: 1, maxLength: 10 }),
      fc.array(fc.array(mutationArb, { maxLength: 3 }), { maxLength: 3 }),
      fc.array(queryArb, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      fc.record({
        maxFiles: fc.integer({ min: 2, max: 16 }),
        maxTotalBytes: fc.integer({ min: 100, max: 2_000 }),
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
                createdAt: "2026-10-14T10:00:00.000Z",
                origin: "imported",
              })
            );
          });
          for (const repo of repos) {
            await Deno.mkdir(join(repo, "models"), { recursive: true });
            await Deno.writeTextFile(
              join(repo, ".swamp.yaml"),
              "swampVersion: '1'\n",
            );
          }
          for (const mutation of initial) await apply(repos, mutation);

          const limits: DefinitionScanLimits = {
            ...DEFAULT_DEFINITION_SCAN_LIMITS,
            ...limitOverrides,
          };
          using base = createCrossWorkspaceSearchDeps({
            configDir,
            dataDir,
            limits,
          });
          const liveDeps: CrossWorkspaceSearchDeps = {
            registryAccess: base.registryAccess,
            concurrency: base.concurrency,
            scanTimeoutMs: base.scanTimeoutMs,
            source: new DefinitionScanSource(limits),
          };
          using indexed = new IndexedBehaviorSource({
            indexPath: behaviorIndexPath(dataDir),
            scan: new DefinitionScanSource(limits),
            index: { fullTextSearch },
            now: () => Date.now() + 60_000,
          });
          const indexedDeps: CrossWorkspaceSearchDeps = {
            ...liveDeps,
            source: indexed,
            forgetUnregistered: (registered) =>
              indexed.forgetUnregistered(registered),
          };

          for (const round of [[], ...rounds]) {
            for (const mutation of round) await apply(repos, mutation);
            for (const query of queries) {
              const expected = await searchData(liveDeps, query);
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
});
