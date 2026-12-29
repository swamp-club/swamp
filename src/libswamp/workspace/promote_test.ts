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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import {
  PromotionRecord,
  type PromotionRecordRead,
} from "../../domain/promotion/promotion_record.ts";
import { assertErrors, collect } from "../testing.ts";
import type {
  PromotionCollection,
  PromotionCollectionResult,
} from "./collect_promotion_items.ts";
import {
  type LocalCopyReport,
  promotedWorkspaceFolder,
  promoteFailed,
  type PromoteQuestion,
  workspacePromote,
  type WorkspacePromoteData,
  type WorkspacePromoteDeps,
  type WorkspacePromoteEvent,
  type WorkspacePromoteInput,
} from "./promote.ts";
import {
  type PromotionHostedWorkspace,
  PromotionRefusedError,
  type PromotionServer,
} from "./promotion_server.ts";
import {
  behavior,
  FakePromotionServer,
  startedRecord,
  vault,
  workflow,
} from "./promotion_test_helpers.ts";
import { workspaceCreate } from "./create.ts";
import {
  completed,
  ctx,
  withWorkspaceFixture,
} from "./workspace_test_helpers.ts";

function collection(
  items: readonly PromotionItem[],
  overrides: Partial<PromotionCollection> = {},
): PromotionCollection {
  return {
    local: { items, held: new Map(), dependencies: new Map() },
    channels: new Map(),
    unloadedTypes: new Map(),
    refusedPaths: new Map(),
    nameRules: new Map(),
    unresolved: new Map(),
    computed: new Map(),
    ...overrides,
  };
}

const LOCAL_COPY: LocalCopyReport = {
  status: "compared",
  directory: "/cache/config",
  differing: ["workflows/workflow-a.yaml"],
  missing: [],
};

const READY: PromotionHostedWorkspace = {
  name: "edge",
  address: "https://elsewhere.example/w/edge",
  wanted: "active",
  state: "ready",
  reason: null,
  owner: "host",
};

interface Setup {
  record?: PromotionRecordRead;
  /** what start replaces when the record read is of another repo */
  stored?: PromotionRecord;
  collected?: PromotionCollectionResult;
  hosted?: Partial<PromotionHostedWorkspace> | Error;
  /** each workspace.get after the first, the last one staying */
  later?: readonly (Partial<PromotionHostedWorkspace> | Error)[];
  created?: Error;
  resumed?: Error;
  /** what abandon finds stored */
  untouched?: boolean;
  server?: readonly PromotionItem[];
  reader?: Partial<PromotionServer>;
  fake?: FakePromotionServer;
  /** each time the workspace is collected, the last one staying */
  collections?: readonly PromotionCollectionResult[];
  copies?: readonly LocalCopyReport[];
  confirm?: (question: PromoteQuestion) => boolean;
  /** what abandon throws */
  abandonFails?: Error;
  /** why no credential could sign in to the workspace */
  signInGap?: string;
  localKeys?: (vault: string) => readonly string[];
}

function nth<T>(values: readonly T[], i: number): T {
  return values[Math.min(i, values.length - 1)];
}

function harness(setup: Setup = {}) {
  const calls: string[] = [];
  const fake = setup.fake ?? new FakePromotionServer(setup.server);
  let read: PromotionRecordRead = setup.record ?? { kind: "absent" };
  const started: PromotionRecord[] = [];
  let collected = 0;
  let compared = 0;
  let looked = 0;
  let now = 0;
  const abandoned: (PromotionRecord | null)[] = [];
  const questions: PromoteQuestion[] = [];
  const deps: WorkspacePromoteDeps = {
    records: {
      find: () => {
        calls.push("record");
        return Promise.resolve(read);
      },
      update: (_key, _repoId, change) => {
        if (read.kind !== "found") {
          throw new UserError("no record", "promotion_record_missing");
        }
        return Promise.resolve(change(read.record));
      },
      start: (record) => {
        calls.push("start record");
        started.push(record);
        const replaced = read.kind === "found"
          ? read.record
          : setup.stored ?? null;
        if (replaced !== null) record.carryPendingPauses(replaced);
        read = { kind: "found", record };
        return Promise.resolve(replaced);
      },
      abandon: (_started, replaced) => {
        calls.push("abandon record");
        abandoned.push(replaced);
        if (setup.abandonFails) return Promise.reject(setup.abandonFails);
        if (setup.untouched === false) return Promise.resolve(false);
        read = replaced === null
          ? { kind: "absent" }
          : { kind: "found", record: replaced };
        return Promise.resolve(true);
      },
    },
    collect: () => {
      calls.push("collect");
      const all = setup.collections ??
        [setup.collected ?? { ok: true, collection: collection([]) }];
      return Promise.resolve(nth(all, collected++));
    },
    compareLocalCopy: () => {
      calls.push("compare");
      return Promise.resolve(nth(setup.copies ?? [LOCAL_COPY], compared++));
    },
    host: {
      getWorkspace: (name) => {
        calls.push(`get ${name}`);
        const answer = looked++ === 0 || setup.later === undefined
          ? setup.hosted
          : nth(setup.later, looked - 2);
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve({ ...READY, name, ...answer });
      },
      createWorkspace: (name) => {
        calls.push(`create ${name}`);
        return setup.created
          ? Promise.reject(setup.created)
          : Promise.resolve();
      },
      resumeWorkspace: (name) => {
        calls.push(`resume ${name}`);
        return setup.resumed
          ? Promise.reject(setup.resumed)
          : Promise.resolve();
      },
      close: () => {
        calls.push("close host");
        return Promise.resolve();
      },
    },
    openServer: (address) => {
      calls.push(`open ${address}`);
      fake.close = () => {
        calls.push("close server");
        return Promise.resolve();
      };
      return Object.assign(fake, setup.reader);
    },
    confirm: (question) => {
      calls.push("confirm");
      questions.push(question);
      return Promise.resolve(setup.confirm?.(question) ?? true);
    },
    localVaultKeys: (vault) =>
      Promise.resolve().then(() => setup.localKeys?.(vault) ?? []),
    workspaceSignInGap: (address) => {
      calls.push(`sign-in ${address}`);
      return Promise.resolve(setup.signInGap);
    },
    clock: {
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    },
  };
  return { deps, calls, fake, started, abandoned, questions };
}

function input(
  overrides: Partial<WorkspacePromoteInput> = {},
): WorkspacePromoteInput {
  return {
    workspace: "edge",
    repoId: "repo-1",
    serverAddress: "https://serve.example",
    commandTarget: " --server https://serve.example",
    commandTargetOf: (address) => ` --server ${address}`,
    existing: true,
    hostOnThisMachine: false,
    dryRun: true,
    yes: false,
    send: [],
    dropPauses: [],
    ...overrides,
  };
}

function completedOf(
  events: readonly WorkspacePromoteEvent[],
): WorkspacePromoteData {
  const last = events.at(-1)!;
  if (last.kind === "error") throw last.error;
  if (last.kind !== "completed") throw new Error(`ended with ${last.kind}`);
  return last.data;
}

async function completes(
  setup: Setup,
  overrides: Partial<WorkspacePromoteInput> = {},
): Promise<WorkspacePromoteData> {
  const { deps } = harness(setup);
  const events = await collect(workspacePromote(ctx, deps, input(overrides)));
  return completedOf(events);
}

function refuses(
  code: string,
  setup: Setup,
  overrides: Partial<WorkspacePromoteInput> = {},
) {
  const { deps, calls } = harness(setup);
  return assertErrors(workspacePromote(ctx, deps, input(overrides)), code)
    .then(({ message }) => ({ message, calls }));
}

function found(sent: readonly PromotionItem[] = []): PromotionRecordRead {
  return { kind: "found", record: startedRecord(sent) };
}

Deno.test("workspacePromote: checks here before it asks the host, and closes the host before the workspace", async () => {
  const { deps, calls } = harness();
  const events = await collect(workspacePromote(ctx, deps, input()));
  assertEquals(
    events[0].kind === "completed" && events[0].data.localCopy,
    LOCAL_COPY,
  );
  assertEquals(calls, [
    "record",
    "collect",
    "compare",
    "get edge",
    "close host",
    "open https://serve.example/w/edge",
    "close server",
  ]);
});

Deno.test("workspacePromote: without a record every difference is a conflict and a missing item is new", async () => {
  const same = behavior("same", "a");
  const data = await completes({
    collected: {
      ok: true,
      collection: collection([
        same,
        behavior("differs", "a"),
        behavior("fresh", "a"),
      ]),
    },
    server: [same, behavior("differs", "b"), behavior("own", "b")],
  });
  assertEquals(
    data.items.map(({ key, state, action, reason }) => [
      key,
      state,
      action,
      reason,
    ]),
    [
      ["behavior:differs", "conflict", "none", "conflict"],
      ["behavior:fresh", "new", "create_and_edit", null],
      ["behavior:same", "in_sync", "none", null],
    ],
  );
  assertEquals(data.record, "absent");
});

Deno.test("workspacePromote: a record gives the states that need what was last sent", async () => {
  const before = (name: string) => behavior(name, "before");
  const data = await completes({
    record: found([
      before("changed"),
      before("server-changed"),
      before("gone-here"),
      before("gone-there"),
    ]),
    collected: {
      ok: true,
      collection: collection([
        behavior("changed", "after"),
        before("server-changed"),
        before("gone-there"),
      ]),
    },
    server: [
      before("changed"),
      behavior("server-changed", "after"),
      before("gone-here"),
    ],
  }, { existing: false });
  assertEquals(
    data.items.map(({ name, state, action }) => [name, state, action]),
    [
      ["changed", "changed", "edit"],
      ["gone-here", "removed_here", "none"],
      ["gone-there", "removed_there", "none"],
      ["server-changed", "server_changed", "none"],
    ],
  );
});

Deno.test("workspacePromote: --name that is not the record's compares with nothing sent", async () => {
  const item = behavior("dns", "a");
  const data = await completes({
    record: found([item]),
    collected: { ok: true, collection: collection([item]) },
    server: [behavior("dns", "b")],
  }, { requestedName: "other" });
  assertEquals(data.serverName, "other");
  assertEquals(data.items[0].state, "conflict");
});

Deno.test("workspacePromote: an item whose read is refused is shown with the code and not sent", async () => {
  const data = await completes({
    collected: { ok: true, collection: collection([behavior("dns", "a")]) },
    server: [behavior("dns", "b")],
    reader: {
      readBehavior: () =>
        Promise.reject(new PromotionRefusedError("no", "unauthorized")),
    },
  });
  assertEquals(data.items[0].action, "none");
  assertEquals(data.items[0].reason, "cannot_compare");
  assertEquals(data.items[0].incomparable, {
    reason: "refused",
    code: "unauthorized",
    unresolved: [],
  });
});

Deno.test("workspacePromote: says a reload may follow and what an upgrade replaces", async () => {
  const data = await completes({
    collected: {
      ok: true,
      collection: collection([
        PromotionItem.extension("@acme/new", "2026.01.02.1"),
        PromotionItem.extension("@acme/old", "2026.01.02.1"),
      ]),
    },
    record: found([PromotionItem.extension("@acme/old", "2026.01.01.1")]),
    server: [PromotionItem.extension("@acme/old", "2026.01.01.1")],
  });
  assertEquals(data.items.map(({ action }) => action), ["pull", "pull"]);
  assertEquals(data.reloadMayFollow, true);
  assertEquals(data.replacedExtensions, ["@acme/old"]);
});

Deno.test("workspacePromote: a computed step id is told by its place and never its text", async () => {
  const step = {
    job: "main",
    step: "run",
    field: "modelIdOrName",
    value: "${{ 'hunter2' }}",
  } as const;
  const held = "workflow:nightly";
  const data = await completes({
    collected: {
      ok: true,
      collection: collection([], {
        local: {
          items: [],
          held: new Map([[held, "unresolved_step_id"]]),
          dependencies: new Map(),
        },
        computed: new Map([[held, [step]]]),
      }),
    },
  });
  assertEquals(data.items[0].computedSteps, [
    { job: "main", step: "run", field: "modelIdOrName" },
  ]);
  assertEquals(JSON.stringify(data).includes("hunter2"), false);
});

Deno.test("workspacePromote: no data holds an item's content", async () => {
  const data = await completes({
    collected: {
      ok: true,
      collection: collection([behavior("dns", "hunter2")]),
    },
    server: [behavior("dns", "hunter3")],
  });
  assertEquals(/hunter/.test(JSON.stringify(data)), false);
});

Deno.test("workspacePromote: a workspace in no record is already_exists without --existing", async () => {
  for (const kind of ["absent", "other_repo"] as const) {
    const { message, calls } = await refuses(
      "already_exists",
      { record: { kind }, hosted: { state: "stopped", wanted: "suspended" } },
      { existing: false },
    );
    assertStringIncludes(message, "--existing");
    assertEquals(message.includes("was found and not used"), kind !== "absent");
    assertEquals(calls.some((call) => call.startsWith("open")), false);
  }
});

Deno.test("workspacePromote: a repo with no id has no usable record", async () => {
  const { deps, calls } = harness({ record: found() });
  const events = await collect(
    workspacePromote(
      ctx,
      deps,
      input({ repoId: undefined, existing: false }),
    ),
  );
  assertEquals(
    events[0].kind === "error" && events[0].error.code,
    "already_exists",
  );
  assertEquals(calls.includes("record"), false);
});

Deno.test("workspacePromote: a workspace that is not ready stops with the command to run", async () => {
  for (
    const [hosted, command] of [
      [{ state: "stopped", wanted: "suspended" }, "resume edge"],
      [{ state: "ready", wanted: "suspended" }, "resume edge"],
      [{ state: null, wanted: "suspended" }, "resume edge"],
      [{ state: "failed", wanted: "active" }, "resume edge"],
      [{ state: "ready", wanted: "deleted" }, "get edge"],
      [{ state: "starting", wanted: "active" }, "get edge"],
      [{ state: "backoff", wanted: "active" }, "get edge"],
      [{ state: null, wanted: null }, "get edge"],
    ] as const
  ) {
    const { message, calls } = await refuses("workspace_not_ready", { hosted });
    assertStringIncludes(
      message,
      `swamp serve workspace ${command} --server https://serve.example`,
    );
    assertEquals(calls.some((call) => call.startsWith("open")), false);
  }
});

Deno.test("workspacePromote: each refusal of workspace.get is explained, and one to read it is not its absence", async () => {
  for (
    const [code, expected, text] of [
      ["unauthorized", "unauthorized", "cannot tell whether it exists"],
      [
        "unauthorized",
        "unauthorized",
        "write as well if it does not exist yet",
      ],
      ["not_a_host_root", "not_a_host_root", "host's own address"],
      ["invalid_request", "unsupported_by_server", "predates them"],
      ["host_error", "host_error", "said host_error"],
    ] as const
  ) {
    const { message } = await refuses(expected, {
      hosted: new PromotionRefusedError(`said ${code}`, code),
    });
    assertStringIncludes(message, text);
  }
});

Deno.test("workspacePromote: a refused workspace names every reason and asks no server", async () => {
  const { message, calls } = await refuses("workspace_refused", {
    collected: {
      ok: false,
      refusals: {
        extensions: [
          { name: "@acme/a", reason: "mismatch" },
          { name: "@acme/b", reason: "no-anchor" },
          { name: "@acme/c", reason: "no-exact-version" },
          { name: "@acme/d", reason: "other-version-on-disk" },
        ],
        localCode: { files: ["extensions/models/x.ts"], mounts: ["../src"] },
        duplicated: [{ kind: "behavior", name: "dns" }],
      },
    },
  });
  for (
    const text of [
      "@acme/a",
      "@acme/b",
      "@acme/c",
      "@acme/d",
      "extensions/models/x.ts",
      "../src",
      "behavior dns",
    ]
  ) assertStringIncludes(message, text);
  assertEquals(calls, ["record", "collect"]);
});

Deno.test("workspacePromote: a failed listing stops and the server is closed", async () => {
  const { calls } = await refuses("connection_lost", {
    reader: {
      listWorkflows: () =>
        Promise.reject(new UserError("lost", "connection_lost")),
    },
  });
  assertEquals(calls.at(-1), "close server");
});

Deno.test("promotedWorkspaceFolder: the registered folder, while it holds a repo", async () => {
  await withWorkspaceFixture(async (f) => {
    const { path } = await completed(
      workspaceCreate(ctx, f.deps, { name: "edge" }),
    );
    assertEquals(await promotedWorkspaceFolder(f.deps, "edge"), path);
    const code = async (name: string) =>
      (await assertRejects(
        () => promotedWorkspaceFolder(f.deps, name),
        UserError,
      )).code;
    assertEquals(await code("unknown"), "not_found");
    await Deno.remove(join(path, ".swamp.yaml"));
    assertEquals(await code("edge"), "not_a_repo");
    await Deno.remove(path, { recursive: true });
    assertEquals(await code("edge"), "workspace_folder_missing");
    await Deno.writeTextFile(join(f.dir, "config", "workspaces.json"), "{");
    assertEquals(await code("edge"), "registry_unreadable");
  });
});

Deno.test("workspacePromote: an item changed here and removed there is a conflict the server does not have", async () => {
  const data = await completes({
    record: found([behavior("dns", "before")]),
    collected: { ok: true, collection: collection([behavior("dns", "after")]) },
  });
  assertEquals(
    data.items.map(({ state, reason, onServer }) => [state, reason, onServer]),
    [["conflict", "conflict", false]],
  );
});

Deno.test("workspacePromote: an item that cannot be compared is on the server", async () => {
  const data = await completes({
    collected: { ok: true, collection: collection([behavior("dns", "a")]) },
    server: [behavior("dns", "b")],
    reader: {
      readBehavior: () =>
        Promise.reject(new PromotionRefusedError("no", "unauthorized")),
    },
  });
  assertEquals(data.items[0].onServer, true);
});

Deno.test("workspacePromote: an item held for its type names the type", async () => {
  const dns = behavior("dns", "a");
  const data = await completes({
    collected: {
      ok: true,
      collection: collection([dns], {
        local: {
          items: [dns],
          held: new Map([[dns.key, "type_not_loaded"]]),
          dependencies: new Map(),
        },
        unloadedTypes: new Map([[dns.key, "test/dns"]]),
      }),
    },
  });
  assertEquals(data.items[0].reason, "type_not_loaded");
  assertEquals(data.items[0].unloadedType, "test/dns");
  assertEquals(data.items[0].refusedArguments, []);
});

const SAME_COPY: LocalCopyReport = {
  status: "compared",
  directory: "/cache/config",
  differing: [],
  missing: [],
};

async function sends(
  setup: Setup,
  overrides: Partial<WorkspacePromoteInput> = {},
) {
  const h = harness({ copies: [SAME_COPY], ...setup });
  const events = await collect(
    workspacePromote(ctx, h.deps, input({ dryRun: false, ...overrides })),
  );
  return { ...h, events, kinds: events.map(({ kind }) => kind) };
}

function outcomeOf(events: readonly WorkspacePromoteEvent[]) {
  const data = completedOf(events);
  assert(!data.dryRun);
  return data;
}

const here = (...items: PromotionItem[]): PromotionCollectionResult => ({
  ok: true,
  collection: collection(items),
});

Deno.test("workspacePromote: a send shows the plan, closes the connection, asks, then reads both sides again in order", async () => {
  const { calls, kinds, events, fake, started } = await sends({
    collected: here(behavior("dns", "a")),
  });
  assertEquals(calls, [
    "record",
    "collect",
    "compare",
    "get edge",
    "close host",
    "open https://serve.example/w/edge",
    "close server",
    "confirm",
    "compare",
    "record",
    "collect",
    "start record",
    "close server",
  ]);
  assertEquals(kinds, ["planned", "completed"]);
  const data = outcomeOf(events);
  assertEquals(data.sent.map(({ key }) => key), ["behavior:dns"]);
  assertEquals(promoteFailed(data), false);
  assertEquals(fake.writes, ["create behavior:dns", "edit behavior:dns"]);
  assertEquals(started[0].sent.size, 1);
});

Deno.test("workspacePromote: --yes reads again all the same, and is not asked", async () => {
  const { calls } = await sends(
    { collected: here(behavior("dns", "a")) },
    { yes: true },
  );
  assertEquals(calls.includes("confirm"), false);
  assertEquals(calls.filter((call) => call === "compare").length, 2);
  assertEquals(calls.filter((call) => call === "collect").length, 2);
});

Deno.test("workspacePromote: a no sends nothing and starts no record", async () => {
  const { events, fake, started } = await sends({
    collected: here(behavior("dns", "a")),
    confirm: () => false,
  });
  const data = outcomeOf(events);
  assertEquals([data.declined, data.sent], [true, []]);
  assertEquals(promoteFailed(data), false);
  assertEquals([fake.writes, started], [[], []]);
});

Deno.test("workspacePromote: a change on either side while the person decides sends nothing", async () => {
  const dns = behavior("dns", "a");
  const cases: [string, Setup][] = [
    ["plan_changed", {
      collections: [here(dns), here(behavior("dns", "b"))],
    }],
    ["plan_changed", {
      collections: [here(dns), here(dns, behavior("more", "a"))],
    }],
    ["local_copy_differs", {
      collected: here(dns),
      copies: [SAME_COPY, LOCAL_COPY],
    }],
    ["workspace_refused", {
      collections: [here(dns), {
        ok: false,
        refusals: {
          extensions: [],
          localCode: { files: ["extensions/models/x.ts"], mounts: [] },
          duplicated: [],
        },
      }],
    }],
  ];
  for (const [code, setup] of cases) {
    const { events, fake, started } = await sends(setup);
    const last = events.at(-1)!;
    assertEquals(last.kind === "error" && last.error.code, code);
    assertEquals([fake.writes, started], [[], []]);
  }
  const fake = new FakePromotionServer();
  const { events } = await sends({
    fake,
    collected: here(dns),
    confirm: () => {
      fake.put(behavior("dns", "theirs"));
      return true;
    },
  });
  const last = events.at(-1)!;
  assertEquals(last.kind === "error" && last.error.code, "plan_changed");
  assertEquals(fake.writes, []);
});

Deno.test("workspacePromote: a server item the workspace does not have may change meanwhile", async () => {
  const fake = new FakePromotionServer();
  const { events } = await sends({
    fake,
    collected: here(behavior("dns", "a")),
    confirm: () => {
      fake.put(behavior("own", "theirs"));
      return true;
    },
  });
  assertEquals(outcomeOf(events).sent.length, 1);
});

Deno.test("workspacePromote: a send without a repoId or with a copy that differs is refused before any request", async () => {
  for (
    const [code, setup, overrides] of [
      ["no_repo_id", {}, { repoId: undefined }],
      ["no_repo_id", {}, { repoId: "" }],
      ["local_copy_differs", { copies: [LOCAL_COPY] }, {}],
    ] as const
  ) {
    const { calls, events } = await sends(setup, overrides);
    const last = events.at(-1)!;
    assert(last.kind === "error");
    assertEquals(last.error.code, code);
    assertEquals(calls.some((call) => /^(get|open)/.test(call)), false);
    if (code === "local_copy_differs") {
      assertStringIncludes(last.error.message, "workflows/workflow-a.yaml");
      assertStringIncludes(last.error.message, "--dry-run");
    }
  }
});

Deno.test("workspacePromote: a copy with many differing files names only the first", async () => {
  const differing = Array.from({ length: 14 }, (_, i) => `models/${i}.yaml`);
  const { events } = await sends({ copies: [{ ...SAME_COPY, differing }] });
  const last = events.at(-1)!;
  assert(last.kind === "error");
  assertStringIncludes(last.error.message, "and 4 more");
});

Deno.test("workspacePromote: a copy that could not be compared is sent", async () => {
  const { events } = await sends({
    collected: here(behavior("dns", "a")),
    copies: [{
      status: "unchecked",
      directory: null,
      differing: [],
      missing: [],
    }],
  });
  assertEquals(outcomeOf(events).sent.length, 1);
});

Deno.test("workspacePromote: with nothing to send nobody is asked, and what is in sync is recorded", async () => {
  const same = behavior("same", "a");
  const { calls, events, started } = await sends({
    collected: here(same),
    server: [same],
  });
  assertEquals(calls.includes("confirm"), false);
  assertEquals(outcomeOf(events).sent, []);
  assertEquals([...started[0].sent.keys()], ["behavior:same"]);
});

Deno.test("workspacePromote: a refused --send sends nothing and fails, in a dry run too", async () => {
  for (const dryRun of [true, false]) {
    const { events, fake, calls } = await sends({
      collected: here(behavior("dns", "a"), behavior("fine", "a")),
      server: [behavior("dns", "b")],
    }, { dryRun, send: ["behavior:fine", "behavior:none"] });
    const data = completedOf(events);
    assertEquals(data.refusedSends, [
      { key: "behavior:fine", reason: "not_sendable_state" },
      { key: "behavior:none", reason: "unknown_item" },
    ]);
    assertEquals(promoteFailed(data), true);
    assertEquals(fake.writes, []);
    assertEquals(calls.includes("start record"), false);
  }
});

Deno.test("workspacePromote: a change that could not be sent fails, and a notice does not", async () => {
  const conflict = await sends({
    collected: here(behavior("dns", "a"), behavior("fine", "a")),
    server: [behavior("dns", "b")],
  });
  const data = outcomeOf(conflict.events);
  assertEquals(data.sent.map(({ key }) => key), ["behavior:fine"]);
  assertEquals(promoteFailed(data), true);

  const unloaded = await sends({
    collected: {
      ok: true,
      collection: collection([behavior("dns", "a")], {
        local: {
          items: [behavior("dns", "a")],
          held: new Map([["behavior:dns", "type_not_loaded"]]),
          dependencies: new Map(),
        },
      }),
    },
  });
  assertEquals(promoteFailed(outcomeOf(unloaded.events)), true);

  const old = behavior("dns", "old");
  const notice = await sends({
    record: found([old]),
    collected: here(old),
    server: [behavior("dns", "theirs")],
  }, { existing: false });
  assertEquals(promoteFailed(outcomeOf(notice.events)), false);
});

Deno.test("workspacePromote: a refused owed reload fails the promote", async () => {
  const ext = PromotionItem.extension("@acme/tools", "2026.01.02.1");
  const fake = new FakePromotionServer([ext]);
  fake.fail = (call) => call === "reload" ? "refused" : undefined;
  const { events } = await sends({
    fake,
    record: found(),
    collected: here(ext),
  }, { existing: false });
  const data = outcomeOf(events);
  assert(data.reloadRefused !== null);
  assertEquals(data.stopped, null);
  assertEquals(promoteFailed(data), true);
});

Deno.test("workspacePromote: a stop is data that says what was sent, and fails", async () => {
  const { events } = await sends({
    collected: here(behavior("a", "a"), behavior("b", "a")),
    reader: {
      editBehavior: ({ name }) =>
        name === "b"
          ? Promise.reject(new PromotionRefusedError("no", "unauthorized"))
          : Promise.resolve(),
    },
  });
  const data = outcomeOf(events);
  assertEquals(data.sent.map(({ key }) => key), ["behavior:a"]);
  assertEquals(data.stopped?.key, "behavior:b");
  assertEquals(promoteFailed(data), true);
});

Deno.test("workspacePromote: another --name is refused before any request while the record's server workspace has pending pauses", async () => {
  for (const dryRun of [false, true]) {
    const record = startedRecord();
    record.addPendingPause({ workflow: "nightly", serverWorkflowId: "old" });
    const h = harness({
      copies: [SAME_COPY],
      record: { kind: "found", record },
      collected: here(behavior("dns", "a")),
    });
    const error = await assertErrors(
      workspacePromote(
        ctx,
        h.deps,
        input({ dryRun, requestedName: "other" }),
      ),
      "pauses_pending_elsewhere",
    );
    assertStringIncludes(error.message, '"nightly"');
    assertStringIncludes(error.message, "--name edge");
    assertStringIncludes(error.message, "--drop-pause");
    assertEquals(h.calls.includes("get other"), false);
    assertEquals(h.started, []);
  }
});

Deno.test("workspacePromote: another --name starts a record once the old pauses are dropped", async () => {
  const record = startedRecord();
  record.addPendingPause({ workflow: "nightly", serverWorkflowId: "old" });
  const { events, started } = await sends({
    record: { kind: "found", record },
    collected: here(behavior("dns", "a")),
  }, { requestedName: "other", dropPauses: ["nightly"] });
  const data = outcomeOf(events);
  assertEquals(data.droppedPauses, ["nightly"]);
  assertEquals(data.lostPauses, null);
  assertEquals(started[0].serverName, "other");
});

Deno.test("workspacePromote: a replaced record of another repo and another server workspace names its pauses lost, settles none of them, and fails", async () => {
  const stored = PromotionRecord.start({
    workspace: "edge",
    serverAddress: "https://serve.example",
    repoId: "an-earlier-repo",
    serverName: "old",
  });
  stored.addPendingPause({ workflow: "nightly", serverWorkflowId: "w-old" });
  const { events, started, fake } = await sends({
    record: { kind: "other_repo" },
    stored,
    collected: here(behavior("dns", "a")),
  });
  const lost = {
    serverWorkspace: "old",
    workspaceTarget: " --server https://serve.example/w/old",
    workflows: ["nightly"],
  };
  assertEquals(
    events.filter(({ kind }) => kind === "pauses_lost"),
    [{ kind: "pauses_lost", ...lost }],
  );
  const data = outcomeOf(events);
  assertEquals(data.lostPauses, lost);
  assertEquals(data.settledPauses, []);
  assertEquals(promoteFailed(data), true);
  assertEquals(started[0].serverName, "edge");
  assertEquals(started[0].pendingPauses, []);
  assertEquals(fake.calls.includes("readSchedule nightly"), false);
});

function otherRepoRecord(serverWorkflowId: string): PromotionRecord {
  const stored = PromotionRecord.start({
    workspace: "edge",
    serverAddress: "https://serve.example",
    repoId: "an-earlier-repo",
    serverName: "edge",
  });
  stored.addPendingPause({ workflow: "nightly", serverWorkflowId });
  return stored;
}

Deno.test("workspacePromote: a record of another repo for the same server workspace hands on its pending pause, which is settled once the record starts", async () => {
  const nightly = workflow("nightly", { schedule: "0 3 * * *" });
  const fake = new FakePromotionServer([nightly]);
  const { events, started } = await sends({
    fake,
    record: { kind: "other_repo" },
    stored: otherRepoRecord(fake.idOf("workflow:nightly")),
    collected: here(nightly),
  });
  assertEquals(events.some(({ kind }) => kind === "pauses_lost"), false);
  const kinds = events.map(({ kind }) => kind);
  assertEquals(kinds.indexOf("planned") < kinds.indexOf("pauses"), true);
  const data = outcomeOf(events);
  assertEquals(data.lostPauses, null);
  assertEquals(data.settledPauses.map(({ outcome }) => outcome), ["paused"]);
  assertEquals(fake.writes.includes("pause nightly"), true);
  assertEquals(started[0].pendingPauses, []);
  assertEquals(promoteFailed(data), false);
});

Deno.test("workspacePromote: a handed-on pause that cannot be paused stops before anything is sent, and stays recorded", async () => {
  const nightly = workflow("nightly", { schedule: "0 3 * * *" });
  const fake = new FakePromotionServer([nightly]);
  fake.fail = (call) => call === "pause nightly" ? "lost_before" : undefined;
  const id = fake.idOf("workflow:nightly");
  const h = harness({
    copies: [SAME_COPY],
    fake,
    record: { kind: "other_repo" },
    stored: otherRepoRecord(id),
    collected: here(nightly, behavior("dns", "a")),
  });
  const error = await assertErrors(
    workspacePromote(ctx, h.deps, input({ dryRun: false })),
    "lost",
  );
  assertStringIncludes(error.message, "may be running");
  assertEquals(h.started[0].pendingPauses, [
    { workflow: "nightly", serverWorkflowId: id },
  ]);
  assertEquals(
    fake.writes.filter((write) => !write.startsWith("pause")),
    [],
  );
});

Deno.test("workspacePromote: pending pauses are settled and said before the diff is shown", async () => {
  const nightly = workflow("nightly", { schedule: "0 3 * * *" });
  for (const kept of [false, true]) {
    const fake = new FakePromotionServer([nightly]);
    if (kept) {
      fake.fail = (call) =>
        call === "readSchedule nightly" ? "refused" : undefined;
    }
    const record = startedRecord([nightly]);
    record.addPendingPause({
      workflow: "nightly",
      serverWorkflowId: fake.idOf("workflow:nightly"),
    });
    const { events } = await sends({
      fake,
      record: { kind: "found", record },
      collected: here(nightly),
    }, { existing: false });
    const kinds = events.map(({ kind }) => kind);
    assertEquals(kinds.indexOf("pauses") < kinds.indexOf("planned"), true);
    const planned = events.find((event) => event.kind === "planned");
    assert(planned?.kind === "planned");
    assertEquals(planned.data.pendingPauses, []);
    assertEquals(
      outcomeOf(events).settledPauses.map(({ outcome }) => outcome),
      [kept ? "kept" : "paused"],
    );
    assertEquals(
      fake.calls.indexOf("listSchedules") <
        fake.calls.indexOf("listExtensions"),
      true,
    );
  }
});

Deno.test("workspacePromote: a dry run shows pending pauses and settles none", async () => {
  const record = startedRecord();
  record.addPendingPause({ workflow: "nightly", serverWorkflowId: "x" });
  const { events, fake } = await sends(
    { record: { kind: "found", record } },
    { dryRun: true, existing: false },
  );
  assertEquals(completedOf(events).pendingPauses, ["nightly"]);
  assertEquals(record.pendingPauses.length, 1);
  assertEquals(fake.writes, []);
});

Deno.test("workspacePromote: --drop-pause drops before any request, and refuses one that is not pending", async () => {
  const record = startedRecord();
  record.addPendingPause({ workflow: "nightly", serverWorkflowId: "x" });
  const unknown = await sends(
    { record: { kind: "found", record } },
    { dropPauses: ["other"] },
  );
  const last = unknown.events.at(-1)!;
  assertEquals(last.kind === "error" && last.error.code, "pause_not_pending");
  assertEquals(unknown.calls, []);

  const dropped = await sends(
    { record: { kind: "found", record } },
    { dropPauses: ["nightly", "nightly"], existing: false },
  );
  assertEquals(outcomeOf(dropped.events).droppedPauses, ["nightly"]);
  assertEquals(record.pendingPauses, []);
  assertEquals(dropped.fake.calls.includes("readSchedule nightly"), false);
});

Deno.test("workspacePromote: names the vault keys the server lacks, and the vaults it could not compare", async () => {
  const fake = new FakePromotionServer([vault("there")]);
  fake.vaultKeys.set("there", ["token"]);
  fake.fail = (call) => call === "listVaultKeys denied" ? "refused" : undefined;
  const { events } = await sends({
    fake,
    collected: here(
      vault("there"),
      vault("new"),
      vault("denied"),
      vault("bad"),
    ),
    localKeys: (name) => {
      if (name === "bad") throw new Error("hunter2");
      return ["token", "cert"];
    },
  });
  const data = outcomeOf(events);
  assertEquals(data.missingVaultKeys, [
    { vault: "new", keys: ["token", "cert"] },
    { vault: "there", keys: ["cert"] },
  ]);
  assertEquals(data.uncheckedVaults, ["bad", "denied"]);
  assertEquals(JSON.stringify(data).includes("hunter2"), false);
  assertEquals(promoteFailed(data), false);
});

const NOT_FOUND = new PromotionRefusedError(
  "No hosted workspace.",
  "not_found",
);

function stepsOf(events: readonly WorkspacePromoteEvent[]): string[] {
  return events.flatMap((event) =>
    event.kind === "workspace" ? [event.step] : []
  );
}

function inOrder(calls: readonly string[], ...expected: string[]): void {
  const at = expected.map((call) => calls.indexOf(call));
  assertEquals(at.includes(-1), false, `${expected} in ${calls}`);
  assertEquals([...at].sort((a, b) => a - b), at, `${expected} in ${calls}`);
}

Deno.test("workspacePromote: a dry run plans a workspace the server lacks as new, and creates nothing", async () => {
  const { deps, calls } = harness({
    hosted: NOT_FOUND,
    collected: here(behavior("dns", "a"), workflow("nightly")),
  });
  const data = completedOf(
    await collect(workspacePromote(ctx, deps, input({ existing: false }))),
  );
  assert(data.dryRun);
  assertEquals(data.creates, true);
  assertEquals(data.items.map(({ action }) => action !== "none"), [
    true,
    true,
  ]);
  assertEquals(
    calls.filter((call) => /^(create|resume|open|start)/.test(call)),
    [],
  );
});

Deno.test("workspacePromote: the first promote asks, starts the record, creates, starts and waits for the workspace, then sends", async () => {
  const { calls, events, started } = await sends({
    hosted: NOT_FOUND,
    later: [{ state: "starting" }, { state: "ready" }],
    collected: here(behavior("dns", "a")),
  }, { existing: false });
  inOrder(
    calls,
    "confirm",
    "start record",
    "create edge",
    "resume edge",
    "open https://serve.example/w/edge",
  );
  assertEquals(calls.filter((call) => call === "get edge").length, 3);
  assertEquals(stepsOf(events), ["created", "resumed", "waiting", "ready"]);
  const data = outcomeOf(events);
  assertEquals([data.creates, data.created, data.resumed], [true, true, true]);
  assertEquals(data.sent.map(({ key }) => key), ["behavior:dns"]);
  assertEquals([...started[0].sent.keys()], ["behavior:dns"]);
  assertEquals(promoteFailed(data), false);
});

Deno.test("workspacePromote: a first promote the person declines creates nothing and starts no record", async () => {
  const { calls, events } = await sends({
    hosted: NOT_FOUND,
    collected: here(behavior("dns", "a")),
    confirm: () => false,
  }, { existing: false });
  assertEquals(outcomeOf(events).declined, true);
  assertEquals(
    calls.filter((call) => /^(create|resume|start)/.test(call)),
    [],
  );
});

Deno.test("workspacePromote: a create the server refuses puts back the record it replaced, and nothing more is asked", async () => {
  for (const code of ["unauthorized", "host_error"]) {
    const old = startedRecord([behavior("dns", "old")]);
    const h = harness({
      copies: [SAME_COPY],
      hosted: NOT_FOUND,
      record: { kind: "found", record: old },
      created: new PromotionRefusedError(`said ${code}`, code),
      collected: here(behavior("dns", "a")),
    });
    const { message } = await assertErrors(
      workspacePromote(ctx, h.deps, input({ dryRun: false })),
      code,
    );
    assertStringIncludes(message, `said ${code}`);
    assertEquals(h.abandoned, [old]);
    assertEquals(
      h.calls.filter((call) => /^(resume|open)/.test(call)),
      [],
    );
  }
});

Deno.test("workspacePromote: a create refused because the name was just taken removes the record, so it neither vouches for the other workspace nor lets --existing start it", async () => {
  const old = startedRecord([behavior("dns", "old")]);
  const h = harness({
    copies: [SAME_COPY],
    hosted: NOT_FOUND,
    record: { kind: "found", record: old },
    created: new PromotionRefusedError("said already_exists", "already_exists"),
    collected: here(behavior("dns", "a")),
  });
  const { message } = await assertErrors(
    workspacePromote(ctx, h.deps, input({ dryRun: false })),
    "already_exists",
  );
  assertStringIncludes(
    message,
    "If that workspace is yours, run this again with --existing",
  );
  assertEquals(h.abandoned, [null]);
  assertEquals(
    h.calls.filter((call) => /^(resume|open)/.test(call)),
    [],
  );
});

Deno.test("workspacePromote: a create under another name refused because that name was just taken puts back the record of the first name", async () => {
  const old = startedRecord([behavior("dns", "old")]);
  const h = harness({
    copies: [SAME_COPY],
    hosted: NOT_FOUND,
    record: { kind: "found", record: old },
    created: new PromotionRefusedError("said already_exists", "already_exists"),
    collected: here(behavior("dns", "a")),
  });
  await assertErrors(
    workspacePromote(
      ctx,
      h.deps,
      input({ dryRun: false, requestedName: "edge-2", existing: false }),
    ),
    "already_exists",
  );
  assertEquals(h.abandoned, [old]);
});

Deno.test("workspacePromote: a create whose reply was lost keeps its record, so the next run asks the server", async () => {
  const h = harness({
    copies: [SAME_COPY],
    hosted: NOT_FOUND,
    created: new UserError("lost", "connection_lost"),
    collected: here(behavior("dns", "a")),
  });
  await assertErrors(
    workspacePromote(ctx, h.deps, input({ dryRun: false })),
    "connection_lost",
  );
  assertEquals(h.calls.includes("abandon record"), false);
  assertEquals(h.started.length, 1);
});

Deno.test("workspacePromote: a caller who may create and not start stops after the create with the command an admin runs, and keeps the record", async () => {
  for (
    const [code, who] of [
      ["unauthorized", "admin on workspace:edge"],
      ["operator_workspace", "root's admins"],
    ]
  ) {
    const h = harness({
      copies: [SAME_COPY],
      hosted: NOT_FOUND,
      resumed: new PromotionRefusedError(`said ${code}`, code),
      collected: here(behavior("dns", "a")),
    });
    const events = await collect(
      workspacePromote(ctx, h.deps, input({ dryRun: false })),
    );
    const last = events.at(-1)!;
    assert(last.kind === "error");
    assertEquals(last.error.code, "workspace_not_started");
    assertStringIncludes(last.error.message, who);
    assertStringIncludes(last.error.message, `said ${code}`);
    assertStringIncludes(
      last.error.message,
      "swamp serve workspace resume edge --server https://serve.example",
    );
    assertStringIncludes(last.error.message, "run this same command again");
    assertEquals(stepsOf(events), ["created"]);
    assertEquals(h.calls.includes("abandon record"), false);
    assertEquals(h.started.length, 1);
  }
});

Deno.test("workspacePromote: the wait stops on a failed or removed workspace, and at its deadline", async () => {
  for (
    const [later, text] of [
      [{ state: "failed", reason: "it exited" }, "has failed (it exited)"],
      [{ state: "ready", wanted: "deleted" }, "is being removed"],
      [{ state: "stopped", wanted: "suspended" }, "is suspended"],
      [{ state: "starting" }, "not ready within 180 seconds (starting)"],
      [{ state: "backoff" }, "not ready within 180 seconds (backoff)"],
      [NOT_FOUND, "was removed from the server"],
    ] as const
  ) {
    const h = harness({
      copies: [SAME_COPY],
      hosted: NOT_FOUND,
      later: [later],
      collected: here(behavior("dns", "a")),
    });
    const { message } = await assertErrors(
      workspacePromote(ctx, h.deps, input({ dryRun: false })),
      "workspace_not_ready",
    );
    assertStringIncludes(message, text);
    assertEquals(h.calls.some((call) => call.startsWith("open")), false);
    assertEquals(h.started.length, 1);
  }
});

Deno.test("workspacePromote: a workspace in the record is started when suspended, waited for when starting, and left as it is when ready", async () => {
  for (
    const [hosted, resumed, steps] of [
      [{ state: "stopped", wanted: "suspended" }, true, [
        "resumed",
        "waiting",
        "ready",
      ]],
      [{ state: null, wanted: "active" }, false, ["waiting", "ready"]],
      [{ state: "backoff", wanted: "active" }, false, ["waiting", "ready"]],
      [{ state: "ready", wanted: "active" }, false, []],
      [{ state: "ready", wanted: null }, false, []],
      [{ state: "starting", wanted: null }, false, ["waiting", "ready"]],
    ] as const
  ) {
    const { calls, events } = await sends({
      record: found(),
      hosted,
      later: [{}],
      collected: here(behavior("dns", "a")),
    }, { existing: false });
    const data = outcomeOf(events);
    assertEquals(data.resumed, resumed);
    assertEquals([data.creates, data.created], [false, false]);
    assertEquals(calls.includes("resume edge"), resumed);
    assertEquals(calls.includes("create edge"), false);
    assertEquals(stepsOf(events), [...steps]);
  }
});

Deno.test("workspacePromote: a workspace in the record is not started by a dry run, nor when it failed or is being removed", async () => {
  for (
    const [hosted, dryRun] of [
      [{ state: "stopped", wanted: "suspended" }, true],
      [{ state: "failed", wanted: "active" }, false],
      [{ state: "ready", wanted: "deleted" }, false],
    ] as const
  ) {
    const { calls } = await refuses("workspace_not_ready", {
      copies: [SAME_COPY],
      record: found(),
      hosted,
    }, { existing: false, dryRun });
    assertEquals(calls.includes("resume edge"), false);
  }
});

Deno.test("workspacePromote: a host on this machine refuses the workspace's own name, whatever --existing says, and takes another", async () => {
  const operator = { owner: "operator" as const };
  for (const existing of [true, false]) {
    const { message, calls } = await refuses("same_machine_host", {
      hosted: operator,
    }, { existing, hostOnThisMachine: true });
    assertStringIncludes(message, "--name");
    assertEquals(calls.some((call) => call.startsWith("open")), false);
  }
  const renamed = await completes({ hosted: NOT_FOUND }, {
    existing: false,
    hostOnThisMachine: true,
    requestedName: "edge-2",
  });
  assertEquals(renamed.creates, true);
  for (
    const [hosted, onThisMachine] of [
      [operator, false],
      [{ owner: "host" as const }, true],
      [{ owner: null }, true],
    ] as const
  ) {
    await refuses("already_exists", { hosted }, {
      existing: false,
      hostOnThisMachine: onThisMachine,
    });
  }
});

Deno.test("workspacePromote: a recorded workspace removed from the server is created again, and its pending pause is settled after the send", async () => {
  const nightly = workflow("nightly");
  const old = startedRecord([behavior("dns", "a")]);
  old.addPendingPause({ workflow: "nightly", serverWorkflowId: "gone" });
  const { events, started } = await sends({
    hosted: NOT_FOUND,
    later: [{}],
    record: { kind: "found", record: old },
    collected: here(nightly),
  }, { existing: false });
  const data = outcomeOf(events);
  assertEquals(data.created, true);
  assertEquals(data.sent.map(({ key }) => key), ["workflow:nightly"]);
  assertEquals(data.settledPauses.map(({ outcome }) => outcome), ["replaced"]);
  assertEquals(
    started[0].pendingPauses.some(({ serverWorkflowId }) =>
      serverWorkflowId === "gone"
    ),
    false,
  );
  const kinds = events.map(({ kind }) => kind);
  assert(kinds.lastIndexOf("workspace") < kinds.indexOf("pauses"));
});

function pendingRecord(): PromotionRecordRead {
  return {
    kind: "found",
    record: PromotionRecord.start({
      workspace: "edge",
      serverAddress: "https://serve.example",
      repoId: "repo-1",
      serverName: "edge",
      createPending: true,
    }),
  };
}

Deno.test("workspacePromote: the first promote asks about the create, and its record is pending only until the create is confirmed", async () => {
  const { started, questions } = await sends({
    hosted: NOT_FOUND,
    later: [{}],
    collected: here(behavior("dns", "a")),
  }, { existing: false });
  assertEquals(questions, [{ kind: "create", name: "edge" }]);
  assertEquals(started[0].createPending, false);

  const lost = harness({
    copies: [SAME_COPY],
    hosted: NOT_FOUND,
    created: new UserError("lost", "connection_lost"),
    collected: here(behavior("dns", "a")),
  });
  await assertErrors(
    workspacePromote(ctx, lost.deps, input({ dryRun: false })),
    "connection_lost",
  );
  assertEquals(lost.started[0].createPending, true);
});

Deno.test("workspacePromote: a pending record does not stand for --existing when the workspace exists, and a create it never made is made again", async () => {
  const { message, calls } = await refuses("already_exists", {
    copies: [SAME_COPY],
    record: pendingRecord(),
    hosted: { state: "stopped", wanted: "suspended" },
  }, { existing: false, dryRun: false });
  assertStringIncludes(message, "stopped before the server confirmed");
  assertEquals(calls.includes("resume edge"), false);

  const claimed = await sends({
    record: pendingRecord(),
    hosted: { state: "stopped", wanted: "suspended" },
    later: [{}],
    collected: here(behavior("dns", "a")),
  }, { existing: true, yes: true });
  const data = outcomeOf(claimed.events);
  assertEquals([data.created, data.resumed], [false, true]);
  assertEquals(claimed.started.length, 1);
  assertEquals(claimed.started[0].createPending, false);

  const remade = await sends({
    record: pendingRecord(),
    hosted: NOT_FOUND,
    later: [{}],
    collected: here(behavior("dns", "a")),
  }, { existing: false });
  assertEquals(outcomeOf(remade.events).created, true);
  assertEquals(remade.calls.includes("create edge"), true);
});

Deno.test("workspacePromote: a suspended workspace in the record is started only once the person says yes", async () => {
  const suspended = { state: "stopped", wanted: "suspended" } as const;
  const declined = await sends({
    record: found(),
    hosted: suspended,
    collected: here(behavior("dns", "a")),
    confirm: ({ kind }) => kind !== "start",
  }, { existing: false });
  assertEquals(declined.questions, [{ kind: "start", name: "edge" }]);
  assertEquals(declined.calls.includes("resume edge"), false);
  assertEquals(declined.events.at(-1), {
    kind: "start_declined",
    name: "edge",
    droppedPauses: [],
  });
  assertEquals(declined.calls.some((call) => call.startsWith("open")), false);

  const yes = await sends({
    record: found(),
    hosted: suspended,
    later: [{}],
    collected: here(behavior("dns", "a")),
  }, { existing: false, yes: true });
  assertEquals(yes.questions, []);
  assertEquals(outcomeOf(yes.events).resumed, true);

  const { message } = await refuses("workspace_not_ready", {
    record: found(),
    hosted: suspended,
  }, { existing: false });
  assertStringIncludes(message, "A promote without --dry-run starts it");
});

Deno.test("workspacePromote: a refused create stays the error when its record cannot be put back, or has moved on", async () => {
  for (
    const setup of [
      { abandonFails: new UserError("disk full", "disk_full") },
      { untouched: false },
    ]
  ) {
    const h = harness({
      copies: [SAME_COPY],
      hosted: NOT_FOUND,
      created: new PromotionRefusedError("said unauthorized", "unauthorized"),
      collected: here(behavior("dns", "a")),
      ...setup,
    });
    const { message } = await assertErrors(
      workspacePromote(ctx, h.deps, input({ dryRun: false })),
      "unauthorized",
    );
    assertEquals(
      message.includes("could not be put back: disk full"),
      "abandonFails" in setup,
    );
  }
});

Deno.test("workspacePromote: after its own resume of a failed workspace, the wait outlasts the failure the host still reports, and stops on a new one", async () => {
  const failedAndSuspended = {
    state: "failed",
    wanted: "suspended",
    reason: "old",
  } as const;
  const stale = { state: "failed", wanted: "active", reason: "old" } as const;
  const recovered = await sends({
    record: found(),
    hosted: failedAndSuspended,
    later: [stale, { state: "starting", wanted: "active" }, {}],
    collected: here(behavior("dns", "a")),
  }, { existing: false, yes: true });
  assertEquals(outcomeOf(recovered.events).resumed, true);

  for (
    const [later, text] of [
      [
        [stale, { state: "starting", wanted: "active" }, {
          state: "failed",
          wanted: "active",
          reason: "new",
        }],
        "has failed (new)",
      ],
      [[stale], "not ready within 180 seconds (failed)"],
      [[stale, { state: "failed", wanted: "suspended" }], "is suspended"],
    ] as const
  ) {
    const { message } = await refuses("workspace_not_ready", {
      copies: [SAME_COPY],
      record: found(),
      hosted: failedAndSuspended,
      later: [...later],
    }, { existing: false, yes: true, dryRun: false });
    assertStringIncludes(message, text);
  }
});

Deno.test("workspacePromote: pauses dropped by hand are reported when the person declines to start the workspace", async () => {
  const record = startedRecord([]);
  record.addPendingPause({ workflow: "nightly", serverWorkflowId: "wf-1" });
  const declined = await sends({
    record: { kind: "found", record },
    hosted: { state: "stopped", wanted: "suspended" },
    collected: here(behavior("dns", "a")),
    confirm: ({ kind }) => kind !== "start",
  }, { existing: false, dropPauses: ["nightly"] });
  assertEquals(declined.events.slice(-2), [
    { kind: "pauses", settled: [], dropped: ["nightly"] },
    { kind: "start_declined", name: "edge", droppedPauses: ["nightly"] },
  ]);
});

Deno.test("workspacePromote: a workspace nothing here can sign in to is neither created nor started, nor asked about, and a dry run says so too", async () => {
  const gap = "Authentication failed — run: swamp auth server-login";
  for (
    const [setup, overrides, would] of [
      [{ hosted: NOT_FOUND }, { dryRun: false, existing: false }, "created"],
      [{ hosted: NOT_FOUND }, { dryRun: true, existing: false }, "created"],
      [
        { record: found(), hosted: { state: "stopped", wanted: "suspended" } },
        { dryRun: false, existing: false },
        "started",
      ],
    ] as const
  ) {
    const h = harness({
      copies: [SAME_COPY],
      collected: here(behavior("dns", "a")),
      signInGap: gap,
      ...setup,
    });
    const { message } = await assertErrors(
      workspacePromote(ctx, h.deps, input(overrides)),
      "workspace_sign_in_required",
    );
    assertStringIncludes(message, `would be ${would}`);
    assertStringIncludes(message, gap);
    assertEquals(
      h.calls.filter((call) => /^(confirm|create|resume|open)/.test(call)),
      [],
    );
    assertEquals(h.started.length, 0);
  }

  const ready = harness({
    record: found(),
    collected: here(behavior("dns", "a")),
    signInGap: gap,
  });
  await collect(
    workspacePromote(ctx, ready.deps, input({ existing: false })),
  );
  assertEquals(ready.calls.some((call) => call.startsWith("sign-in")), false);
});

Deno.test("workspacePromote: a dry run waits for a workspace in the record that is starting, as a promote would, and starts nothing", async () => {
  const h = harness({
    copies: [SAME_COPY],
    record: found(),
    hosted: { state: "starting", wanted: "active" },
    later: [{ state: null, wanted: "active" }, {}],
    collected: here(behavior("dns", "a")),
  });
  const events = await collect(
    workspacePromote(ctx, h.deps, input({ existing: false })),
  );
  assertEquals(stepsOf(events), ["waiting", "ready"]);
  assertEquals(completedOf(events).dryRun, true);
  assertEquals(
    h.calls.filter((call) => /^(confirm|create|resume)/.test(call)),
    [],
  );
});
