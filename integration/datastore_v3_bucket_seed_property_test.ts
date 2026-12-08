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
import { join } from "@std/path";
import fc from "fast-check";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { ProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import {
  readV3SeedProgress,
  type V3SeedStep,
  V3SeedStoppedForTesting,
} from "../src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts";
import { SIDECAR_TESTS_IGNORED } from "./datastore_v3_litestream_helpers.ts";
import {
  member,
  recordShas,
  restoredCopy,
  withWorld,
} from "./datastore_v3_bucket_seed_helpers.ts";

await initializeLogging({});

const STEPS: readonly V3SeedStep[] = [
  "marker",
  "chunks",
  "control_plane",
  "installed",
  "published",
];

Deno.test({
  name:
    "seedV3BucketDatastore: however many runs stop, and wherever, the run that finishes publishes a lineage a member restores equal to the migrated log (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...STEPS), { maxLength: 3 }),
        async (stops) => {
          await withWorld(async (world) => {
            // each stopped run is its own process, as a crash would leave it
            for (const stop of stops) {
              try {
                await new ProcessRuntime(`stopped-${crypto.randomUUID()}`)
                  .run(() => world.seed({ stopAfterForTesting: stop }));
              } catch (error) {
                // a step a resume finds already done stops nothing
                if (!(error instanceof V3SeedStoppedForTesting)) throw error;
              } finally {
                await closeV3Datastores().catch(() => {});
              }
            }
            const result = await world.seed();
            assertEquals(
              (await readV3SeedProgress(join(world.root, "seed")))?.step,
              "verified",
            );
            await world.clearSeed();
            const copy = await restoredCopy(await member(world, "member"));
            assertEquals(
              await recordShas(copy, world),
              Object.fromEntries(world.records.map((r) => [r.key, r.sha256])),
            );
            assertEquals(result.commits > 0, true);
          });
        },
      ),
      { numRuns: 8 },
    );
  },
});
