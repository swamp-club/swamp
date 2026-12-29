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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { createTokenCatalog, LOCAL_NS } from "./token_catalog_test_helpers.ts";
import {
  createWorkerTokenListDeps,
  effectiveTokenState,
  workerList,
  type WorkerListDeps,
  type WorkerListEvent,
  type WorkerListOptions,
  workerTokenList,
  type WorkerTokenListDeps,
  type WorkerTokenListEvent,
} from "./list.ts";

function makeRecord(
  modelName: string,
  dataName: string,
  attributes: Record<string, unknown>,
): DataRecord {
  return {
    id: `${modelName}-${dataName}`,
    name: dataName,
    version: 1,
    isLatest: true,
    createdAt: "2026-06-09T00:00:00.000Z",
    namespace: "",
    attributes,
    tags: {},
    modelName,
    modelId: modelName,
    modelType: "swamp/enrollment-token",
    specName: "token",
    dataType: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    lifecycle: "active",
    ownerType: "model",
    streaming: false,
    size: 0,
    content: "",
    path: "",
    ownerRef: "",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
  };
}

function tokenAttributes(
  name: string,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    name,
    state: "unused",
    createdAt: "2026-06-09T00:00:00.000Z",
    expiresAt: "2026-06-10T00:00:00.000Z",
    vaultName: "main-vault",
    secretKey: `worker-token-${name}`,
    ...overrides,
  };
}

function workerAttributes(
  name: string,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    name,
    instanceUuid: "uuid-1",
    tokenName: name,
    status: "idle",
    labels: { os: "linux" },
    platform: "linux",
    arch: "x86_64",
    swampVersion: "1.0.0",
    protocolVersion: 1,
    enrolledAt: "2026-06-09T00:00:00.000Z",
    lastSeenAt: "2026-06-09T01:00:00.000Z",
    capacity: 1,
    activeDispatchIds: [],
    ...overrides,
  };
}

const NOW = Date.parse("2026-06-09T12:00:00.000Z");

function makeDeps(
  records: DataRecord[],
  predicates: string[] = [],
): WorkerListDeps & WorkerTokenListDeps {
  return {
    namespace: LOCAL_NS,
    query: (predicate) => {
      predicates.push(predicate);
      return Promise.resolve(records);
    },
    now: () => NOW,
  };
}

Deno.test("workerTokenList: yields resolving then completed with mapped tokens", async () => {
  const deps = makeDeps([
    makeRecord("ci-runner-1", "token-main", tokenAttributes("ci-runner-1")),
  ]);
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), deps),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkerTokenListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.count, 1);
  assertEquals(completed.data.tokens[0].name, "ci-runner-1");
  assertEquals(completed.data.tokens[0].state, "unused");
  assertEquals(completed.data.tokens[0].effectiveState, "unused");
  assertEquals(completed.data.tokens[0].vaultName, "main-vault");
  assertEquals(completed.data.tokens[0].secretKey, "worker-token-ci-runner-1");
});

Deno.test("workerTokenList: reports bound labels, and none for a record minted before them", async () => {
  const deps = makeDeps([
    makeRecord(
      "bound",
      "token-main",
      tokenAttributes("bound", { labels: { fleet: "k3s-prod" } }),
    ),
    makeRecord("legacy", "token-main", tokenAttributes("legacy")),
  ]);
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerTokenListEvent,
    { kind: "completed" }
  >;
  const byName = new Map(completed.data.tokens.map((t) => [t.name, t]));
  assertEquals(byName.get("bound")?.labels, { fleet: "k3s-prod" });
  assertEquals(byName.get("legacy")?.labels, {});
});

Deno.test("workerTokenList: overlays expired display state on stale live tokens", async () => {
  const deps = makeDeps([
    makeRecord(
      "stale",
      "token-main",
      tokenAttributes("stale", {
        state: "enrolled",
        expiresAt: "2026-06-09T06:00:00.000Z",
        boundMachineId: "machine-9",
      }),
    ),
  ]);
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerTokenListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.tokens[0].state, "enrolled");
  assertEquals(completed.data.tokens[0].effectiveState, "expired");
  assertEquals(completed.data.tokens[0].bindingCount, 1);
  assertEquals(completed.data.tokens[0].bindings[0].machineId, "machine-9");
});

Deno.test("workerTokenList: skips malformed records and sorts by name", async () => {
  const deps = makeDeps([
    makeRecord("zeta", "token-main", tokenAttributes("zeta")),
    makeRecord("broken", "token-main", { nonsense: true }),
    makeRecord("alpha", "token-main", tokenAttributes("alpha")),
  ]);
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerTokenListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 2);
  assertEquals(
    completed.data.tokens.map((token) => token.name),
    ["alpha", "zeta"],
  );
});

Deno.test("workerTokenList: yields error when the query fails", async () => {
  const deps: WorkerTokenListDeps = {
    namespace: LOCAL_NS,
    query: () => Promise.reject(new Error("catalog unavailable")),
  };
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), deps),
  );
  const error = events[1] as Extract<WorkerTokenListEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "catalog unavailable");
});

Deno.test("workerList: yields completed with mapped workers sorted by name", async () => {
  const deps = makeDeps([
    makeRecord("worker-b", "state-main", workerAttributes("worker-b")),
    makeRecord(
      "worker-a",
      "state-main",
      workerAttributes("worker-a", {
        status: "busy",
        capacity: 1,
        activeDispatchIds: ["dispatch-7"],
      }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );

  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 2);
  assertEquals(
    completed.data.workers.map((worker) => worker.name),
    ["worker-a", "worker-b"],
  );
  assertEquals(completed.data.workers[0].status, "busy");
  assertEquals(completed.data.workers[0].activeDispatchIds, ["dispatch-7"]);
  assertEquals(completed.data.workers[1].labels, { os: "linux" });
  assertEquals(completed.data.workers[1].platform, "linux");
  assertEquals(completed.data.workers[1].arch, "x86_64");
});

Deno.test("workerList: always lists a worker's event sources, sorted, and none once it is disconnected", async () => {
  const deps = makeDeps([
    makeRecord("a", "state-main", workerAttributes("a")),
    makeRecord(
      "b",
      "state-main",
      workerAttributes("b", { eventSources: ["orders", "alerts"] }),
    ),
    makeRecord(
      "c",
      "state-main",
      workerAttributes("c", {
        status: "disconnected",
        eventSources: ["orders"],
      }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, { includeDisconnected: true }),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(
    completed.data.workers.map((worker) => worker.eventSources),
    [[], ["alerts", "orders"], []],
  );
});

Deno.test("workerList: skips malformed worker records", async () => {
  const deps = makeDeps([
    makeRecord("ok", "state-main", workerAttributes("ok")),
    makeRecord("bad", "state-main", { status: "idle" }),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 1);
  assertEquals(completed.data.workers[0].name, "ok");
});

Deno.test("workerList: yields error when the query fails", async () => {
  const deps: WorkerListDeps = {
    query: () => Promise.reject(new Error("boom")),
  };
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );
  const error = events[1] as Extract<WorkerListEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "boom");
});

Deno.test("workerList: filters disconnected workers by default", async () => {
  const deps = makeDeps([
    makeRecord(
      "worker-a",
      "state-main",
      workerAttributes("worker-a", { status: "idle" }),
    ),
    makeRecord(
      "worker-b",
      "state-main",
      workerAttributes("worker-b", { status: "disconnected" }),
    ),
    makeRecord(
      "worker-c",
      "state-main",
      workerAttributes("worker-c", { status: "busy" }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 2);
  assertEquals(
    completed.data.workers.map((w) => w.name),
    ["worker-a", "worker-c"],
  );
  assertEquals(completed.data.filteredDisconnectedCount, 1);
});

Deno.test("workerList: includes disconnected workers with includeDisconnected", async () => {
  const deps = makeDeps([
    makeRecord(
      "worker-a",
      "state-main",
      workerAttributes("worker-a", { status: "idle" }),
    ),
    makeRecord(
      "worker-b",
      "state-main",
      workerAttributes("worker-b", { status: "disconnected" }),
    ),
  ]);
  const options: WorkerListOptions = { includeDisconnected: true };
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, options),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 2);
  assertEquals(
    completed.data.workers.map((w) => w.name),
    ["worker-a", "worker-b"],
  );
  assertEquals(completed.data.filteredDisconnectedCount, undefined);
});

Deno.test("workerList: omits filteredDisconnectedCount when no workers are disconnected", async () => {
  const deps = makeDeps([
    makeRecord(
      "worker-a",
      "state-main",
      workerAttributes("worker-a", { status: "idle" }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.count, 1);
  assertEquals(completed.data.filteredDisconnectedCount, undefined);
});

function completedWorkers(events: WorkerListEvent[]): string[] {
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  return completed.data.workers.map((w) => w.name);
}

Deno.test("workerList: reports tokenName and disconnectedAt for disconnected workers", async () => {
  const deps = makeDeps([
    makeRecord(
      "gpu-1",
      "state-main",
      workerAttributes("gpu-1", {
        tokenName: "gpu-pool",
        status: "disconnected",
        disconnectedAt: "2026-06-09T11:30:00.000Z",
      }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, { includeDisconnected: true }),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.workers[0].tokenName, "gpu-pool");
  assertEquals(
    completed.data.workers[0].disconnectedAt,
    "2026-06-09T11:30:00.000Z",
  );
});

Deno.test("workerList: omits a stale disconnectedAt on a reconnected worker", async () => {
  const deps = makeDeps([
    makeRecord(
      "gpu-1",
      "state-main",
      workerAttributes("gpu-1", {
        status: "idle",
        disconnectedAt: "2026-06-09T11:30:00.000Z",
      }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps),
  );
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.workers[0].disconnectedAt, undefined);
});

Deno.test("workerList: disconnectedWithinMs keeps only recently disconnected workers", async () => {
  const deps = makeDeps([
    makeRecord("live", "state-main", workerAttributes("live")),
    makeRecord(
      "recent",
      "state-main",
      workerAttributes("recent", {
        status: "disconnected",
        disconnectedAt: "2026-06-09T11:00:00.000Z",
      }),
    ),
    makeRecord(
      "old",
      "state-main",
      workerAttributes("old", {
        status: "disconnected",
        disconnectedAt: "2026-06-09T08:00:00.000Z",
      }),
    ),
    makeRecord(
      "undated",
      "state-main",
      workerAttributes("undated", { status: "disconnected" }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, {
      disconnectedWithinMs: 2 * 60 * 60 * 1000,
    }),
  );
  assertEquals(completedWorkers(events), ["live", "recent"]);
  const completed = events[1] as Extract<
    WorkerListEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.filteredDisconnectedCount, 2);
});

Deno.test("workerList: includeDisconnected overrides disconnectedWithinMs", async () => {
  const deps = makeDeps([
    makeRecord(
      "old",
      "state-main",
      workerAttributes("old", {
        status: "disconnected",
        disconnectedAt: "2026-06-01T00:00:00.000Z",
      }),
    ),
  ]);
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, {
      includeDisconnected: true,
      disconnectedWithinMs: 1000,
    }),
  );
  assertEquals(completedWorkers(events), ["old"]);
});

Deno.test("effectiveTokenState: live states past expiry display as expired", () => {
  const past = "2026-06-09T00:00:00.000Z";
  const future = "2026-06-10T00:00:00.000Z";
  assertEquals(effectiveTokenState("unused", past, NOW), "expired");
  assertEquals(effectiveTokenState("enrolled", past, NOW), "expired");
  assertEquals(effectiveTokenState("unused", future, NOW), "unused");
  assertEquals(effectiveTokenState("enrolled", future, NOW), "enrolled");
  assertEquals(effectiveTokenState("revoked", past, NOW), "revoked");
  assertEquals(effectiveTokenState("expired", future, NOW), "expired");
});

function workerRecord(
  modelId: string,
  overrides?: Record<string, unknown>,
): DataRecord {
  return {
    ...makeRecord(
      `worker-pool`,
      "state-main",
      workerAttributes("pool", overrides),
    ),
    id: `${modelId}-state-main`,
    modelId,
    modelType: "swamp/worker",
  };
}

async function listedWorkers(deps: WorkerListDeps) {
  const events = await collect<WorkerListEvent>(
    workerList(createLibSwampContext(), deps, { includeDisconnected: true }),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return completed.data.workers;
}

Deno.test("workerList: a record under another id than the definition holding its name is left out", async () => {
  const looked: string[] = [];
  const workers = await listedWorkers({
    ...makeDeps([
      workerRecord("def-peer", { instanceUuid: "gone" }),
      workerRecord("def-named", { instanceUuid: "live" }),
    ]),
    namedDefinitionId: (definitionName) => {
      looked.push(definitionName);
      return Promise.resolve("def-named");
    },
  });
  assertEquals(workers.map((w) => w.instanceUuid), ["live"]);
  assertEquals(looked, ["worker-pool"]);
});

Deno.test("workerList: a record whose name no definition holds is still listed", async () => {
  const workers = await listedWorkers({
    ...makeDeps([workerRecord("def-gone")]),
    namedDefinitionId: () => Promise.resolve(null),
  });
  assertEquals(workers.length, 1);
});

Deno.test("workerList: without a definition lookup every record is listed", async () => {
  const workers = await listedWorkers(
    makeDeps([
      workerRecord("def-peer", { instanceUuid: "gone" }),
      workerRecord("def-named", { instanceUuid: "live" }),
    ]),
  );
  assertEquals(workers.length, 2);
});

Deno.test("workerList: a failed definition lookup lists the record", async () => {
  const workers = await listedWorkers({
    ...makeDeps([workerRecord("def-peer")]),
    namedDefinitionId: () => Promise.reject(new Error("unreadable definition")),
  });
  assertEquals(workers.length, 1);
});

Deno.test("workerTokenList: the query holds to the repository's own namespace", async () => {
  const predicates: string[] = [];
  await collect<WorkerTokenListEvent>(
    workerTokenList(createLibSwampContext(), makeDeps([], predicates)),
  );
  assertStringIncludes(predicates[0], ` && ns == "${LOCAL_NS}"`);
});

Deno.test("workerTokenList: a token pulled from another namespace is not listed", async () => {
  await using catalog = await createTokenCatalog();
  await catalog.saveLocalToken("t1", {
    createdAt: "2026-12-01T00:00:00.000Z",
    secretKey: "worker-token-t1",
  });
  catalog.plantForeignToken("t1", {
    createdAt: "2026-12-02T00:00:00.000Z",
    secretKey: "canary",
  });
  catalog.plantForeignToken("t2", {
    createdAt: "2026-12-02T00:00:00.000Z",
    secretKey: "worker-token-t2",
  });
  const events = await collect<WorkerTokenListEvent>(
    workerTokenList(
      createLibSwampContext(),
      createWorkerTokenListDeps(catalog.queryService, LOCAL_NS),
    ),
  );
  const completed = events.at(-1) as Extract<
    WorkerTokenListEvent,
    { kind: "completed" }
  >;
  assertEquals(
    completed.data.tokens.map((t) => [t.name, t.secretKey]),
    [["t1", "worker-token-t1"]],
  );
  assertEquals(catalog.foreignFetches, []);
});
