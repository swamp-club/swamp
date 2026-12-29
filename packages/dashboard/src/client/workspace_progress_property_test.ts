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
import fc from "fast-check";
import {
  type ConsoleWorkspace,
  pendingChange,
} from "./host_console_workspaces.ts";
import type { WorkspaceAction } from "./workspace_actions.ts";
import {
  followAction,
  observeList,
  withAccepted,
} from "./workspace_progress.ts";

function ws(fields: Partial<ConsoleWorkspace> = {}): ConsoleWorkspace {
  return {
    name: "lab",
    address: null,
    wanted: "active",
    state: "ready",
    restarts: 0,
    reason: null,
    whose: "host",
    heldBy: "background",
    changedAt: "2026-11-17T10:00:00.000Z",
    observedAt: null,
    retryAt: null,
    authMode: null,
    approvalExpiresAt: null,
    allowed: null,
    ...fields,
  };
}

const workspaceArb = fc.record({
  wanted: fc.constantFrom<ConsoleWorkspace["wanted"]>(
    "active",
    "suspended",
    "deleted",
    null,
  ),
  state: fc.constantFrom<ConsoleWorkspace["state"]>(
    "ready",
    "starting",
    "backoff",
    "failed",
    "stopped",
    null,
  ),
  heldBy: fc.constantFrom<ConsoleWorkspace["heldBy"]>(
    "background",
    "terminal",
    "terminal_closed",
    "not_running",
    null,
  ),
}).map(ws);

const listArb = fc.option(workspaceArb, { nil: null }).map((w) =>
  w === null ? [] : [w]
);

const actionArb = fc.constantFrom<WorkspaceAction>(
  "keep-running",
  "suspend",
  "resume",
  "delete",
);

Deno.test("observeList: any run of lists gives an action at most one overdue message, then at most one end, and nothing after it", () => {
  fc.assert(
    fc.property(
      actionArb,
      listArb,
      fc.array(fc.tuple(listArb, fc.nat(90_000)), { maxLength: 12 }),
      (action, before, reads) => {
        let followed = followAction({}, { action, name: "lab" }, before, 0);
        let now = 0;
        let ends = 0;
        let overdue = 0;
        for (const [list, wait] of reads) {
          now += wait;
          const following = "lab" in followed;
          const next = observeList(followed, list, now);
          const goesOn = "lab" in next.followed;
          assert(next.messages.length <= (following ? 1 : 0));
          if (goesOn) overdue += next.messages.length;
          else ends += next.messages.length;
          assert(following || !goesOn, "an ended action is not taken up again");
          assertEquals(
            next.deleted.length > 0,
            following && !goesOn &&
              action === "delete" && next.messages.length === 1,
          );
          followed = next.followed;
        }
        assert(ends <= 1 && overdue <= 1);
      },
    ),
  );
});

Deno.test("withAccepted: only an accepted suspend or delete changes a list, never past its second read", () => {
  fc.assert(
    fc.property(
      actionArb,
      listArb,
      listArb,
      listArb,
      (action, before, a, b) => {
        const started = followAction({}, { action, name: "lab" }, before, 0);
        const once = observeList(started, a, 1).followed;
        const twice = observeList(once, b, 2).followed;
        const seen = withAccepted(b, twice);
        if (b.every((w) => w.wanted !== null)) assertEquals(seen, b);
        if (action === "resume" || action === "keep-running") {
          assertEquals(withAccepted(a, started), a);
        }
      },
    ),
  );
});

Deno.test("pendingChange: a workspace with nothing left to stop is never suspending", () => {
  fc.assert(
    fc.property(workspaceArb, (workspace) => {
      if (pendingChange(workspace) !== "suspending") return;
      assertEquals(workspace.wanted, "suspended");
      assert(["ready", "starting", "backoff"].includes(`${workspace.state}`));
    }),
  );
});
