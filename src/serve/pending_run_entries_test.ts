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
import {
  confirmingOncePerPass,
  PendingRunEntries,
} from "./pending_run_entries.ts";

const ENTRY = {
  id: "a",
  source: "webhook" as const,
  workflowIdOrName: "wf",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function lockedTracker(options: { put?: () => Promise<void> } = {}) {
  const remote: string[] = [];
  const local: string[] = [];
  const state = { locked: true };
  const entries = new PendingRunEntries({
    runTracker: {
      enqueuePendingRun: () => {},
      deletePendingRun: (id) => {
        if (state.locked) throw new Error("database is locked");
        local.push(id);
      },
    },
    controlPlaneStore: {
      put: options.put ?? (() => Promise.resolve()),
      delete: (key) => {
        remote.push(key);
        return Promise.resolve();
      },
    },
  });
  return { entries, remote, local, state };
}

Deno.test("PendingRunEntries.forget: a local delete that throws does not reject, still deletes the shared copy, and is owed until it works", async () => {
  const h = lockedTracker();
  await h.entries.forget("a");
  assertEquals(h.remote, ["pending-runs/a"]);
  assertEquals(h.entries.isOwed("a"), true);
  h.state.locked = false;
  await h.entries.forget("a");
  assertEquals(h.local, ["a"]);
  assertEquals(h.entries.isOwed("a"), false);
});

Deno.test("PendingRunEntries.write: a refused entry's shared copy is deleted even when its local delete throws", async () => {
  const h = lockedTracker({ put: () => Promise.reject(new Error("down")) });
  await assertRejects(() => h.entries.write(ENTRY), Error, "down");
  await h.entries.settled();
  assertEquals(h.remote, ["pending-runs/a"]);
  assertEquals([h.entries.held.has("a"), h.entries.isOwed("a")], [false, true]);
});

Deno.test("confirmingOncePerPass: every record is confirmed on its own until one fails, and then none is asked for again", async () => {
  let asked = 0;
  let down = false;
  const confirm = confirmingOncePerPass(() => {
    asked++;
    return down ? Promise.reject(new Error("bucket down")) : Promise.resolve();
  });
  await confirm();
  await confirm();
  assertEquals(asked, 2);
  down = true;
  await assertRejects(confirm, Error, "bucket down");
  down = false;
  await assertRejects(confirm, Error, "bucket down");
  assertEquals(asked, 3);
});
