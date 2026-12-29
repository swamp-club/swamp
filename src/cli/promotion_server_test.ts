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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import fc from "fast-check";
import { UserError } from "../domain/errors.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import type { PromotionServer } from "../libswamp/workspace/promotion_server.ts";
import {
  createPromotionHost,
  createPromotionServer,
  WRONG_WORKFLOW_PAUSED_CODE,
  WRONG_WORKSPACE_CODE,
} from "./promotion_server.ts";
import type {
  PromotionRequest,
  PromotionSession,
} from "./promotion_session.ts";

interface Recorded extends PromotionRequest {
  timeoutMs?: number;
}

function fakeSession(reply: unknown) {
  const sent: Recorded[] = [];
  let closed = 0;
  const session = {
    server: "ws://swamp.test",
    request: (request: PromotionRequest, options: { timeoutMs?: number }) => {
      sent.push({ ...request, ...options });
      return Promise.resolve(reply);
    },
    close: () => {
      closed++;
      return Promise.resolve();
    },
  } as unknown as PromotionSession;
  return { session, sent, closed: () => closed };
}

const REF = { id: "id-1", name: "dns" };
const CREATED = { data: { name: "dns", type: "t", path: "p", typeName: "T" } };
const EDITED = {
  data: { ...CREATED.data, editType: "definition", status: "updated" },
};
const PULLED = {
  name: "@a/b",
  version: "2026.01.01.1",
  integrityStatus: "verified",
  platforms: [],
  binaries: [],
  safetyWarnings: [],
  missingSourceFiles: [],
  dependencies: [],
  extractedFiles: [],
  skillFiles: [],
  dependencyResults: [],
};

Deno.test("createPromotionServer: each method sends its request", async () => {
  const cases: [
    (server: PromotionServer) => Promise<unknown>,
    unknown,
    Recorded,
  ][] = [
    [
      (s) => s.listBehaviors(),
      { data: { results: [] } },
      { type: "model.search", payload: { includeInternal: true } },
    ],
    [
      (s) => s.listWorkflows(),
      { data: { results: [] } },
      { type: "workflow.search" },
    ],
    [
      (s) => s.listVaults(),
      { data: { results: [] } },
      { type: "vault.search" },
    ],
    [
      (s) => s.listExtensions(),
      { data: { extensions: [] } },
      { type: "extension.list" },
    ],
    [
      (s) => s.readBehavior({ ...REF, type: "t" }),
      { data: { ...REF, type: "t" } },
      {
        type: "model.get",
        payload: { modelIdOrName: "id-1", withDefinition: true },
      },
    ],
    [
      (s) => s.readWorkflow(REF, { behaviors: [], workflows: [] }),
      { data: REF },
      {
        type: "workflow.get",
        payload: { workflowIdOrName: "id-1", withDefinition: true },
      },
    ],
    [
      (s) => s.createBehavior("t", "dns"),
      CREATED,
      { type: "model.create", payload: { typeArg: "t", name: "dns" } },
    ],
    [
      (s) => s.editBehavior(REF, { name: "dns" }),
      EDITED,
      {
        type: "model.edit",
        payload: { modelIdOrName: "id-1", content: '{"name":"dns"}' },
      },
    ],
    [
      (s) => s.createWorkflow("dns"),
      CREATED,
      { type: "workflow.create", payload: { name: "dns" } },
    ],
    [
      (s) => s.editWorkflow(REF, { name: "dns" }),
      EDITED,
      {
        type: "workflow.edit",
        payload: { workflowIdOrName: "id-1", content: '{"name":"dns"}' },
      },
    ],
    [
      (s) => s.createVault("t", "dns"),
      CREATED,
      { type: "vault.create", payload: { vaultType: "t", name: "dns" } },
    ],
    [
      (s) => s.listVaultKeys("dns"),
      { data: { vaultName: "dns", vaultType: "t", count: 0, secretKeys: [] } },
      { type: "vault.list-keys", payload: { vaultName: "dns" } },
    ],
    [
      (s) =>
        s.pullExtension({
          name: "@a/b",
          version: "2026.01.01.1",
          channel: "beta",
          force: true,
        }),
      { data: PULLED },
      {
        type: "extension.pull",
        payload: {
          extensionName: "@a/b@2026.01.01.1",
          channel: "beta",
          force: true,
        },
        timeoutMs: 300_000,
      },
    ],
    [
      (s) => s.reload(),
      { success: true, reloadedCount: 1, errors: [] },
      { type: "serve.reload" },
    ],
    [
      (s) => s.listSchedules(),
      { data: { schedules: [] } },
      { type: "workflow.schedule.list" },
    ],
    [
      (s) => s.pauseSchedule(REF, "promoted"),
      { data: { workflowId: "id-1", workflowName: "dns" } },
      {
        type: "workflow.schedule.pause",
        payload: { workflowIdOrName: "id-1", reason: "promoted" },
      },
    ],
  ];
  for (const [call, reply, expected] of cases) {
    const { session, sent } = fakeSession(reply);
    await withMockedEnv(
      { SWAMP_SERVE_TIMEOUT_MS: undefined },
      () => call(createPromotionServer(session)),
    );
    assertEquals(sent, [expected]);
  }
});

Deno.test("createPromotionServer: a pull names no channel or force it was not given", async () => {
  const { session, sent } = fakeSession({ data: PULLED });
  await createPromotionServer(session).pullExtension({
    name: "@a/b",
    version: "1",
  });
  assertEquals(sent[0].payload, { extensionName: "@a/b@1" });
});

Deno.test("createPromotionServer: a pull waits longer when SWAMP_SERVE_TIMEOUT_MS says so", async () => {
  for (const [env, expected] of [["1", 300_000], ["400000", 400_000]]) {
    await withMockedEnv({ SWAMP_SERVE_TIMEOUT_MS: env as string }, async () => {
      const { session, sent } = fakeSession({ data: PULLED });
      await createPromotionServer(session).pullExtension({
        name: "@a/b",
        version: "1",
      });
      assertEquals(sent[0].timeoutMs, expected as number);
    });
  }
});

Deno.test("createPromotionServer: a pull says whether the serve reloaded", async () => {
  const pull = async (serveReload: unknown) => {
    const { session } = fakeSession({ data: PULLED, serveReload });
    return await createPromotionServer(session).pullExtension({
      name: "@a/b",
      version: "1",
    });
  };
  assertEquals(await pull(undefined), { reloaded: false, errors: [] });
  assertEquals(await pull({ status: "ok", reloadedCount: 1, errors: [] }), {
    reloaded: true,
    errors: [],
  });
  const failed = await pull({
    status: "failed",
    reloadedCount: 0,
    errors: ["bad\x1b[31m type"],
  });
  assertEquals(failed, { reloaded: false, errors: ["bad type"] });
});

Deno.test("createPromotionServer: a reload the serve does not call a success is not one", async () => {
  for (const success of [false, null, undefined]) {
    const { session } = fakeSession({
      success,
      reloadedCount: 0,
      errors: ["x\x07"],
    });
    assertEquals(await createPromotionServer(session).reload(), {
      reloaded: false,
      errors: ["x"],
    });
  }
});

Deno.test("createPromotionServer: a listing keeps two behaviors of one name and says so", async () => {
  const results = [
    { id: "1", name: "dns", type: "a" },
    { id: "2", name: "dns", type: "b" },
  ];
  const { session } = fakeSession({ data: { results } });
  const listing = await createPromotionServer(session).listBehaviors();
  assertEquals(listing.items, results);
  assertEquals([...listing.duplicated], ["dns"]);
});

Deno.test("createPromotionServer: schedules carry the id and the pause, and a reply without them is refused", async () => {
  const entry = {
    workflowId: "w",
    workflowName: "nightly",
    schedule: null,
    paused: true,
  };
  const { session } = fakeSession({
    data: { schedules: [{ ...entry, orphaned: true }] },
  });
  assertEquals(await createPromotionServer(session).listSchedules(), [entry]);

  for (const field of ["workflowId", "paused"]) {
    const without = Object.fromEntries(
      Object.entries(entry).filter(([key]) => key !== field),
    );
    const { session } = fakeSession({ data: { schedules: [without] } });
    const error = await assertRejects(
      () => createPromotionServer(session).listSchedules(),
      UserError,
    );
    assertEquals(error.code, "malformed_server_reply");
  }
});

Deno.test("createPromotionServer: a read whose reply has no id is refused", async () => {
  const { session } = fakeSession({ data: { name: "dns", jobs: [] } });
  const error = await assertRejects(
    () =>
      createPromotionServer(session).readWorkflow(REF, {
        behaviors: [],
        workflows: [],
      }),
    UserError,
  );
  assertEquals(error.code, "malformed_server_reply");
});

Deno.test("createPromotionServer: a pause of another workflow than the one meant is reported", async () => {
  for (
    const [data, named] of [
      [{ workflowId: "id-1", workflowName: "oth\x1b[31mer" }, '"other"'],
      [{ workflowId: "id-2", workflowName: "dns" }, '"dns"'],
    ] as const
  ) {
    const { session } = fakeSession({ data });
    const error = await assertRejects(
      () => createPromotionServer(session).pauseSchedule(REF, "promoted"),
      UserError,
      named,
    );
    assertEquals(error.code, WRONG_WORKFLOW_PAUSED_CODE);
  }
});

Deno.test("createPromotionServer: an edit's content is the same document as YAML", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(fc.string({ unit: "binary" }), fc.jsonValue()),
      async (content) => {
        const stored = JSON.parse(JSON.stringify(content));
        const { session, sent } = fakeSession(EDITED);
        await createPromotionServer(session).editBehavior(REF, stored);
        const payload = sent[0].payload as Record<string, unknown>;
        assertEquals(parseYaml(payload.content as string), stored);
        assert(!("allowRename" in payload));
      },
    ),
  );
});

Deno.test("createPromotionServer: close closes the session", async () => {
  const { session, closed } = fakeSession(null);
  await createPromotionServer(session).close();
  await createPromotionHost(session).close();
  assertEquals(closed(), 2);
});

const HOSTED = {
  name: "edge",
  address: "https://h/w/edge",
  wanted: "running",
  state: "fai\x07led",
  restarts: 2,
  reason: "crashed\x1b[2J\x07",
};

Deno.test("createPromotionHost: asks for the workspace and prints no control character of its answer", async () => {
  const { session, sent } = fakeSession({ data: HOSTED });
  assertEquals(await createPromotionHost(session).getWorkspace("edge"), {
    name: "edge",
    address: "https://h/w/edge",
    wanted: "running",
    state: "fai led",
    reason: "crashed",
    owner: null,
  });
  assertEquals(sent, [{ type: "workspace.get", payload: { name: "edge" } }]);
});

Deno.test("createPromotionHost: says whose a workspace is only for the two owners a root names", async () => {
  for (
    const [owner, expected] of [
      ["host", "host"],
      ["operator", "operator"],
      ["someone", null],
      [undefined, null],
    ] as const
  ) {
    const { session } = fakeSession({ data: { ...HOSTED, owner } });
    assertEquals(
      (await createPromotionHost(session).getWorkspace("edge")).owner,
      expected,
    );
  }
});

Deno.test("createPromotionHost: creates and resumes on the root, and refuses an answer for another workspace or at another path", async () => {
  const created = { data: { name: "edge", address: "https://h/w/edge" } };
  const { session, sent } = fakeSession(created);
  const host = createPromotionHost({
    ...session,
    server: "https://h",
  } as PromotionSession);
  await host.createWorkspace("edge");
  await host.resumeWorkspace("edge");
  assertEquals(sent.map(({ type, payload }) => ({ type, payload })), [
    { type: "workspace.create", payload: { name: "edge" } },
    { type: "workspace.resume", payload: { name: "edge" } },
  ]);
  await assertRejects(() => host.createWorkspace("../edge"), UserError);
  for (
    const reply of [
      { data: { name: "other", address: "https://h/w/other" } },
      { data: { name: "edge", address: "https://h/elsewhere/w/edge" } },
    ]
  ) {
    const { session: other } = fakeSession(reply);
    const error = await assertRejects(
      () =>
        createPromotionHost(
          { ...other, server: "https://h" } as PromotionSession,
        )
          .createWorkspace("edge"),
      UserError,
    );
    assertEquals(error.code, WRONG_WORKSPACE_CODE);
  }
  const { session: renamed } = fakeSession({
    data: { name: "other", wanted: "active", changedAt: null },
  });
  const error = await assertRejects(
    () => createPromotionHost(renamed).resumeWorkspace("edge"),
    UserError,
  );
  assertEquals(error.code, WRONG_WORKSPACE_CODE);
});

Deno.test("createPromotionHost: refuses a malformed name before sending and an answer for another workspace", async () => {
  const { session, sent } = fakeSession({ data: HOSTED });
  const host = createPromotionHost(session);
  await assertRejects(() => host.getWorkspace("../edge"), UserError);
  assertEquals(sent, []);
  const error = await assertRejects(
    () => host.getWorkspace("other"),
    UserError,
  );
  assertEquals(error.code, WRONG_WORKSPACE_CODE);
});

Deno.test("createPromotionHost: takes a workspace only at the path the address given puts it, whatever the host's name", async () => {
  const ask = (server: string, address: string) => {
    const { session } = fakeSession({ data: { ...HOSTED, address } });
    return createPromotionHost({ ...session, server } as PromotionSession)
      .getWorkspace("edge");
  };
  for (
    const [server, address] of [
      ["http://127.0.0.1:8080", "https://public.example/w/edge"],
      ["http://127.0.0.1:8080", "https://public.example/w/edge/"],
      ["https://h/swamp", "https://h/swamp/w/edge"],
    ]
  ) assertEquals((await ask(server, address)).address, address);
  for (
    const [server, address] of [
      ["https://h/foo", "https://h/w/edge"],
      ["https://h/W/edge", "https://h/w/edge"],
      ["https://h//w//edge", "https://h/w/edge"],
      ["https://h/%77/edge", "https://h/w/edge"],
      ["https://h", "https://h/swamp/w/edge"],
      ["https://h", "not an address"],
      ["https://h", ""],
    ]
  ) {
    const error = await assertRejects(() => ask(server, address), UserError);
    assertEquals(error.code, WRONG_WORKSPACE_CODE);
  }
});
