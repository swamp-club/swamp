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
import {
  closeV3Datastores,
  confirmV3Replicated,
  holdV3Writer,
  V3_FIRST_IMAGE_SPAN,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { withCapturedSpans } from "../src/infrastructure/tracing/span_test_helpers.ts";
import {
  commitIn,
  SIDECAR_TESTS_IGNORED,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";

Deno.test({
  name:
    "first image: a new lineage's first confirm records its bytes and the time since the lease was taken, once",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withCapturedSpans(async (spans) => {
      await withReplicationEnv(async (env) => {
        const before = Date.now();
        await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
        await commitIn(env, 3, 4096);
        await confirmV3Replicated(env.datastorePath);
        await commitIn(env, 1);
        await confirmV3Replicated(env.datastorePath);
        const images = spans.filter((s) => s.name === V3_FIRST_IMAGE_SPAN);
        assertEquals(images.length, 1, "only the lineage's first confirm");
        const image = images[0];
        const bytes = image.attributes[
          "swamp.datastore.v3.first_image_bytes"
        ] as number;
        assert(bytes > 0, `${bytes}`);
        assert(
          bytes <= (await Deno.stat(
            v3CommitsDbPath(env.datastorePath, env.repoDir),
          )).size,
        );
        const sinceTake = image.attributes[
          "swamp.datastore.v3.since_take_ms"
        ] as number;
        assert(
          sinceTake >= 0 && sinceTake <= Date.now() - before,
          `${sinceTake}`,
        );
        await closeV3Datastores();
      });
    });
  },
});
