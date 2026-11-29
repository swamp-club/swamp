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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  closeV3Datastores,
  confirmV3Replicated,
  holdV3Writer,
  startDeferredV3Replication,
  startV3ReplicationUpkeep,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { V3ReplicationError } from "../src/domain/datastore_v3/litestream_replication.ts";
import {
  commitIn,
  SIDECAR_TESTS_IGNORED,
  withReplicationEnv,
} from "./datastore_v3_litestream_helpers.ts";

const ignore = SIDECAR_TESTS_IGNORED;

/** settles is read after other work had its turn, so a pending wait stays false */
function tracked(promise: Promise<void>): {
  readonly done: Promise<void>;
  settled: () => boolean;
} {
  let settled = false;
  const done = promise.finally(() => {
    settled = true;
  });
  done.catch(() => {});
  return { done, settled: () => settled };
}

function otherWorkRuns(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 200));
}

Deno.test({
  name:
    "deferred sidecar: a promotion commits with no sidecar held, and a confirm waits for the sidecar's start, then covers the commit",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      assertEquals(
        await holdV3Writer(env.config, env.repoDir, {
          retakeLost: true,
          deferReplication: true,
        }),
        "writer",
      );
      await commitIn(env, 2);
      assertEquals(env.launchedSupervisors().length, 0, "no sidecar yet");
      const confirm = tracked(confirmV3Replicated(env.datastorePath));
      await otherWorkRuns();
      assertEquals(confirm.settled(), false, "the confirm waits for the start");
      assertEquals(env.launchedSupervisors().length, 0);
      startDeferredV3Replication(env.datastorePath);
      await confirm.done;
      assert(env.launchedSupervisors().length > 0);
      await closeV3Datastores();
    });
  },
});

Deno.test({
  name:
    "deferred sidecar: the replication upkeep's probe leaves a deferred sidecar alone until it starts",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir, {
        retakeLost: true,
        deferReplication: true,
      });
      const upkeep = startV3ReplicationUpkeep(env.repoDir, env.config, {
        probeIntervalMs: 20,
      });
      try {
        await commitIn(env, 1);
        await otherWorkRuns();
        assertEquals(
          env.launchedSupervisors().length,
          0,
          "no probe started one",
        );
        startDeferredV3Replication(env.datastorePath);
        await confirmV3Replicated(env.datastorePath);
        await waitFor(
          () => env.launchedSupervisors().length > 0,
          "the deferred sidecar",
        );
      } finally {
        await upkeep.stop();
      }
      await closeV3Datastores();
    });
  },
});

Deno.test({
  name:
    "deferred sidecar: teardown drops one never started, so a waiting confirm fails and the commits are reported unconfirmed",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir, {
        retakeLost: true,
        deferReplication: true,
      });
      await commitIn(env, 1);
      const confirm = tracked(confirmV3Replicated(env.datastorePath));
      await assertRejects(() => closeV3Datastores(), V3ReplicationError);
      await assertRejects(() => confirm.done, V3ReplicationError);
      assertEquals(env.launchedSupervisors().length, 0);
    });
  },
});
