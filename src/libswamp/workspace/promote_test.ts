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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { ItemDigest } from "../../domain/promotion/item_digest.ts";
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
  workspacePromote,
  type WorkspacePromoteData,
  type WorkspacePromoteDeps,
  type WorkspacePromoteInput,
} from "./promote.ts";
import {
  type PromotionHostedWorkspace,
  promotionListing,
  PromotionRefusedError,
} from "./promotion_server.ts";
import type { PromotionServerReader } from "./read_promotion_server.ts";
import { workspaceCreate } from "./create.ts";
import {
  completed,
  ctx,
  withWorkspaceFixture,
} from "./workspace_test_helpers.ts";

function behavior(name: string, zone: string): PromotionItem {
  return PromotionItem.behavior("test/dns", {
    id: crypto.randomUUID(),
    name,
    version: 1,
    tags: {},
    globalArguments: { zone },
  });
}

function collection(
  items: readonly PromotionItem[],
  overrides: Partial<PromotionCollection> = {},
): PromotionCollection {
  return {
    local: { items, held: new Map(), dependencies: new Map() },
    channels: new Map(),
    unloadedTypes: new Map(),
    refusedPaths: new Map(),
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
};

interface Setup {
  record?: PromotionRecordRead;
  collected?: PromotionCollectionResult;
  hosted?: Partial<PromotionHostedWorkspace> | Error;
  server?: readonly PromotionItem[];
  reader?: Partial<PromotionServerReader>;
}

function harness(setup: Setup = {}) {
  const calls: string[] = [];
  const onServer = setup.server ?? [];
  const named = (kind: string) => onServer.filter((item) => item.kind === kind);
  const deps: WorkspacePromoteDeps = {
    records: {
      find: () => {
        calls.push("record");
        return Promise.resolve(setup.record ?? { kind: "absent" });
      },
    },
    collect: () => {
      calls.push("collect");
      return Promise.resolve(
        setup.collected ?? { ok: true, collection: collection([]) },
      );
    },
    compareLocalCopy: () => {
      calls.push("compare");
      return Promise.resolve(LOCAL_COPY);
    },
    host: {
      getWorkspace: (name) => {
        calls.push(`get ${name}`);
        return setup.hosted instanceof Error
          ? Promise.reject(setup.hosted)
          : Promise.resolve({ ...READY, name, ...setup.hosted });
      },
      close: () => {
        calls.push("close host");
        return Promise.resolve();
      },
    },
    openServer: (address) => {
      calls.push(`open ${address}`);
      return {
        listBehaviors: () =>
          Promise.resolve(
            promotionListing(
              named("behavior").map(({ name }) => ({
                id: name,
                name,
                type: "test/dns",
              })),
            ),
          ),
        listWorkflows: () => Promise.resolve(promotionListing([])),
        listVaults: () => Promise.resolve(promotionListing([])),
        listExtensions: () =>
          Promise.resolve(
            promotionListing(
              named("extension").map(({ name, content }) => ({
                name,
                version: content.version as string,
              })),
            ),
          ),
        readBehavior: ({ id, name }) =>
          Promise.resolve({
            ok: true,
            id,
            item: named("behavior").find((item) => item.name === name)!,
            computed: [],
          }),
        readWorkflow: () => Promise.reject(new Error("none listed")),
        ...setup.reader,
        close: () => {
          calls.push("close server");
          return Promise.resolve();
        },
      };
    },
  };
  return { deps, calls };
}

function input(
  overrides: Partial<WorkspacePromoteInput> = {},
): WorkspacePromoteInput {
  return {
    workspace: "edge",
    repoId: "repo-1",
    serverAddress: "https://serve.example",
    commandTarget: " --server https://serve.example",
    existing: true,
    ...overrides,
  };
}

async function completes(
  setup: Setup,
  overrides: Partial<WorkspacePromoteInput> = {},
): Promise<WorkspacePromoteData> {
  const { deps } = harness(setup);
  const events = await collect(workspacePromote(ctx, deps, input(overrides)));
  const last = events.at(-1)!;
  if (last.kind === "error") throw last.error;
  return last.data;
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
  const record = PromotionRecord.start({
    workspace: "edge",
    serverAddress: "https://serve.example",
    repoId: "repo-1",
    serverName: "edge",
  });
  for (const item of sent) record.setSent(item, ItemDigest.of(item));
  return { kind: "found", record };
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
      ["not_found", "not_found", "swamp serve workspace create edge"],
      ["not_found", "not_found", "run this again with --existing"],
      ["unauthorized", "unauthorized", "cannot tell whether it exists"],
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

Deno.test("workspacePromote: no message names a flag that does not exist yet", async () => {
  const { message } = await refuses(
    "already_exists",
    {},
    { existing: false },
  );
  for (const flag of ["--send", "--yes", "--drop-pause"]) {
    assertEquals(message.includes(flag), false);
  }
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
