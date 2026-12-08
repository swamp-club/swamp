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

import { assert, assertEquals } from "@std/assert";
import "../src/domain/models/models.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveData,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const readData = [
  grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
  grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
];

function resultCount(frames: Frame[]): number {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const reply = frames.find((frame) => frame.type === "data.query");
  assert(reply);
  const data = (reply.payload as { data: { results: unknown[] } }).data;
  return data.results.length;
}

/**
 * a populated catalog, then a "late" record on disk that the catalog does not
 * hold and an invalidation, as a runtime-data pull of another checkout's
 * write leaves serve; walks after setup block until release()
 */
async function afterForeignPull(repo: ServeRepo) {
  const early = await saveModel(repo, "early");
  await saveData(repo, early, "early-record");
  const ctx = createServeCtx(repo, readData);
  const query = (predicate: string) =>
    sendRequest(ctx, {
      type: "data.query",
      id: crypto.randomUUID(),
      payload: { predicate },
    }, CALLER);
  assertEquals(resultCount(await query('modelName == "early"')), 1);

  const late = await saveModel(repo, "late");
  await saveData(repo, late, "late-record");
  const catalog = repo.repoContext.catalogStore;
  for (const row of [...catalog.iterate()]) {
    if (row.data_name !== "late-record") continue;
    catalog.remove(
      row.namespace,
      row.type_normalized,
      row.model_id,
      "late-record",
    );
  }
  catalog.invalidate();

  const dataRepo = repo.repoContext.unifiedDataRepo;
  const walk = dataRepo.findAllGlobal.bind(dataRepo);
  const gate = Promise.withResolvers<void>();
  const state = { walks: 0 };
  dataRepo.findAllGlobal = async (options) => {
    state.walks++;
    await gate.promise;
    return await walk(options);
  };
  return { query, state, release: () => gate.resolve() };
}

Deno.test("serve data.query: answers from the last complete catalog while a pull's rebuild walks", async () => {
  await withServeRepo(async (repo) => {
    const fx = await afterForeignPull(repo);

    const [late, early] = await Promise.all([
      fx.query('modelName == "late"'),
      fx.query('modelName == "early"'),
    ]);
    assertEquals(resultCount(late), 0, "the held walk has not added it");
    assertEquals(resultCount(early), 1);
    assertEquals(fx.state.walks, 1, "concurrent reads share one walk");

    fx.release();
    await waitFor(
      () => repo.repoContext.catalogStore.isPopulated(),
      "the rebuild populates the catalog",
    );
    assertEquals(resultCount(await fx.query('modelName == "late"')), 1);
  });
});

Deno.test("serve data.query: a lookup that does not opt in still waits for the rebuild", async () => {
  await withServeRepo(async (repo) => {
    const fx = await afterForeignPull(repo);
    const service = repo.repoContext.dataQueryService;

    let answered = false;
    const lookup = service.query('modelName == "late"').then((results) => {
      answered = true;
      return results;
    });
    assertEquals(resultCount(await fx.query('modelName == "late"')), 0);
    assertEquals(answered, false, "the lookup waits on the held walk");

    fx.release();
    assertEquals((await lookup).length, 1);
    assertEquals(fx.state.walks, 1, "the stale read started no second walk");
  });
});
