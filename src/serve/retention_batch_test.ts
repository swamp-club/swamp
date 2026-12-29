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
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import type { catchUpServeReadModel } from "./datastore_api.ts";
import { serveRetentionBatch } from "./retention_batch.ts";

await initializeLogging({});

type ServeV3 = Parameters<typeof catchUpServeReadModel>[0];

function harness(catchUp: () => Promise<void>, v3Present = true) {
  const calls: string[] = [];
  const v3 = {
    catchUp: () => (calls.push("catch-up"), catchUp()),
  } as unknown as ServeV3;
  const batch = serveRetentionBatch({
    gated: async (fn) => {
      calls.push("gate");
      try {
        return await fn();
      } finally {
        calls.push("ungate");
      }
    },
    unit: async (fn) => {
      calls.push("unit");
      const result = await fn();
      calls.push("unit-end");
      return result;
    },
    v3: () => v3Present ? v3 : undefined,
  });
  return { calls, batch };
}

Deno.test("serveRetentionBatch: catches serve's read model up after the batch's unit and before the gate opens", async () => {
  const { calls, batch } = harness(() => Promise.resolve());
  assertEquals(await batch(() => Promise.resolve(7)), 7);
  assertEquals(calls, ["gate", "unit", "unit-end", "catch-up", "ungate"]);
});

Deno.test("serveRetentionBatch: a failed catch-up still returns the batch's result, so the pass goes on", async () => {
  const { calls, batch } = harness(() =>
    Promise.reject(new Error("store gone"))
  );
  assertEquals(await batch(() => Promise.resolve("done")), "done");
  assertEquals(calls, ["gate", "unit", "unit-end", "catch-up", "ungate"]);
});

Deno.test("serveRetentionBatch: without a v3 datastore nothing is caught up", async () => {
  const { calls, batch } = harness(() => Promise.resolve(), false);
  assertEquals(await batch(() => Promise.resolve(1)), 1);
  assertEquals(calls, ["gate", "unit", "unit-end", "ungate"]);
});
