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

import { assertEquals, assertRejects } from "@std/assert";
import type {
  DatastoreSyncOptions,
  LocalSyncState,
} from "../../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../../domain/errors.ts";
import { pullWholeDatastore } from "./whole_pull.ts";

const stateOf = (lazy: boolean): LocalSyncState => ({
  dirty: false,
  dirtyPaths: [],
  dirtyPathsOverflowed: false,
  lazy,
  peerDeleted: [],
  fileRecord: () => undefined,
});

/** reads its saved lazy flag during a pull, after deciding on the shortcut */
function lateReader(saved: { lazy: boolean }) {
  const pulls: DatastoreSyncOptions[] = [];
  let known = false;
  return {
    pulls,
    localSyncState: () => Promise.resolve(stateOf(saved.lazy)),
    pullChanged: (options: DatastoreSyncOptions = {}) => {
      pulls.push(options);
      const shortcut = !known || options.metadataOnly;
      known = saved.lazy;
      if (shortcut) return Promise.resolve(0);
      saved.lazy = false;
      return Promise.resolve(4);
    },
  };
}

const signal = new AbortController().signal;

Deno.test("pullWholeDatastore: a lazy cache whose index is up to date still gets its content", async () => {
  const service = lateReader({ lazy: true });
  assertEquals(await pullWholeDatastore(service, "infra", signal), 4);
  assertEquals(service.pulls.map((p) => p.namespace), ["infra", "infra"]);
});

Deno.test("pullWholeDatastore: a full cache is pulled once", async () => {
  const service = lateReader({ lazy: false });
  await pullWholeDatastore(service, undefined, signal);
  assertEquals(service.pulls.length, 1);
});

Deno.test("pullWholeDatastore: a cache still lazy after the pull is an error", async () => {
  await assertRejects(
    () =>
      pullWholeDatastore(
        {
          localSyncState: () => Promise.resolve(stateOf(true)),
          pullChanged: () => Promise.resolve(0),
        },
        undefined,
        signal,
      ),
    UserError,
    "missing content",
  );
});

Deno.test("pullWholeDatastore: a service that cannot report its state is pulled twice, as it may be lazy", async () => {
  const pulls: (boolean | undefined)[] = [];
  const pulled = await pullWholeDatastore(
    {
      pullChanged: (options) => {
        pulls.push(options?.metadataOnly);
        return Promise.resolve();
      },
    },
    undefined,
    signal,
  );
  assertEquals(pulled, 0);
  assertEquals(pulls, [true, undefined]);
});
