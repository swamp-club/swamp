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
import { z } from "zod";
import { modelSearchAction } from "../src/cli/commands/model_search.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { captureLog } from "../src/presentation/renderers/search_list_test_helpers.ts";
import { ModelSearchReplySchema } from "../src/serve/reply_schemas.ts";
import { UserError } from "../src/domain/errors.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { GrantBasedAccessDecisionService } from "../src/domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../src/domain/access/policy_snapshot.ts";
import {
  createConditionEvaluator,
  type PolicySnapshotLoader,
} from "../src/domain/access/policy_snapshot_loader.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { LifecycleDefinition } from "../src/domain/models/lifecycle.ts";
import { writeLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { validateServerRequest } from "../src/serve/connection.ts";
import { handleModelSearch } from "../src/serve/handlers/model_handlers.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { initializeTestRepo, withTerminalStdin } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

const PRINCIPAL: Principal = { kind: "user", id: "reader" };

function lifecycle(
  states: string[],
  adopt?: LifecycleDefinition["adopt"],
): LifecycleDefinition {
  return {
    states,
    initial: states[0],
    final: [states[states.length - 1]],
    // each state moves on to the next, so only the last is final
    transitions: Object.fromEntries(
      states.slice(0, -1).map((from, i) => [`step${i}`, {
        from: [from],
        to: states[i + 1],
      }]),
    ),
    ...(adopt ? { adopt } : {}),
  };
}

function behaviorType(type: ModelType, lc: LifecycleDefinition) {
  modelRegistry.register({
    type,
    version: "2026.12.15.1",
    methods: Object.fromEntries(
      Object.keys(lc.transitions).map((name) => [name, {
        description: name,
        arguments: z.object({}),
        execute: () => Promise.resolve({} as MethodResult),
      }]),
    ),
    lifecycle: lc,
  } as ModelDefinition);
}

function grant(actions: Grant["actions"], pattern: string): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: PRINCIPAL.id },
    effect: "allow",
    actions,
    resource: { kind: "model", pattern },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function serveCtx(
  opened: Opened,
  grants: Grant[] | "none",
  restrictedModelTypes: string[] = [],
): ConnectionContext {
  return {
    repoDir: opened.repoDir,
    repoContext: opened.repoContext,
    authConfig: {
      mode: grants === "none" ? "none" : "token",
      admins: [],
      allowedCollectives: [],
      allowedUsers: [],
      oauthProvider: "",
      groupsField: "collectives",
      restrictedModelTypes,
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
    ...(grants === "none" ? {} : {
      policySnapshotLoader: {
        decisionService: new GrantBasedAccessDecisionService(
          new PolicySnapshot(grants, [], createConditionEvaluator()),
        ),
      } as unknown as PolicySnapshotLoader,
    }),
  } as unknown as ConnectionContext;
}

interface World {
  opened: Opened;
  /** a type of its own, whose adopt also reports through adopted */
  other: ModelType;
  /** copies a behavior's file as a person would, so the copy keeps its id */
  copy(name: string, to: { type: ModelType; name: string }): Promise<void>;
  open: ModelType;
  adopted: string[];
  search(
    grants: Grant[] | "none",
    payload: {
      state?: string[];
      adopt?: boolean;
      includeAuto?: boolean;
      query?: string;
    },
    restricted?: boolean,
  ): Promise<{ type: string; payload: Record<string, unknown> }>;
}

/**
 * open-* behaviors of a type whose states are draft/review/done (one with a
 * review record, one whose adopt says review); hidden-* behaviors of a type
 * whose only lifecycle declares secret/sealed, one recorded in secret
 */
async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  // a search resolves every workspace in the registry, so never the developer's own
  const configDir = join("/nonexistent", crypto.randomUUID());
  await withMockedEnv({ SWAMP_CONFIG_DIR: configDir }, () => withWorldIn(fn));
}

async function withWorldIn(fn: (w: World) => Promise<void>): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_state_search_serve_" }),
  );
  await initializeTestRepo(repoDir);
  const opened = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const open = ModelType.create(
    `@test/open-${crypto.randomUUID().slice(0, 8)}`,
  );
  const hidden = ModelType.create(
    `@test/hidden-${crypto.randomUUID().slice(0, 8)}`,
  );
  const other = ModelType.create(
    `@test/other-${crypto.randomUUID().slice(0, 8)}`,
  );
  const adopted: string[] = [];
  try {
    behaviorType(
      other,
      lifecycle(["draft", "review", "done"], (context) => {
        adopted.push(context.behavior.name);
        return "review";
      }),
    );
    behaviorType(
      open,
      lifecycle(["draft", "review", "done"], (context) => {
        adopted.push(context.behavior.name);
        return context.behavior.name === "open-adopt" ? "review" : undefined;
      }),
    );
    behaviorType(hidden, lifecycle(["secret", "sealed"]));
    const save = async (type: ModelType, name: string) => {
      const definition = Definition.create({ name, globalArguments: {} });
      await opened.repoContext.definitionRepo.save(type, definition);
      return {
        repo: opened.repoContext.unifiedDataRepo,
        type,
        modelId: definition.id,
        behaviorName: name,
      };
    };
    const record = (
      key: Awaited<ReturnType<typeof save>>,
      state: string,
      owner: ModelType,
    ) =>
      writeLifecycleRecord(key, {
        state,
        previousState: null,
        method: "step0",
        lifecycleOwner: owner.normalized,
        transitionedAt: "2026-12-15T00:00:00.000Z",
      });
    await save(open, "open-draft");
    await record(await save(open, "open-review"), "review", open);
    await save(open, "open-adopt");
    await record(await save(hidden, "hidden-secret"), "secret", hidden);
    await save(hidden, "hidden-plain");
    await fn({
      opened,
      adopted,
      open,
      other,
      copy: async (name, to) => {
        const fileOf = (type: ModelType, behavior: string) =>
          join(repoDir, "models", type.toDirectoryPath(), `${behavior}.yaml`);
        const text = await Deno.readTextFile(fileOf(open, name));
        const copied = text
          .replace(`name: ${name}`, `name: ${to.name}`)
          .replaceAll(open.normalized, to.type.normalized);
        await Deno.mkdir(join(repoDir, "models", to.type.toDirectoryPath()), {
          recursive: true,
        });
        await Deno.writeTextFile(fileOf(to.type, to.name), copied);
      },
      search: async (grants, payload, restricted = false) => {
        const sent: string[] = [];
        const socket = {
          readyState: WebSocket.OPEN,
          send: (data: string) => sent.push(data),
          close() {},
        } as unknown as WebSocket;
        await handleModelSearch(
          socket,
          serveCtx(opened, grants, restricted ? [open.normalized] : []),
          "req-1",
          new AbortController(),
          PRINCIPAL,
          payload,
        );
        return JSON.parse(sent[sent.length - 1]);
      },
    });
  } finally {
    modelRegistry.invalidateType(open);
    modelRegistry.invalidateType(hidden);
    modelRegistry.invalidateType(other);
    opened.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const READ_OPEN = [grant(["read"], "open-*")];

function names(reply: { payload: Record<string, unknown> }): string[] {
  const data = reply.payload.data as { results: Array<{ name: string }> };
  return data.results.map((r) => r.name).sort();
}

function warnings(reply: { payload: Record<string, unknown> }) {
  return ((reply.payload.data as {
    warnings?: Array<{ code: string; state?: string }>;
  })
    .warnings ?? []).filter((w) => w.code === "undeclared_lifecycle_state");
}

Deno.test("serve state search: a behavior the principal cannot read never appears, in any state it is in", async () => {
  await withWorld(async (w) => {
    const reply = await w.search(READ_OPEN, { state: ["secret", "unknown"] });
    assertEquals(reply.type, "model.search");
    assertEquals(names(reply), []);
    // the same search with no access control finds them, so the filter hid them
    const everything = await w.search("none", { state: ["secret"] });
    assertEquals(names(everything), ["hidden-plain", "hidden-secret"]);
  });
});

Deno.test("serve state search: a state only an unreadable behavior's lifecycle declares is warned undeclared, as if it did not exist", async () => {
  await withWorld(async (w) => {
    const reply = await w.search(READ_OPEN, { state: ["secret"] });
    assertEquals(warnings(reply), [{
      code: "undeclared_lifecycle_state",
      state: "secret",
    }]);
    const everything = await w.search("none", { state: ["secret"] });
    assertEquals(warnings(everything), []);
  });
});

Deno.test("serve state search: readable behaviors are found by state, as a local search finds them", async () => {
  await withWorld(async (w) => {
    assertEquals(names(await w.search(READ_OPEN, { state: ["draft"] })), [
      "open-adopt",
      "open-draft",
    ]);
    assertEquals(names(await w.search(READ_OPEN, { state: ["review"] })), [
      "open-review",
    ]);
    const none = await w.search(READ_OPEN, { state: ["done"] });
    assertEquals(names(none), []);
    assertEquals((none.payload.data as { state?: string[] }).state, ["done"]);
  });
});

Deno.test("serve state search: --adopt without run keeps the initial state marked adopt_not_permitted and never runs adopt", async () => {
  await withWorld(async (w) => {
    const reply = await w.search(READ_OPEN, { state: ["draft"], adopt: true });
    const data = reply.payload.data as {
      results: Array<{ name: string; lifecycle?: Record<string, unknown> }>;
    };
    const adopt = data.results.find((r) => r.name === "open-adopt");
    assertEquals(adopt?.lifecycle, {
      state: "draft",
      noRecord: true,
      reason: "adopt_not_permitted",
    });
    assertEquals(w.adopted, []);
  });
});

Deno.test("serve state search: --adopt with run on the behavior runs adopt and uses its state", async () => {
  await withWorld(async (w) => {
    const grants = [...READ_OPEN, grant(["run"], "open-*")];
    const reply = await w.search(grants, { state: ["review"], adopt: true });
    assertEquals(names(reply), ["open-adopt", "open-review"]);
    assertEquals(w.adopted.includes("open-adopt"), true);
  });
});

Deno.test("serve state search: --adopt on a restricted type needs admin, as running it does, not run", async () => {
  await withWorld(async (w) => {
    const grants = [...READ_OPEN, grant(["run"], "open-*")];
    const reply = await w.search(
      grants,
      { state: ["draft"], adopt: true },
      true,
    );
    const data = reply.payload.data as {
      results: Array<{ name: string; lifecycle?: Record<string, unknown> }>;
    };
    assertEquals(
      data.results.find((r) => r.name === "open-adopt")?.lifecycle?.reason,
      "adopt_not_permitted",
    );
    assertEquals(w.adopted, []);
  });
});

for (const sameType of [false, true]) {
  Deno.test(
    `serve state search: the right to run a behavior never lets adopt run for a copy that kept its id, ${
      sameType ? "of the same type" : "of another type"
    }`,
    async () => {
      await withWorld(async (w) => {
        const type = sameType ? w.open : w.other;
        await w.copy("open-adopt", { type, name: "copied" });
        const reply = await w.search(
          [
            ...READ_OPEN,
            grant(["read"], "copied"),
            grant(["run"], "open-*"),
          ],
          { state: ["draft", "review"], adopt: true },
        );
        const data = reply.payload.data as {
          results: Array<
            { id: string; name: string; lifecycle?: Record<string, unknown> }
          >;
        };
        const original = data.results.find((r) => r.name === "open-adopt");
        const copied = data.results.find((r) => r.name === "copied");
        assertEquals(copied?.id, original?.id);
        assertEquals(copied?.lifecycle, {
          state: "draft",
          noRecord: true,
          reason: "adopt_not_permitted",
        });
        assertEquals(original?.lifecycle, { state: "review", noRecord: true });
        assertEquals(w.adopted.includes("copied"), false);
        assertEquals(w.adopted.includes("open-adopt"), true);
      });
    },
  );
}

async function searchThroughServe(
  data: Record<string, unknown>,
  options: Record<string, unknown> = {
    state: "review",
    adopt: true,
    json: true,
  },
): Promise<Array<{ type: string; payload?: Record<string, unknown> }>> {
  const requests: Array<{ type: string; payload?: Record<string, unknown> }> =
    [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const request = JSON.parse(event.data as string);
        requests.push(request);
        socket.send(JSON.stringify({
          type: request.type,
          id: request.id,
          payload: { data },
        }));
      };
      return response;
    },
  );
  try {
    await withMockedEnv({
      SWAMP_SERVE_URL: `ws://127.0.0.1:${server.addr.port}`,
      SWAMP_SERVER_URL: undefined,
    }, () =>
      modelSearchAction({
        ...options,
        token: "test-token",
      }));
  } finally {
    await server.shutdown();
  }
  return requests;
}

Deno.test("modelSearchAction: --state and --adopt go to a serve connection, and a reply echoing the state with no matches is an empty result", async () => {
  const requests = await searchThroughServe({
    query: "",
    results: [],
    state: ["review"],
  });
  const search = requests.find((r) => r.type === "model.search");
  assertEquals(search?.payload?.state, ["review"]);
  assertEquals(search?.payload?.adopt, true);
});

Deno.test("modelSearchAction: --state through a serve whose reply carries no state is refused, not shown unfiltered", async () => {
  const error = await assertRejects(
    () =>
      searchThroughServe({
        query: "",
        results: [{ id: "id-1", name: "web", type: "command/shell" }],
      }),
    UserError,
  );
  assertStringIncludes(error.message, "does not support --state");
});

/** open-auto and hidden-auto made by a run, and one of a type not installed */
async function withAutoWorld(fn: (w: World) => Promise<void>): Promise<void> {
  await withWorld(async (w) => {
    const { autoDefinitionRepo, definitionRepo } = w.opened.repoContext;
    const hidden = (await definitionRepo.findByNameGlobal("hidden-plain"))!;
    for (
      const [type, name] of [
        [w.open, "open-auto"],
        [hidden.type, "hidden-auto"],
        [ModelType.create("@test/gone-readable"), "open-gone"],
        [ModelType.create("@test/gone-hidden"), "hidden-gone"],
      ] as const
    ) {
      await autoDefinitionRepo.save(
        type,
        Definition.create({ name, globalArguments: {} }),
      );
    }
    await fn(w);
  });
}

function dataOf(reply: { payload: Record<string, unknown> }) {
  return reply.payload.data as {
    results: Array<{ name: string; autoCreated?: true }>;
    warnings?: Array<Record<string, unknown>>;
    includesAuto?: true;
  };
}

Deno.test("serve state search: an auto-definition the principal may read is listed and marked, and one they may not is in no row or warning", async () => {
  await withAutoWorld(async (w) => {
    const reply = await w.search(READ_OPEN, { state: ["draft", "secret"] });
    ModelSearchReplySchema.parse(reply.payload);
    assertEquals(names(reply), ["open-adopt", "open-auto", "open-draft"]);
    const data = dataOf(reply);
    assertEquals(
      data.results.filter((r) => r.autoCreated).map((r) => r.name),
      ["open-auto"],
    );
    assertEquals(data.warnings, [
      { code: "undeclared_lifecycle_state", state: "secret" },
      { code: "types_not_installed", types: ["@test/gone-readable"] },
    ]);
    const everything = dataOf(
      await w.search("none", { state: ["draft", "secret"] }),
    );
    assertEquals(
      everything.warnings?.map((warning) => warning.types),
      [["@test/gone-hidden", "@test/gone-readable"]],
    );
  });
});

Deno.test("serve state search: --adopt never runs for an auto-definition and counts only the readable ones", async () => {
  await withAutoWorld(async (w) => {
    const grants = [...READ_OPEN, grant(["run"], "open-*")];
    const data = dataOf(
      await w.search(grants, { state: ["draft"], adopt: true }),
    );
    assertEquals(w.adopted.includes("open-auto"), false);
    assertEquals(w.adopted.includes("open-draft"), true);
    assertEquals(
      data.warnings?.filter((warning) =>
        String(warning.code).includes("adopt")
      ),
      [{ code: "adopt_left_out_auto", count: 1 }],
    );
  });
});

Deno.test("serve search: includeAuto lists the readable auto-definitions, and without it none is listed", async () => {
  await withAutoWorld(async (w) => {
    const found = await w.search(READ_OPEN, { includeAuto: true });
    assertEquals(dataOf(found).includesAuto, true);
    assertEquals(names(found).filter((name) => /auto|gone/.test(name)), [
      "open-auto",
      "open-gone",
    ]);
    const plain = await w.search(READ_OPEN, {});
    assertEquals("includesAuto" in dataOf(plain), false);
    assertEquals(names(plain).some((name) => /auto|gone/.test(name)), false);
  });
});

Deno.test("modelSearchAction: --auto goes to a serve connection, and a reply that did not search auto-definitions is refused", async () => {
  const requests = await searchThroughServe(
    { query: "", results: [], includesAuto: true },
    { auto: true, json: true },
  );
  assertEquals(
    requests.find((r) => r.type === "model.search")?.payload?.includeAuto,
    true,
  );
  const error = await assertRejects(
    () =>
      searchThroughServe({ query: "", results: [] }, {
        auto: true,
        json: true,
      }),
    UserError,
  );
  assertStringIncludes(error.message, "does not support --auto");
});

Deno.test("modelSearchAction: --state through a serve that leaves auto-definitions out shows the rows and says so", async () => {
  const reply = {
    query: "",
    results: [{
      id: "id-1",
      name: "web",
      type: "command/shell",
      lifecycle: { state: "review" },
    }],
    state: ["review"],
  };
  const searchInTerminal = (...args: Parameters<typeof searchThroughServe>) =>
    withTerminalStdin(() => searchThroughServe(...args));
  const older = await captureLog(async () => {
    await searchInTerminal(reply, { state: "review" });
  });
  assertEquals(older[0], "web (command/shell) state: review");
  assertStringIncludes(older[older.length - 1], "upgrade its swamp");
  const current = await captureLog(async () => {
    await searchInTerminal({ ...reply, includesAuto: true }, {
      state: "review",
    });
  });
  assertEquals(current[current.length - 1], "models: 1");
});

Deno.test("modelSearchAction: a serve's rows keep their auto mark and the lost move's method and start time", async () => {
  const lines = await captureLog(async () => {
    await withTerminalStdin(() =>
      searchThroughServe({
        query: "",
        results: [{
          id: "id-1",
          name: "web",
          type: "command/shell",
          autoCreated: true,
          lifecycle: {
            state: null,
            reason: "lifecycle_transition_lost",
            pending: {
              method: "ship",
              from: "review",
              to: "done",
              startedAt: "2026-12-14T00:00:00.000Z",
            },
          },
        }],
        state: ["unknown"],
        includesAuto: true,
      }, { state: "unknown" })
    );
  });
  assertEquals(
    lines[0],
    "web (command/shell) (auto) state: unknown (lifecycle_transition_lost) ship started 2026-12-14T00:00:00.000Z; a run may still be in progress",
  );
});

Deno.test("serve request: a model.search over the socket keeps includeAuto", () => {
  const request = {
    type: "model.search",
    id: "req-1",
    payload: { includeAuto: true },
  };
  assertEquals(validateServerRequest(request), request as never);
});

Deno.test("serve reply: a row whose auto mark or pending move is malformed is refused, not printed", () => {
  const accepts = (row: Record<string, unknown>) =>
    ModelSearchReplySchema.safeParse({
      data: { query: "", results: [{ id: "i", name: "n", type: "t", ...row }] },
    }).success;
  assertEquals(accepts({ autoCreated: true }), true);
  assertEquals(accepts({ autoCreated: "yes" }), false);
  assertEquals(accepts({ lifecycle: { state: null, pending: {} } }), false);
});
