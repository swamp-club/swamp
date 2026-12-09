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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
} from "../../domain/models/workspace_behavior_source.ts";
import {
  emptyWorkflowQuery,
  parseWorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowReferences,
} from "../../domain/workflows/workflow_summary.ts";
import type {
  WorkspaceWorkflows,
  WorkspaceWorkflowSource,
} from "../../domain/workflows/workspace_workflow_source.ts";
import {
  type WorkspaceEntry,
  WorkspaceRegistry,
  type WorkspaceRegistryRepository,
} from "../../domain/workspace/workspace_registry.ts";
import { createLibSwampContext } from "../context.ts";
import {
  crossWorkspaceWorkflowSearch,
  type CrossWorkspaceWorkflowSearchDeps,
  type CrossWorkspaceWorkflowSearchEvent,
  type CrossWorkspaceWorkflowSearchInput,
} from "./cross_workspace_workflow_search.ts";

const ctx = createLibSwampContext();

function entry(name: string, extra: Partial<WorkspaceEntry> = {}) {
  return {
    name,
    path: `/workspaces/${name}`,
    createdAt: "2026-10-14T10:00:00.000Z",
    ...extra,
  };
}

class FakeRegistry implements WorkspaceRegistryRepository {
  updates = 0;
  constructor(private readonly entries: WorkspaceEntry[] | Error) {}
  load(): Promise<WorkspaceRegistry | null> {
    if (this.entries instanceof Error) return Promise.reject(this.entries);
    return Promise.resolve(WorkspaceRegistry.fromEntries(this.entries));
  }
  update<T>(): Promise<T> {
    this.updates++;
    return Promise.reject(new Error("a search never writes the registry"));
  }
}

function workflow(
  workspace: BehaviorWorkspace,
  name: string,
  extra: {
    tags?: Record<string, string>;
    references?: Partial<WorkflowReferences>;
  } = {},
) {
  return createWorkflowSummary({
    workspace,
    id: `${workspace.name}-${name}`,
    name,
    jobCount: 1,
    stepCount: 1,
    ...extra,
  });
}

class FakeSource implements WorkspaceWorkflowSource {
  readonly calls: string[] = [];
  constructor(
    private readonly answer: (
      workspace: BehaviorWorkspace,
    ) => Promise<WorkspaceWorkflows>,
  ) {}
  summaries(workspace: BehaviorWorkspace): Promise<WorkspaceWorkflows> {
    this.calls.push(workspace.name);
    return this.answer(workspace);
  }
}

function scannedWith(
  build: (w: BehaviorWorkspace) => ReturnType<typeof workflow>[],
  brokenFiles = 0,
) {
  return new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: build(w),
      brokenFiles,
    })
  );
}

function deps(
  registry: WorkspaceRegistryRepository,
  source: WorkspaceWorkflowSource,
  extra: Partial<CrossWorkspaceWorkflowSearchDeps> = {},
): CrossWorkspaceWorkflowSearchDeps {
  return {
    registryAccess: {
      dataDir: `/nonexistent-${crypto.randomUUID()}`,
      registry,
      now: () => new Date("2026-10-14T10:00:00.000Z"),
      repo: { isRepo: () => Promise.resolve(false) },
    },
    source,
    concurrency: 4,
    scanTimeoutMs: 10_000,
    ...extra,
  };
}

async function search(
  d: CrossWorkspaceWorkflowSearchDeps,
  input: Partial<CrossWorkspaceWorkflowSearchInput> = {},
  context = ctx,
): Promise<CrossWorkspaceWorkflowSearchEvent[]> {
  const all: CrossWorkspaceWorkflowSearchEvent[] = [];
  for await (
    const event of crossWorkspaceWorkflowSearch(context, d, {
      query: emptyWorkflowQuery,
      workspaces: "all",
      ...input,
    })
  ) all.push(event);
  return all;
}

function completedOf(events: CrossWorkspaceWorkflowSearchEvent[]) {
  const last = events.at(-1);
  if (last?.kind !== "completed") {
    throw new Error(`expected completed last, got ${JSON.stringify(events)}`);
  }
  return last.data;
}

Deno.test("crossWorkspaceWorkflowSearch: results are sorted by workspace, name and id, each with its workspace and trust", async () => {
  const registry = new FakeRegistry([
    entry("bravo"),
    entry("alpha", { trustedAt: "2026-10-14T10:00:00.000Z" }),
  ]);
  const source = scannedWith((w) => [workflow(w, "zeta"), workflow(w, "eta")]);
  const data = completedOf(await search(deps(registry, source)));
  assertEquals(
    data.results.map((r) => `${r.workspace.name}/${r.name}/${r.trusted}`),
    [
      "alpha/eta/true",
      "alpha/zeta/true",
      "bravo/eta/false",
      "bravo/zeta/false",
    ],
  );
  assertEquals(data.scanned.map((s) => s.workspace), ["alpha", "bravo"]);
  assertEquals(registry.updates, 0);
});

Deno.test("crossWorkspaceWorkflowSearch: the query filters by term, tag, uses: and workspace", async () => {
  const source = scannedWith((w) => [
    workflow(w, "deploy-web", {
      tags: { tier: "web" },
      references: { types: ["@swamp/aws/s3"], definitions: ["db"] },
    }),
    workflow(w, "deploy-api", { references: { workflows: ["child"] } }),
    workflow(w, "backup"),
  ]);
  const registry = new FakeRegistry([entry("one"), entry("two")]);
  const run = async (text: string) =>
    completedOf(
      await search(deps(registry, source), {
        query: parseWorkflowQuery(text),
      }),
    ).results.map((r) => `${r.workspace.name}/${r.name}`);

  assertEquals(await run("deploy workspace:two"), [
    "two/deploy-api",
    "two/deploy-web",
  ]);
  assertEquals(await run("tag:tier=web workspace:one"), ["one/deploy-web"]);
  assertEquals(await run("uses:@swamp/aws workspace:one"), ["one/deploy-web"]);
  assertEquals(await run("uses:DB workspace:one"), ["one/deploy-web"]);
  assertEquals(await run("uses:child workspace:one"), ["one/deploy-api"]);
  assertEquals(await run("uses:nothing"), []);
});

Deno.test("crossWorkspaceWorkflowSearch: workspace_scanned carries the broken-file and match counts", async () => {
  const source = scannedWith((w) => [workflow(w, "a"), workflow(w, "b")], 3);
  const events = await search(
    deps(new FakeRegistry([entry("one")]), source),
    { query: parseWorkflowQuery("a") },
  );
  const scannedEvent = events.find((e) => e.kind === "workspace_scanned");
  assert(scannedEvent?.kind === "workspace_scanned");
  assertEquals(scannedEvent.data, {
    workspace: "one",
    brokenFiles: 3,
    matched: 1,
  });
});

Deno.test("crossWorkspaceWorkflowSearch: skips pass through, a timeout is timed_out and a throwing source is unreadable", async () => {
  const source = new FakeSource((w) => {
    if (w.name === "managed") {
      return Promise.resolve({
        kind: "skipped",
        workspace: w,
        reason: "managed_config",
      });
    }
    if (w.name === "large") {
      return Promise.resolve({
        kind: "skipped",
        workspace: w,
        reason: "too_large",
        limit: { name: "files", value: 3 },
      });
    }
    if (w.name === "stuck") return new Promise<WorkspaceWorkflows>(() => {});
    if (w.name === "bad") return Promise.reject(new Error("boom"));
    return Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [workflow(w, "w")],
      brokenFiles: 0,
    });
  });
  const data = completedOf(
    await search(
      deps(
        new FakeRegistry(
          ["bad", "fine", "large", "managed", "stuck"].map((n) => entry(n)),
        ),
        source,
        { scanTimeoutMs: 1 },
      ),
    ),
  );
  assertEquals(data.skipped, [
    { workspace: "bad", reason: "unreadable" },
    {
      workspace: "large",
      reason: "too_large",
      limit: { name: "files", value: 3 },
    },
    { workspace: "managed", reason: "managed_config" },
    { workspace: "stuck", reason: "timed_out" },
  ]);
  assertEquals(data.results.map((r) => r.workspace.name), ["fine"]);
});

Deno.test("crossWorkspaceWorkflowSearch: unknown names are refused by name before any scan", async () => {
  const source = scannedWith(() => []);
  const events = await search(
    deps(new FakeRegistry([entry("one")]), source),
    { workspaces: ["one", "ghost"] },
  );
  assertEquals(events.length, 1);
  const [event] = events;
  assert(event.kind === "error");
  assertStringIncludes(event.error.message, '"ghost"');
  assertEquals(source.calls, []);
});

Deno.test("crossWorkspaceWorkflowSearch: a workspace no workspace: filter names is not scanned", async () => {
  const source = scannedWith((w) => [workflow(w, "w")]);
  await search(
    deps(new FakeRegistry([entry("one"), entry("two")]), source),
    { query: parseWorkflowQuery("workspace:two") },
  );
  assertEquals(source.calls, ["two"]);
});

Deno.test("crossWorkspaceWorkflowSearch: an aborted search starts no more scans and yields cancelled, not a partial list", async () => {
  const controller = new AbortController();
  const source = new FakeSource((w) => {
    controller.abort();
    return Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [workflow(w, "w")],
      brokenFiles: 0,
    });
  });
  const events = await search(
    deps(new FakeRegistry([entry("a"), entry("b")]), source, {
      concurrency: 1,
    }),
    {},
    createLibSwampContext({ signal: controller.signal }),
  );
  assertEquals(source.calls, ["a"]);
  assertEquals(events.map((e) => e.kind), ["error"]);
  const [event] = events;
  assert(event.kind === "error");
  assertEquals(event.error.code, "cancelled");
});

Deno.test("crossWorkspaceWorkflowSearch: a mistyped workspace: filter and a behavior-only filter warn", async () => {
  const source = scannedWith((w) => [workflow(w, "deploy")]);
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("alpha")]), source), {
      query: parseWorkflowQuery("workspace:alpah type:aws"),
    }),
  );
  assertEquals(data.results, []);
  assertEquals(data.warnings, [
    { code: "unknown_workspace", workspace: "alpah", suggestion: "alpha" },
    {
      code: "foreign_filter",
      term: "type:aws",
      prefix: "type:",
      understoodBy: "behavior",
    },
  ]);
});

Deno.test("crossWorkspaceWorkflowSearch: scopeQuery feeds warnings and a named skipped workspace warns", async () => {
  const source: WorkspaceWorkflowSource = {
    summaries: (w) =>
      Promise.resolve({ kind: "skipped", workspace: w, reason: "missing" }),
  };
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("gone")]), source), {
      workspaces: ["gone"],
      scopeQuery: parseWorkflowQuery("workspace:other"),
    }),
  );
  assertEquals(data.warnings.map((w) => w.code), [
    "unknown_workspace",
    "named_workspace_skipped",
  ]);
});

class FakeBehaviors implements WorkspaceBehaviorSource {
  constructor(
    private readonly answer: (
      workspace: BehaviorWorkspace,
      signal?: AbortSignal,
    ) => Promise<WorkspaceBehaviors>,
  ) {}
  summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors> {
    return this.answer(workspace, signal);
  }
}

function definitionsOf(types: Record<string, string>) {
  return new FakeBehaviors((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: Object.entries(types).map(([name, type]) =>
        createBehaviorSummary({
          workspace: w,
          id: crypto.randomUUID(),
          name,
          type,
        })
      ),
      brokenFiles: 0,
    })
  );
}

const callsWeb = scannedWith((w) => [
  workflow(w, "roll-out", { references: { definitions: ["web"] } }),
  workflow(w, "direct", { references: { types: ["@swamp/aws/s3"] } }),
]);

Deno.test("crossWorkspaceWorkflowSearch: uses:<type> matches a step that calls a definition of that type", async () => {
  const registry = new FakeRegistry([entry("one")]);
  const d = deps(registry, callsWeb, {
    behaviors: definitionsOf({ web: "@swamp/kubernetes/deployment" }),
  });
  const data = completedOf(
    await search(d, { query: parseWorkflowQuery("uses:@swamp/kubernetes") }),
  );
  assertEquals(data.results.map((r) => r.name), ["roll-out"]);
  assertEquals(data.results[0].typesFromDefinitions, [
    "@swamp/kubernetes/deployment",
  ]);
  assertEquals(data.results[0].references.types, []);
  assertEquals(data.scanned[0].unresolvedDefinitionTypes, undefined);
});

Deno.test("crossWorkspaceWorkflowSearch: definitions resolve only within their own workspace", async () => {
  const registry = new FakeRegistry([entry("one"), entry("two")]);
  const behaviors = new FakeBehaviors((w) =>
    definitionsOf(w.name === "one" ? { web: "command/shell" } : {})
      .summaries(w)
  );
  const data = completedOf(
    await search(deps(registry, callsWeb, { behaviors }), {
      query: parseWorkflowQuery("uses:command/shell"),
    }),
  );
  assertEquals(data.results.map((r) => `${r.workspace.name}/${r.name}`), [
    "one/roll-out",
  ]);
});

Deno.test("crossWorkspaceWorkflowSearch: a skipped definition read keeps direct matches and says why types were not resolved", async () => {
  const registry = new FakeRegistry([entry("one")]);
  const behaviors = new FakeBehaviors((w) =>
    Promise.resolve({
      kind: "skipped",
      workspace: w,
      reason: "too_large",
      limit: { name: "files", value: 10 },
    })
  );
  const data = completedOf(
    await search(deps(registry, callsWeb, { behaviors }), {
      query: parseWorkflowQuery("uses:@swamp/aws/s3"),
    }),
  );
  assertEquals(data.results.map((r) => r.name), ["direct"]);
  assertEquals(data.results[0].typesFromDefinitions, undefined);
  assertEquals(data.scanned[0].unresolvedDefinitionTypes, {
    reason: "too_large",
    limit: { name: "files", value: 10 },
  });
});

Deno.test("crossWorkspaceWorkflowSearch: a definition read that throws marks the workspace unreadable for types only", async () => {
  const registry = new FakeRegistry([entry("one")]);
  const behaviors = new FakeBehaviors(() =>
    Promise.reject(new Error("index gone"))
  );
  const data = completedOf(
    await search(deps(registry, callsWeb, { behaviors })),
  );
  assertEquals(data.results.map((r) => r.name), ["direct", "roll-out"]);
  assertEquals(data.scanned[0].unresolvedDefinitionTypes, {
    reason: "unreadable",
  });
});

Deno.test("crossWorkspaceWorkflowSearch: a definition read past its budget is stopped and the workflows still answer", async () => {
  const registry = new FakeRegistry([entry("one")]);
  const behaviors = new FakeBehaviors((w, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener(
        "abort",
        () => resolve({ kind: "stopped", workspace: w }),
        { once: true },
      );
    })
  );
  const data = completedOf(
    await search(deps(registry, callsWeb, { behaviors, scanTimeoutMs: 400 })),
  );
  assertEquals(data.skipped, []);
  assertEquals(data.results.map((r) => r.name), ["direct", "roll-out"]);
  assertEquals(data.scanned[0].unresolvedDefinitionTypes, {
    reason: "timed_out",
  });
});
