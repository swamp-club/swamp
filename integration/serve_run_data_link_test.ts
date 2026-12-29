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
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";
import { stepArtifactLink } from "../packages/dashboard/src/views/artifact_links.ts";
import type { ArtifactRef } from "../packages/dashboard/src/views/data_item.ts";
import {
  itemFromQueryReply,
  reportJsonVersionsQuery,
  runDataQuery,
  versionsFromQueryReply,
} from "../packages/dashboard/src/views/run_data.ts";

await initializeLogging({});

const RUN = { workflowName: "nightly", runId: crypto.randomUUID() };

async function writeLog(
  repo: ServeRepo,
  behavior: { id: string; name: string },
  text: string,
): Promise<ArtifactRef> {
  const tags = { type: "file", specName: "log", modelName: behavior.name };
  const data = Data.create({
    name: "log",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 10,
    tags,
    ownerDefinition: {
      ownerType: "workflow-step",
      ownerRef: `${repo.modelType.normalized}:${behavior.id}`,
    },
  });
  const saved = await repo.repoContext.unifiedDataRepo.save(
    repo.modelType,
    behavior.id,
    data,
    new TextEncoder().encode(text),
  );
  return { dataId: data.id, name: "log", version: saved.version, tags };
}

async function deletedBehaviorLog(
  repo: ServeRepo,
  name: string,
  text: string,
): Promise<ArtifactRef> {
  const definition = await saveModel(repo, name);
  const ref = await writeLog(repo, definition, text);
  await repo.repoContext.definitionRepo.delete(repo.modelType, definition.id);
  return ref;
}

/** null when no such item answers; undefined when its content is not on this host */
async function openStepItem(
  repo: ServeRepo,
  ref: ArtifactRef,
  grants?: Grant[],
): Promise<string | null | undefined> {
  const detail = stepArtifactLink(ref, RUN)?.to?.detail;
  if (detail?.kind !== "runData") {
    throw new Error(`not a run-scoped link: ${JSON.stringify(detail)}`);
  }
  const frames = await sendRequest(createServeCtx(repo, grants), {
    type: "data.query",
    id: crypto.randomUUID(),
    payload: runDataQuery(detail),
  });
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const reply = frames.find((frame) => frame.type === "data.query");
  const queried = itemFromQueryReply(reply?.payload);
  return queried ? queried.item.content : null;
}

Deno.test("serve run data: two runs whose deleted behaviors shared a name each open their own log", async () => {
  await withServeRepo(async (repo) => {
    const first = await deletedBehaviorLog(repo, "shared", "first run");
    const second = await deletedBehaviorLog(repo, "shared", "second run");
    assertEquals([first.version, second.version], [1, 1]);

    assertEquals(await openStepItem(repo, first), "first run");
    assertEquals(await openStepItem(repo, second), "second run");
  });
});

Deno.test("serve run data: an old run's link never shows a recreated behavior's log", async () => {
  await withServeRepo(async (repo) => {
    const old = await deletedBehaviorLog(repo, "again", "old run");
    const recreated = await saveModel(repo, "again");
    const fresh = await writeLog(repo, recreated, "new run");
    assertEquals([old.version, fresh.version], [1, 1]);

    assertEquals(await openStepItem(repo, old), "old run");
    assertEquals(await openStepItem(repo, fresh), "new run");
  });
});

Deno.test("serve run data: a link from before a rename opens after the behavior runs under its new name", async () => {
  await withServeRepo(async (repo) => {
    const { id } = await saveModel(repo, "old-name");
    const before = await writeLog(repo, { id, name: "old-name" }, "before");
    await repo.repoContext.definitionRepo.save(
      repo.modelType,
      Definition.create({ id, name: "new-name", globalArguments: {} }),
    );
    await writeLog(repo, { id, name: "new-name" }, "after");

    assertEquals(await openStepItem(repo, before), "before");
  });
});

Deno.test("serve run data: a caller who may not read the recorded owner gets no item", async () => {
  await withServeRepo(async (repo) => {
    const ref = await deletedBehaviorLog(repo, "private", "secret-ish");
    const reader = (pattern: string) => [
      grant({ actions: ["read"], resource: { kind: "data", pattern } }),
    ];

    assertEquals(
      await openStepItem(repo, ref, reader("private")),
      "secret-ish",
    );
    assertEquals(await openStepItem(repo, ref, reader("someone-else")), null);
  });
});

Deno.test("serve run data: an older report's JSON half is still among the versions the page pairs from", async () => {
  await withServeRepo(async (repo) => {
    const { id, name } = await saveModel(repo, "reporter");
    await writeLog(repo, { id, name }, "older");
    await writeLog(repo, { id, name }, "newer");

    const frames = await sendRequest(createServeCtx(repo), {
      type: "data.query",
      id: crypto.randomUUID(),
      payload: reportJsonVersionsQuery(id, "log"),
    });
    assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    const reply = frames.find((frame) => frame.type === "data.query");
    assertEquals(
      versionsFromQueryReply(reply?.payload)
        .map((v) => [v.version, v.isLatest])
        .sort(),
      [[1, false], [2, true]],
    );
  });
});
