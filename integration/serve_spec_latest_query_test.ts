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
import { Data } from "../src/domain/data/data.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

async function saveSpec(
  repo: ServeRepo,
  model: Definition,
  specName: string,
): Promise<void> {
  await repo.repoContext.unifiedDataRepo.save(
    repo.modelType,
    model.id,
    Data.create({
      name: "x",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", specName, modelName: model.name },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${repo.modelType.normalized}:${model.id}`,
      },
    }),
    new TextEncoder().encode(
      JSON.stringify({ from: `${model.name}-${specName}` }),
    ),
  );
}

Deno.test("serve data.query: a spec read returns an overwritten spec's newest version only for owners the caller may read", async () => {
  await withServeRepo(async (repo) => {
    const suffix = crypto.randomUUID();
    const readable = await saveModel(repo, `vm-${suffix}`);
    const hidden = await saveModel(repo, `other-${suffix}`);
    for (const model of [readable, hidden]) {
      await saveSpec(repo, model, "metrics");
      await saveSpec(repo, model, "server");
    }

    const ctx = createServeCtx(repo, [
      grant({ actions: ["read"], resource: { kind: "model", pattern: "*" } }),
      grant({
        actions: ["read"],
        resource: { kind: "data", pattern: `vm-${suffix}` },
      }),
    ]);
    const frames = await sendRequest(ctx, {
      type: "data.query",
      id: crypto.randomUUID(),
      payload: { predicate: 'specName == "metrics"' },
    });
    assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    const reply = frames.find((frame) => frame.type === "data.query");
    assert(reply);
    const results = (reply.payload as {
      data: {
        results: Array<
          { modelName: string; version: number; attributes: unknown }
        >;
      };
    }).data.results;
    assertEquals(
      results.map((r) => [r.modelName, r.version, r.attributes]),
      [[readable.name, 1, { from: `${readable.name}-metrics` }]],
    );
  });
});
