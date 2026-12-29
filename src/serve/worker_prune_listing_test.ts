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
import type { DataQueryService } from "../domain/data/data_query_service.ts";
import type { DataRecord } from "../domain/data/data_record.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { createWorkerPruneListing } from "./worker_prune_listing.ts";

function record(
  modelType: string,
  modelId: string,
  dataName: string,
  namespace: string,
  attributes: Record<string, unknown>,
): DataRecord {
  return {
    id: `${namespace}-${modelId}-${dataName}`,
    name: dataName,
    version: 1,
    isLatest: true,
    createdAt: "2026-06-09T00:00:00.000Z",
    namespace,
    attributes,
    tags: {},
    modelName: modelId,
    modelId,
    modelType,
    specName: dataName,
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

function workerRow(
  modelId: string,
  namespace: string,
  overrides?: Record<string, unknown>,
): DataRecord {
  return record("swamp/worker", modelId, "state-main", namespace, {
    name: "w1",
    instanceUuid: "uuid-1",
    tokenName: "tok",
    status: "disconnected",
    labels: {},
    platform: "linux",
    arch: "x86_64",
    swampVersion: "1.0.0",
    protocolVersion: 1,
    enrolledAt: "2026-06-01T00:00:00.000Z",
    lastSeenAt: "2026-06-02T00:00:00.000Z",
    disconnectedAt: "2026-06-03T00:00:00.000Z",
    ...overrides,
  });
}

function tokenRow(
  modelId: string,
  namespace: string,
  machineIds: string[],
): DataRecord {
  return record("swamp/enrollment-token", modelId, "token-main", namespace, {
    name: "tok",
    state: "enrolled",
    createdAt: "2026-06-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "v",
    secretKey: "k",
    bindings: machineIds.map((machineId) => ({
      machineId,
      enrolledAt: "2026-06-01T00:00:00.000Z",
    })),
  });
}

// honours the modelType and ns terms of a predicate, as the catalog does
function fakeQuery(rows: DataRecord[], seen: string[]) {
  return {
    query: (predicate: string) => {
      seen.push(predicate);
      const type = /modelType == "([^"]+)"/.exec(predicate)?.[1];
      const ns = /ns == ("(?:[^"\\]|\\.)*")/.exec(predicate)?.[1];
      return Promise.resolve(
        rows.filter((r) =>
          r.modelType === type &&
          (ns === undefined || r.namespace === JSON.parse(ns))
        ),
      );
    },
  } as unknown as Pick<DataQueryService, "query">;
}

Deno.test("createWorkerPruneListing: lists only the own namespace's workers", async () => {
  const seen: string[] = [];
  const listing = createWorkerPruneListing(
    fakeQuery([
      workerRow("local-id", "team-a"),
      workerRow("foreign-id", "team-b"),
    ], seen),
    "team-a",
    createLibSwampContext(),
  );

  const workers = await listing.listWorkers();

  assertEquals(workers, [{
    name: "w1",
    definitionName: "worker-w1",
    definitionId: "local-id",
    status: "disconnected",
    tokenName: "tok",
    disconnectedAt: "2026-06-03T00:00:00.000Z",
    lastSeenAt: "2026-06-02T00:00:00.000Z",
  }]);
  assertStringIncludes(seen[0], 'ns == "team-a"');
});

Deno.test("createWorkerPruneListing: a foreign token of a local token's name never stands in for it", async () => {
  const seen: string[] = [];
  const listing = createWorkerPruneListing(
    fakeQuery([
      tokenRow("local-tok", "team-a", ["m-local"]),
      tokenRow("foreign-tok", "team-b", ["m-foreign"]),
    ], seen),
    "team-a",
    createLibSwampContext(),
  );

  const tokens = await listing.listTokens();

  assertEquals(
    tokens.map((t) => [t.name, t.bindings.map((b) => b.machineId)]),
    [
      ["tok", ["m-local"]],
    ],
  );
  assertStringIncludes(seen[0], 'ns == "team-a"');
});

Deno.test("createWorkerPruneListing: the solo namespace scopes to rows stamped with it", async () => {
  const seen: string[] = [];
  const listing = createWorkerPruneListing(
    fakeQuery(
      [workerRow("local-id", ""), workerRow("foreign-id", "team-b")],
      seen,
    ),
    "",
    createLibSwampContext(),
  );

  const workers = await listing.listWorkers();

  assertEquals(workers.map((w) => w.definitionId), ["local-id"]);
  assertStringIncludes(seen[0], 'ns == ""');
});

Deno.test("createWorkerPruneListing: a namespace with a quote is escaped in both predicates", async () => {
  const seen: string[] = [];
  const listing = createWorkerPruneListing(
    fakeQuery([], seen),
    'te"am',
    createLibSwampContext(),
  );

  await listing.listWorkers();
  await listing.listTokens();

  assertEquals(seen.length, 2);
  for (const predicate of seen) {
    assertStringIncludes(predicate, 'ns == "te\\"am"');
  }
});

Deno.test("createWorkerPruneListing: a worker row that fails the schema is dropped", async () => {
  const listing = createWorkerPruneListing(
    fakeQuery([
      workerRow("bad-id", "team-a", { status: 42 }),
      workerRow("good-id", "team-a"),
    ], []),
    "team-a",
    createLibSwampContext(),
  );

  const workers = await listing.listWorkers();

  assertEquals(workers.map((w) => w.definitionId), ["good-id"]);
});
