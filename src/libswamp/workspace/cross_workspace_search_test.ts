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
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import {
  type BehaviorQuery,
  emptyBehaviorQuery,
  parseBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import {
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import {
  type WorkspaceEntry,
  WorkspaceRegistry,
  type WorkspaceRegistryRepository,
} from "../../domain/workspace/workspace_registry.ts";
import { createLibSwampContext } from "../context.ts";
import {
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchDeps,
  type CrossWorkspaceSearchEvent,
  type CrossWorkspaceSearchInput,
} from "./cross_workspace_search.ts";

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
  constructor(private readonly entries: WorkspaceEntry[] | null | Error) {}
  load(): Promise<WorkspaceRegistry | null> {
    if (this.entries instanceof Error) return Promise.reject(this.entries);
    return Promise.resolve(
      this.entries === null
        ? null
        : WorkspaceRegistry.fromEntries(this.entries),
    );
  }
  update<T>(): Promise<T> {
    this.updates++;
    return Promise.reject(new Error("a search never writes the registry"));
  }
}

function summary(workspace: BehaviorWorkspace, name: string, extra = {}) {
  return createBehaviorSummary({
    workspace,
    id: `${workspace.name}-${name}`,
    name,
    type: "command/shell",
    ...extra,
  });
}

function scanned(
  workspace: BehaviorWorkspace,
  names: string[],
  brokenFiles = 0,
): WorkspaceBehaviors {
  return {
    kind: "scanned",
    workspace,
    summaries: names.map((n) => summary(workspace, n)),
    brokenFiles,
  };
}

class FakeSource implements WorkspaceBehaviorSource {
  readonly calls: string[] = [];
  readonly signals = new Map<string, AbortSignal | undefined>();
  constructor(
    private readonly answer: (
      workspace: BehaviorWorkspace,
    ) => Promise<WorkspaceBehaviors>,
  ) {}
  summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors> {
    this.calls.push(workspace.name);
    this.signals.set(workspace.name, signal);
    return this.answer(workspace);
  }
}

function deps(
  registry: WorkspaceRegistryRepository,
  source: WorkspaceBehaviorSource,
  extra: Partial<CrossWorkspaceSearchDeps> = {},
): CrossWorkspaceSearchDeps {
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

async function collect(
  events: AsyncIterable<CrossWorkspaceSearchEvent>,
): Promise<CrossWorkspaceSearchEvent[]> {
  const all: CrossWorkspaceSearchEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

function search(
  d: CrossWorkspaceSearchDeps,
  input: Partial<CrossWorkspaceSearchInput> = {},
  context = ctx,
) {
  return collect(crossWorkspaceBehaviorSearch(context, d, {
    query: emptyBehaviorQuery,
    workspaces: "all",
    ...input,
  }));
}

function completedOf(events: CrossWorkspaceSearchEvent[]) {
  const last = events.at(-1);
  if (last?.kind !== "completed") {
    throw new Error(`expected completed last, got ${JSON.stringify(events)}`);
  }
  return last.data;
}

function errorOf(events: CrossWorkspaceSearchEvent[]) {
  assertEquals(events.length, 1, JSON.stringify(events));
  const [event] = events;
  if (event.kind !== "error") throw new Error(JSON.stringify(events));
  return event.error;
}

const immediate = (names: string[]) =>
  new FakeSource((w) => Promise.resolve(scanned(w, names)));

Deno.test("crossWorkspaceBehaviorSearch: results are sorted by workspace, name and id whatever order scans finish in", async () => {
  const names = ["delta", "alpha", "charlie", "bravo"];
  const orders = [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2]];
  for (const order of orders) {
    const waiting = new Map<string, () => void>();
    const source = new FakeSource((w) =>
      new Promise((resolve) => {
        waiting.set(w.name, () => resolve(scanned(w, ["zeta", "eta"])));
      })
    );
    const run = search(
      deps(new FakeRegistry(names.map((n) => entry(n))), source),
    );
    await waitFor(() => waiting.size === names.length, "every scan started");
    for (const i of order) waiting.get(names[i])!();
    const data = completedOf(await run);
    assertEquals(
      data.results.map((r) => `${r.workspace.name}/${r.name}`),
      [
        "alpha/eta",
        "alpha/zeta",
        "bravo/eta",
        "bravo/zeta",
        "charlie/eta",
        "charlie/zeta",
        "delta/eta",
        "delta/zeta",
      ],
    );
    assertEquals(data.scanned.map((s) => s.workspace), [
      "alpha",
      "bravo",
      "charlie",
      "delta",
    ]);
  }
});

Deno.test("crossWorkspaceBehaviorSearch: a same-named definition sorts by id", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [
        createBehaviorSummary({ workspace: w, id: "b", name: "x", type: "t" }),
        createBehaviorSummary({ workspace: w, id: "a", name: "x", type: "t" }),
      ],
      brokenFiles: 0,
    })
  );
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("one")]), source)),
  );
  assertEquals(data.results.map((r) => r.id), ["a", "b"]);
});

Deno.test("crossWorkspaceBehaviorSearch: every skip reason passes through, with a limit only for too_large", async () => {
  const skips: Record<
    string,
    { reason: WorkspaceSkipReason; limit?: WorkspaceScanLimit }
  > = {
    a: { reason: "missing" },
    b: { reason: "not_a_repo" },
    c: { reason: "managed_config" },
    d: { reason: "unreadable", limit: { name: "files", value: 1 } },
    e: { reason: "too_large", limit: { name: "files", value: 3 } },
  };
  const source = new FakeSource((w) =>
    Promise.resolve({ kind: "skipped", workspace: w, ...skips[w.name] })
  );
  const events = await search(
    deps(new FakeRegistry(Object.keys(skips).map((n) => entry(n))), source),
  );
  const data = completedOf(events);
  assertEquals(data.results, []);
  assertEquals(data.scanned, []);
  assertEquals(data.skipped, [
    { workspace: "a", reason: "missing" },
    { workspace: "b", reason: "not_a_repo" },
    { workspace: "c", reason: "managed_config" },
    { workspace: "d", reason: "unreadable" },
    { workspace: "e", reason: "too_large", limit: { name: "files", value: 3 } },
  ]);
  assertEquals(
    events.filter((e) => e.kind === "workspace_skipped").length,
    5,
  );
});

Deno.test("crossWorkspaceBehaviorSearch: a scan that runs past its timeout is skipped as timed_out and the rest complete", async () => {
  const source = new FakeSource((w) =>
    w.name === "stuck"
      ? new Promise<WorkspaceBehaviors>(() => {})
      : Promise.resolve(scanned(w, ["web"]))
  );
  const events = await search(
    deps(new FakeRegistry([entry("stuck"), entry("fine")]), source, {
      scanTimeoutMs: 1,
    }),
  );
  const data = completedOf(events);
  assertEquals(data.skipped, [{ workspace: "stuck", reason: "timed_out" }]);
  assertEquals(data.results.map((r) => r.workspace.name), ["fine"]);
  assert(
    events.some((e) =>
      e.kind === "workspace_skipped" && e.data.reason === "timed_out"
    ),
  );
});

Deno.test("crossWorkspaceBehaviorSearch: a source that throws despite its contract is an unreadable skip", async () => {
  const source = new FakeSource((w) =>
    w.name === "bad"
      ? Promise.reject(new Error("boom"))
      : Promise.resolve(scanned(w, ["web"]))
  );
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("bad"), entry("ok")]), source)),
  );
  assertEquals(data.skipped, [{ workspace: "bad", reason: "unreadable" }]);
  assertEquals(data.scanned.map((s) => s.workspace), ["ok"]);
});

Deno.test("crossWorkspaceBehaviorSearch: unknown names are refused by name before any scan", async () => {
  const source = immediate(["web"]);
  const error = errorOf(
    await search(deps(new FakeRegistry([entry("known")]), source), {
      workspaces: ["known", "ghost", "phantom"],
    }),
  );
  assertEquals(error.code, "not_found");
  assertStringIncludes(error.message, `"ghost"`);
  assertStringIncludes(error.message, `"phantom"`);
  assertEquals(source.calls, []);
});

Deno.test("crossWorkspaceBehaviorSearch: an invalid name is refused before any scan", async () => {
  for (const name of ["Known", "bad name", "evil\u001b[31m"]) {
    const source = immediate(["web"]);
    const error = errorOf(
      await search(deps(new FakeRegistry([entry("known")]), source), {
        workspaces: [name],
      }),
    );
    assertStringIncludes(error.message, "Invalid workspace name");
    assertEquals(source.calls, []);
  }
});

Deno.test("crossWorkspaceBehaviorSearch: a name listed twice is scanned once, and only listed workspaces are scanned", async () => {
  const source = immediate(["web"]);
  const data = completedOf(
    await search(
      deps(new FakeRegistry([entry("a"), entry("b"), entry("c")]), source),
      { workspaces: ["c", "a", "c"] },
    ),
  );
  assertEquals(source.calls.sort(), ["a", "c"]);
  assertEquals(data.scanned.map((s) => s.workspace), ["a", "c"]);
});

Deno.test("crossWorkspaceBehaviorSearch: an empty name list completes with nothing scanned", async () => {
  const source = immediate(["web"]);
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("a")]), source), {
      workspaces: [],
    }),
  );
  assertEquals(data, {
    query: "",
    results: [],
    scanned: [],
    skipped: [],
    warnings: [],
  });
  assertEquals(source.calls, []);
});

Deno.test("crossWorkspaceBehaviorSearch: an unreadable registry is an error, never an empty search", async () => {
  const source = immediate(["web"]);
  const error = errorOf(
    await search(
      deps(
        new FakeRegistry(new UserError("broken", "registry_unreadable")),
        source,
      ),
    ),
  );
  assertEquals(error.code, "registry_unreadable");
  assertEquals(source.calls, []);
});

Deno.test("crossWorkspaceBehaviorSearch: never writes the registry, including a first read with no registry", async () => {
  for (const entries of [null, [entry("a")]]) {
    const registry = new FakeRegistry(entries);
    const events = await search(deps(registry, immediate(["web"])));
    completedOf(events);
    assertEquals(registry.updates, 0);
  }
});

Deno.test("crossWorkspaceBehaviorSearch: trusted comes from the registry's trustedAt", async () => {
  const data = completedOf(
    await search(
      deps(
        new FakeRegistry([
          entry("open", { trustedAt: "2026-10-14T10:00:00.000Z" }),
          entry("closed"),
        ]),
        immediate(["web"]),
      ),
    ),
  );
  assertEquals(
    data.results.map((r) => [r.workspace.name, r.trusted]),
    [["closed", false], ["open", true]],
  );
});

Deno.test("crossWorkspaceBehaviorSearch: the query filters by term, type, tag and workspace", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [
        summary(w, "web-prod", {
          type: "@swamp/aws/ec2",
          tags: { env: "prod" },
        }),
        summary(w, "db", { description: "postgres", tags: { env: "dev" } }),
      ],
      brokenFiles: 0,
    })
  );
  const run = async (text: string) => {
    const query: BehaviorQuery = parseBehaviorQuery(text);
    const data = completedOf(
      await search(deps(new FakeRegistry([entry("a"), entry("b")]), source), {
        query,
      }),
    );
    return data.results.map((r) => `${r.workspace.name}/${r.name}`);
  };
  assertEquals(await run("web"), ["a/web-prod", "b/web-prod"]);
  assertEquals(await run("postgres"), ["a/db", "b/db"]);
  assertEquals(await run("type:@swamp/aws"), ["a/web-prod", "b/web-prod"]);
  assertEquals(await run("tag:env=dev"), ["a/db", "b/db"]);
  assertEquals(await run("workspace:b"), ["b/db", "b/web-prod"]);
  assertEquals(await run("workspace:b tag:env=prod"), ["b/web-prod"]);
  assertEquals(await run("nothing-matches"), []);
});

Deno.test("crossWorkspaceBehaviorSearch: matches a workspace filter even when the source leaves summaries without a workspace", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [createBehaviorSummary({ id: "1", name: "x", type: "t" })],
      brokenFiles: 0,
    })
  );
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("a")]), source), {
      query: parseBehaviorQuery("workspace:a"),
    }),
  );
  assertEquals(data.results.map((r) => r.workspace.name), ["a"]);
});

Deno.test("crossWorkspaceBehaviorSearch: workspace_scanned carries the broken-file and match counts", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve(scanned(w, ["web", "db", "web-2"], 2))
  );
  const events = await search(deps(new FakeRegistry([entry("a")]), source), {
    query: parseBehaviorQuery("web"),
  });
  assertEquals(events[0], {
    kind: "workspace_scanned",
    data: { workspace: "a", brokenFiles: 2, matched: 2 },
  });
  assertEquals(completedOf(events).scanned, [
    { workspace: "a", brokenFiles: 2, matched: 2 },
  ]);
});

Deno.test("crossWorkspaceBehaviorSearch: never runs more scans at once than its concurrency", async () => {
  let active = 0;
  let peak = 0;
  const waiting: Array<() => void> = [];
  const source = new FakeSource((w) => {
    active++;
    peak = Math.max(peak, active);
    return new Promise((resolve) => {
      waiting.push(() => {
        active--;
        resolve(scanned(w, ["web"]));
      });
    });
  });
  const names = ["a", "b", "c", "d", "e"];
  const run = search(
    deps(new FakeRegistry(names.map((n) => entry(n))), source, {
      concurrency: 2,
    }),
  );
  let released = 0;
  while (released < names.length) {
    await waitFor(() => waiting.length > 0, "a scan waits");
    waiting.shift()!();
    released++;
  }
  const data = completedOf(await run);
  assertEquals(data.scanned.length, 5);
  assertEquals(peak, 2);
});

Deno.test("crossWorkspaceBehaviorSearch: an aborted search starts no more scans, emits nothing more and yields cancelled, not a partial list", async () => {
  const controller = new AbortController();
  const source = new FakeSource((w) => {
    controller.abort();
    return Promise.resolve(scanned(w, ["web"]));
  });
  const events = await search(
    deps(new FakeRegistry([entry("a"), entry("b"), entry("c")]), source, {
      concurrency: 1,
    }),
    {},
    createLibSwampContext({ signal: controller.signal }),
  );
  assertEquals(source.calls, ["a"]);
  assertEquals(events.map((e) => e.kind), ["error"]);
  const last = events.at(-1);
  assert(last?.kind === "error");
  assertEquals(last.error.code, "cancelled");
});

const HOUR_MS = 60 * 60 * 1000;

Deno.test("crossWorkspaceBehaviorSearch: aborting settles scans already running without waiting for their timeout", async () => {
  const controller = new AbortController();
  const source = new FakeSource(() =>
    new Promise<WorkspaceBehaviors>(() => {})
  );
  const run = search(
    deps(new FakeRegistry([entry("a"), entry("b")]), source, {
      scanTimeoutMs: HOUR_MS,
    }),
    {},
    createLibSwampContext({ signal: controller.signal }),
  );
  await waitFor(() => source.calls.length === 2, "both scans started");
  controller.abort();
  const events = await run;
  assertEquals(events.map((e) => e.kind), ["error"]);
  const [event] = events;
  assert(event.kind === "error");
  assertEquals(event.error.code, "cancelled");
});

Deno.test("crossWorkspaceBehaviorSearch: a consumer that stops early does not wait for running scans' timeouts", async () => {
  const source = new FakeSource((w) =>
    w.name === "fast"
      ? Promise.resolve(scanned(w, ["web"]))
      : new Promise<WorkspaceBehaviors>(() => {})
  );
  const events = crossWorkspaceBehaviorSearch(
    ctx,
    deps(new FakeRegistry([entry("fast"), entry("stuck")]), source, {
      scanTimeoutMs: HOUR_MS,
    }),
    { query: emptyBehaviorQuery, workspaces: "all" },
  );
  const seen: string[] = [];
  for await (const event of events) {
    seen.push(event.kind);
    break;
  }
  assertEquals(seen, ["workspace_scanned"]);
  assertEquals(source.calls.sort(), ["fast", "stuck"]);
});

Deno.test("crossWorkspaceBehaviorSearch: workspace: filters narrow which workspaces are scanned", async () => {
  const names = ["a", "b", "c"];
  const run = async (text: string) => {
    const source = immediate(["web"]);
    const data = completedOf(
      await search(deps(new FakeRegistry(names.map((n) => entry(n))), source), {
        query: parseBehaviorQuery(text),
      }),
    );
    return {
      calls: source.calls.sort(),
      results: data.results.map((r) => r.workspace.name),
    };
  };
  assertEquals(await run("workspace:b"), { calls: ["b"], results: ["b"] });
  assertEquals(await run("workspace:B web"), { calls: ["b"], results: ["b"] });
  assertEquals(await run("workspace:a workspace:b"), {
    calls: [],
    results: [],
  });
  assertEquals(await run("workspace:nope"), { calls: [], results: [] });
  assertEquals(await run("web"), {
    calls: ["a", "b", "c"],
    results: ["a", "b", "c"],
  });
});

Deno.test("crossWorkspaceBehaviorSearch: a listed workspace no workspace: filter names is not scanned", async () => {
  const source = immediate(["web"]);
  const data = completedOf(
    await search(
      deps(new FakeRegistry([entry("a"), entry("b")]), source),
      { workspaces: ["a", "b"], query: parseBehaviorQuery("workspace:a") },
    ),
  );
  assertEquals(source.calls, ["a"]);
  assertEquals(data.scanned.map((s) => s.workspace), ["a"]);
});

Deno.test("crossWorkspaceBehaviorSearch: internal types are hidden unless includeInternal, and the matched count agrees", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [
        summary(w, "web"),
        summary(w, "plumbing", { type: "swamp/internal" }),
      ],
      brokenFiles: 0,
    })
  );
  const d = deps(new FakeRegistry([entry("a")]), source, {
    isInternalType: (type) => type === "swamp/internal",
  });

  const hidden = completedOf(await search(d));
  assertEquals(hidden.results.map((r) => r.name), ["web"]);
  assertEquals(hidden.scanned, [{
    workspace: "a",
    brokenFiles: 0,
    matched: 1,
  }]);

  const shown = completedOf(await search(d, { includeInternal: true }));
  assertEquals(shown.results.map((r) => r.name), ["plumbing", "web"]);
  assertEquals(shown.scanned, [{ workspace: "a", brokenFiles: 0, matched: 2 }]);
});

Deno.test("crossWorkspaceBehaviorSearch: without isInternalType nothing is hidden", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({
      kind: "scanned",
      workspace: w,
      summaries: [summary(w, "plumbing", { type: "swamp/internal" })],
      brokenFiles: 0,
    })
  );
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("a")]), source)),
  );
  assertEquals(data.results.map((r) => r.name), ["plumbing"]);
});

Deno.test("crossWorkspaceBehaviorSearch: forgetUnregistered gets every registered workspace, not only the chosen ones", async () => {
  const forgotten: BehaviorWorkspace[][] = [];
  const events = await search(
    deps(new FakeRegistry([entry("a"), entry("b")]), immediate(["web"]), {
      forgetUnregistered: (registered) => {
        forgotten.push([...registered]);
      },
    }),
    { workspaces: ["a"] },
  );
  completedOf(events);
  assertEquals(forgotten, [[
    { name: "a", folder: "/workspaces/a" },
    { name: "b", folder: "/workspaces/b" },
  ]]);
});

Deno.test("crossWorkspaceBehaviorSearch: a forgetUnregistered that throws never fails the search", async () => {
  const events = await search(
    deps(new FakeRegistry([entry("a")]), immediate(["web"]), {
      forgetUnregistered: () => {
        throw new Error("index gone");
      },
    }),
  );
  assertEquals(completedOf(events).results.map((r) => r.name), ["web"]);
});

Deno.test("crossWorkspaceBehaviorSearch: a cancelled search does not call forgetUnregistered", async () => {
  const controller = new AbortController();
  let calls = 0;
  const source = new FakeSource((w) => {
    controller.abort();
    return Promise.resolve(scanned(w, ["web"]));
  });
  const events = await search(
    deps(new FakeRegistry([entry("a")]), source, {
      forgetUnregistered: () => {
        calls++;
      },
    }),
    {},
    createLibSwampContext({ signal: controller.signal }),
  );
  assertEquals(events.map((e) => e.kind), ["error"]);
  assertEquals(calls, 0);
});

Deno.test("crossWorkspaceBehaviorSearch: aborting the search aborts the signal of every scan it abandons", async () => {
  const controller = new AbortController();
  const source = new FakeSource(() =>
    new Promise<WorkspaceBehaviors>(() => {})
  );
  const run = search(
    deps(new FakeRegistry([entry("a"), entry("b")]), source, {
      scanTimeoutMs: HOUR_MS,
    }),
    {},
    createLibSwampContext({ signal: controller.signal }),
  );
  await waitFor(() => source.calls.length === 2, "both scans started");
  assertEquals(source.signals.get("a")?.aborted, false);
  controller.abort();
  await run;
  assertEquals(source.signals.get("a")?.aborted, true);
  assertEquals(source.signals.get("b")?.aborted, true);
});

Deno.test("crossWorkspaceBehaviorSearch: a timed-out scan's signal aborts when it is skipped, while the search still runs", async () => {
  let fineSawAbort: boolean | undefined;
  const source = new FakeSource((w) => {
    if (w.name === "stuck") return new Promise<WorkspaceBehaviors>(() => {});
    fineSawAbort = source.signals.get(w.name)?.aborted;
    return Promise.resolve(scanned(w, ["web"]));
  });
  let abortedWhenSkipped: boolean | undefined;
  for await (
    const event of crossWorkspaceBehaviorSearch(
      ctx,
      deps(new FakeRegistry([entry("stuck"), entry("fine")]), source, {
        scanTimeoutMs: 1,
      }),
      { query: emptyBehaviorQuery, workspaces: "all" },
    )
  ) {
    if (event.kind === "workspace_skipped") {
      assertEquals(event.data.reason, "timed_out");
      abortedWhenSkipped = source.signals.get("stuck")?.aborted;
    }
  }
  assertEquals(abortedWhenSkipped, true);
  assertEquals(fineSawAbort, false);
});

Deno.test("crossWorkspaceBehaviorSearch: a mistyped workspace: filter completes empty with a did-you-mean warning", async () => {
  const source = immediate(["web"]);
  const data = completedOf(
    await search(
      deps(new FakeRegistry([entry("platform-infra"), entry("apps")]), source),
      { query: parseBehaviorQuery("workspace:platform-infr") },
    ),
  );
  assertEquals(data.results, []);
  assertEquals(source.calls, []);
  assertEquals(data.warnings, [{
    code: "unknown_workspace",
    workspace: "platform-infr",
    suggestion: "platform-infra",
  }]);
});

Deno.test("crossWorkspaceBehaviorSearch: a workspace: filter outside the --workspace selection warns", async () => {
  const data = completedOf(
    await search(
      deps(new FakeRegistry([entry("alpha"), entry("beta")]), immediate([])),
      { workspaces: ["beta"], query: parseBehaviorQuery("workspace:alpha") },
    ),
  );
  assertEquals(data.warnings, [{
    code: "workspace_not_searched",
    workspace: "alpha",
    scope: "workspaces",
  }]);
});

Deno.test("crossWorkspaceBehaviorSearch: two workspace: filters and a workflow-only filter warn", async () => {
  const data = completedOf(
    await search(
      deps(new FakeRegistry([entry("a"), entry("b")]), immediate(["web"])),
      { query: parseBehaviorQuery("workspace:a workspace:b uses:x") },
    ),
  );
  assertEquals(data.warnings, [
    { code: "contradictory_workspace_filters", workspaces: ["a", "b"] },
    {
      code: "foreign_filter",
      term: "uses:x",
      prefix: "uses:",
      understoodBy: "workflow",
    },
  ]);
});

Deno.test("crossWorkspaceBehaviorSearch: a skipped workspace named with --workspace warns, a swept one does not", async () => {
  const source = new FakeSource((w) =>
    Promise.resolve({ kind: "skipped", workspace: w, reason: "missing" })
  );
  const registry = () => new FakeRegistry([entry("gone")]);
  const named = completedOf(
    await search(deps(registry(), source), { workspaces: ["gone"] }),
  );
  assertEquals(named.warnings, [{
    code: "named_workspace_skipped",
    workspace: "gone",
    reason: "missing",
  }]);
  const swept = completedOf(await search(deps(registry(), source)));
  assertEquals(swept.warnings, []);
});

Deno.test("crossWorkspaceBehaviorSearch: scopeQuery feeds warnings without filtering results", async () => {
  const source = immediate(["web"]);
  const data = completedOf(
    await search(deps(new FakeRegistry([entry("a")]), source), {
      query: emptyBehaviorQuery,
      scopeQuery: parseBehaviorQuery("workspace:typo"),
    }),
  );
  assertEquals(data.results.map((r) => r.name), ["web"]);
  assertEquals(data.warnings.map((w) => w.code), ["unknown_workspace"]);
});

Deno.test("crossWorkspaceBehaviorSearch: an unknown --workspace name suggests the closest registered one", async () => {
  const error = errorOf(
    await search(
      deps(new FakeRegistry([entry("platform-infra")]), immediate([])),
      {
        workspaces: ["platform-infr"],
      },
    ),
  );
  assertEquals(error.code, "not_found");
  assertStringIncludes(error.message, `Did you mean "platform-infra"?`);
});
