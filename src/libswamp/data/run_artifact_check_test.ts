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
import { Data } from "../../domain/data/data.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { writeReferencedRun } from "../../domain/data/referenced_log_test_helpers.ts";
import {
  outputArtifactCheck,
  sha256Hex,
  v3RunArtifactCheck,
} from "./run_artifact_check.ts";

const CONTENT = new TextEncoder().encode('{"value":1}');

function resolver(engine: "v2" | "v3"): DatastorePathResolver {
  return { engine: () => engine } as unknown as DatastorePathResolver;
}

function fixture() {
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workflowName: "wf",
    status: "succeeded",
    startedAt: "2026-10-12T10:00:00.000Z",
    completedAt: "2026-10-12T10:05:00.000Z",
    jobs: [],
    tags: {},
  });
  const data = Data.create({
    name: "result",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: "x",
      workflowRunId: run.id,
    },
  });
  const owner = { modelType: ModelType.create("test/check"), modelId: "m" };
  return { run, data, owner };
}

Deno.test("v3RunArtifactCheck: a v2 datastore takes no check", () => {
  assertEquals(
    v3RunArtifactCheck(resolver("v2"), {
      getStoredContent: () => Promise.resolve(CONTENT),
    }),
    undefined,
  );
});

Deno.test("v3RunArtifactCheck: a ref's sha256 decides on v3", async () => {
  const { run, data, owner } = fixture();
  const check = v3RunArtifactCheck(resolver("v3"), {
    getStoredContent: () => Promise.resolve(CONTENT),
  })!;
  const ref = {
    dataId: data.id,
    name: data.name,
    version: data.version,
    tags: {},
  };
  assertEquals(
    await check({ ...ref, sha256: await sha256Hex(CONTENT) }, data, owner, run),
    true,
  );
  assertEquals(
    await check({ ...ref, sha256: "0".repeat(64) }, data, owner, run),
    false,
  );
  assertEquals(await check(ref, data, owner, run), true);
});

Deno.test("v3RunArtifactCheck: missing content is not available", async () => {
  const { run, data, owner } = fixture();
  const check = v3RunArtifactCheck(resolver("v3"), {
    getStoredContent: () => Promise.resolve(null),
  })!;
  assertEquals(
    await check(
      { dataId: data.id, name: data.name, version: data.version, tags: {} },
      data,
      owner,
      run,
    ),
    false,
  );
});

Deno.test("outputArtifactCheck: the ref's sha256 decides against the version's content", async () => {
  const { run, data, owner } = fixture();
  const reads: (number | undefined)[] = [];
  const check = outputArtifactCheck({
    findByName: (_type, _id, _name, version) => {
      reads.push(version);
      return Promise.resolve(data);
    },
    getStoredContent: (_type, _id, _name, version) => {
      reads.push(version);
      return Promise.resolve(CONTENT);
    },
  });
  const ref = {
    dataId: data.id,
    name: data.name,
    version: data.version,
    tags: {},
  };
  const producer = { workflowRunId: run.id, startedAt: new Date(0) };

  const matching = await check(owner.modelType, owner.modelId, {
    ...ref,
    sha256: await sha256Hex(CONTENT),
  }, producer);
  assertEquals(matching.kind, "available");
  assertEquals(reads, [data.version, data.version]);

  const other = await check(owner.modelType, owner.modelId, {
    ...ref,
    sha256: "0".repeat(64),
  }, producer);
  assertEquals(other.kind, "unavailable");
});

Deno.test("outputArtifactCheck: a version that no longer exists is unavailable", async () => {
  const { data, owner } = fixture();
  let contentReads = 0;
  const check = outputArtifactCheck({
    findByName: () => Promise.resolve(null),
    getStoredContent: () => {
      contentReads++;
      return Promise.resolve(CONTENT);
    },
  });
  const resolution = await check(owner.modelType, owner.modelId, {
    dataId: data.id,
    name: data.name,
    version: data.version,
    sha256: await sha256Hex(CONTENT),
  }, { startedAt: new Date(0) });
  assertEquals(resolution.kind, "unavailable");
  assertEquals(contentReads, 0);
});

Deno.test("run artifact checks: a referenced log's artifact is live, checked on its stored bytes", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const type = ModelType.create("test/check");
  const modelId = crypto.randomUUID();
  const written = await writeReferencedRun(
    repo,
    type,
    modelId,
    "out\n".repeat(100),
    "warn\n",
  );
  const { run } = fixture();
  const log = (await repo.findByName(type, modelId, "log"))!;
  const ref = {
    dataId: log.id,
    name: "log",
    version: written.logVersion,
    tags: {},
    sha256: await sha256Hex(written.stored),
  };
  const v3Check = v3RunArtifactCheck(resolver("v3"), repo)!;
  assertEquals(
    await v3Check(ref, log, { modelType: type, modelId }, run),
    true,
  );
  const outputCheck = outputArtifactCheck(repo);
  const resolution = await outputCheck(type, modelId, ref, {
    workflowRunId: run.id,
    startedAt: new Date(0),
  });
  assertEquals(resolution.kind, "available");
});
