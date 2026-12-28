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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { unixLitestreamControl } from "../src/infrastructure/datastore_v3/litestream/litestream_control_client.ts";
import {
  closeV3Datastores,
  holdV3Writer,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  publishedCursor,
  SIDECAR_TESTS_IGNORED,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";
import {
  eventServe,
  eventSettings,
  orderWorkflow,
  registerUpstreamType,
  runsOf,
} from "./event_source_serve_harness.ts";
import type { ServeRepo } from "./serve_request_harness.ts";

await initializeLogging({});

Deno.test({
  name:
    "event source replication: an event whose run is committed but not yet in the bucket is not acknowledged, and is once a published head covers the run",
  ignore: SIDECAR_TESTS_IGNORED,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const bucket = { down: false, refused: 0 };
    const control = {
      info: unixLitestreamControl.info,
      sync: (socket: string, db: string, deadline: number) => {
        if (bucket.down) {
          bucket.refused++;
          return Promise.reject(new Error("the bucket does not answer"));
        }
        return unixLitestreamControl.sync(socket, db, deadline);
      },
    };
    await withReplicationEnv(async (env) => {
      await Deno.writeTextFile(
        join(env.repoDir, ".swamp.yaml"),
        "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\n" +
          `datastore:\n  type: filesystem\n  path: ${
            JSON.stringify(env.datastorePath)
          }\n  format: 3\n`,
      );
      const opened = await requireInitializedRepoUnlocked({
        repoDir: env.repoDir,
        outputMode: "log",
      });
      await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
      const repo = {
        ...opened,
        modelType: ModelType.create("test/unused"),
      } as unknown as ServeRepo;
      const cursor = () =>
        v3DatastoreFor(env.repoDir, env.config).commitStore.highWaterMark()
          .cursor;
      const workflow = await orderWorkflow(repo);
      let publishedAtAck = -1;
      using source = registerUpstreamType((inner) => ({
        run: ({ emit, signal }) =>
          inner.run({
            signal,
            emit: async (event) => {
              await emit(event);
              publishedAtAck = publishedCursor(env);
            },
          }),
      }));
      const settings = await eventSettings(env.repoDir, [{
        type: source.type,
        workflow: workflow.name,
      }]);
      {
        await using serve = eventServe(repo, settings);
        bucket.down = true;
        serve.host.lead();
        source.upstream.publish({ total: 3 }, { orderId: "o-1" });
        await waitFor(
          async () => (await runsOf(repo, workflow)).length === 1,
          "the run is recorded here",
        );
        const committed = cursor();
        const refused = bucket.refused;
        await waitFor(
          () => bucket.refused >= refused + 2,
          "the event asks the bucket again",
        );
        assertEquals(source.upstream.acknowledged(), 0);

        bucket.down = false;
        await waitFor(
          () => source.upstream.acknowledged() === 1,
          "the event is acknowledged",
          { timeoutMs: 30_000 },
        );
        assert(
          publishedAtAck >= committed,
          `acknowledged at ${publishedAtAck} with the run at ${committed}`,
        );
      }
      await closeV3Datastores();
    }, { deps: { control } });
  },
});
