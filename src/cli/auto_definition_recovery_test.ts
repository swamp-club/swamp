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
import { autoDefinitionRecovery } from "./auto_definition_recovery.ts";
import {
  type DatastoreSyncOptions,
  type DatastoreSyncService,
  SyncTimeoutError,
} from "../domain/datastore/datastore_sync_service.ts";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { assertPathEquals } from "../infrastructure/persistence/path_test_helpers.ts";

const CACHE = join("cache", "repo-id");
const AUTO_DEFS = join(CACHE, "auto-definitions");

function customConfig(namespace?: string): DatastoreConfig {
  return {
    type: "@test/remote",
    config: {},
    cachePath: CACHE,
    ...(namespace ? { namespace } : {}),
  } as DatastoreConfig;
}

function recordingSync(pulled: number): {
  service: DatastoreSyncService;
  pulls: DatastoreSyncOptions[];
} {
  const pulls: DatastoreSyncOptions[] = [];
  return {
    pulls,
    service: {
      pullChanged: (options) => {
        pulls.push({ ...options, signal: undefined });
        return Promise.resolve(pulled);
      },
      pushChanged: () => Promise.resolve(0),
      markDirty: () => Promise.resolve(),
    },
  };
}

Deno.test("autoDefinitionRecovery: absent without a sync service or a cache", () => {
  const { service } = recordingSync(0);
  assertEquals(
    autoDefinitionRecovery(undefined, customConfig(), AUTO_DEFS, undefined),
    undefined,
  );
  assertEquals(
    autoDefinitionRecovery(
      service,
      { type: "filesystem", path: "store" } as DatastoreConfig,
      AUTO_DEFS,
      undefined,
    ),
    undefined,
  );
});

Deno.test("autoDefinitionRecovery: fetches the one file a typed, filename-safe name is stored at", async () => {
  const { service, pulls } = recordingSync(5);
  const hydrated: string[] = [];
  const recover = autoDefinitionRecovery(
    service,
    customConfig(),
    AUTO_DEFS,
    (path) => {
      hydrated.push(path);
      return Promise.resolve(true);
    },
  )!;

  const changed = await recover({
    type: ModelType.create("command/shell"),
    name: "item-1",
  });

  assertEquals(changed, "changed");
  assertEquals(hydrated.length, 1);
  assertPathEquals(
    hydrated[0],
    join(AUTO_DEFS, "command", "shell", "item-1.yaml"),
  );
  assertEquals(pulls, []);
});

Deno.test("autoDefinitionRecovery: a name file the datastore lacks falls back to a pull, for a binding stored under its id", async () => {
  for (
    const [pulled, changed] of [[3, "changed"], [0, "unchanged"]] as const
  ) {
    const { service, pulls } = recordingSync(pulled);
    const recover = autoDefinitionRecovery(
      service,
      customConfig(),
      AUTO_DEFS,
      () => Promise.resolve(false),
    )!;
    assertEquals(
      await recover({ type: ModelType.create("command/shell"), name: "x" }),
      changed,
    );
    assertEquals(pulls.length, 1);
    assertEquals(pulls[0].subdirs, ["auto-definitions"]);
  }
});

Deno.test("autoDefinitionRecovery: a datastore that cannot be reached reads as unreachable", async () => {
  const service: DatastoreSyncService = {
    pullChanged: () => Promise.reject(new Error("connection refused")),
    pushChanged: () => Promise.resolve(0),
    markDirty: () => Promise.resolve(),
  };
  for (
    const hydrate of [
      undefined,
      () => Promise.reject(new Error("connection refused")),
    ]
  ) {
    const recover = autoDefinitionRecovery(
      service,
      customConfig(),
      AUTO_DEFS,
      hydrate,
    )!;
    assertEquals(
      await recover({ type: ModelType.create("command/shell"), name: "x" }),
      "unreachable",
    );
  }
});

Deno.test("autoDefinitionRecovery: pulls auto-definitions for an id, an untyped name or a name stored under its id", async () => {
  const hydrated: string[] = [];
  const hydrate = (path: string) => {
    hydrated.push(path);
    return Promise.resolve(true);
  };
  for (
    const target of [
      {},
      { name: "item-1" },
      { type: ModelType.create("command/shell"), name: "@acme/Not Safe" },
    ]
  ) {
    const { service, pulls } = recordingSync(2);
    const recover = autoDefinitionRecovery(
      service,
      customConfig("team-a"),
      AUTO_DEFS,
      hydrate,
    )!;
    assertEquals(await recover(target), "changed");
    assertEquals(pulls, [{
      signal: undefined,
      subdirs: ["auto-definitions"],
      namespace: "team-a",
    }]);
  }
  assertEquals(hydrated, []);
});

Deno.test("autoDefinitionRecovery: a pull that changed nothing reads as no change", async () => {
  const { service } = recordingSync(0);
  const recover = autoDefinitionRecovery(
    service,
    customConfig(),
    AUTO_DEFS,
    undefined,
  )!;
  assertEquals(
    await recover({ type: ModelType.create("command/shell"), name: "item-1" }),
    "unchanged",
  );
});

Deno.test("autoDefinitionRecovery: a fetch that throws still falls back to the pull", async () => {
  const { service, pulls } = recordingSync(2);
  const recover = autoDefinitionRecovery(
    service,
    customConfig(),
    AUTO_DEFS,
    () => Promise.reject(new Error("reported success but wrote nothing")),
  )!;
  assertEquals(
    await recover({ type: ModelType.create("command/shell"), name: "x" }),
    "changed",
  );
  assertEquals(pulls.length, 1);
});

Deno.test("autoDefinitionRecovery: a fetch that times out is unreachable without spending a pull's budget too", async () => {
  const { service, pulls } = recordingSync(2);
  const recover = autoDefinitionRecovery(
    service,
    customConfig(),
    AUTO_DEFS,
    () => Promise.reject(new SyncTimeoutError("@test/remote", "pull", 10)),
  )!;
  assertEquals(
    await recover({ type: ModelType.create("command/shell"), name: "x" }),
    "unreachable",
  );
  assertEquals(pulls, []);
});
