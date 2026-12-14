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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  followVerdict,
  type ObservedWorkspace,
  stopVerdict,
} from "./attached_start.ts";
import { HostedWorkspace } from "./hosted_workspace.ts";

const T0 = new Date("2026-12-01T10:00:00.000Z");
const mine = HostedWorkspace.active("edge-dns").attach("/srv/edge-dns", T0);

const arbDate = fc.date({
  min: new Date("2026-12-01T09:00:00.000Z"),
  max: new Date("2026-12-01T11:00:00.000Z"),
  noInvalidDate: true,
});

const arbStatus: fc.Arbitrary<ObservedWorkspace | null | undefined> = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.record({
    state: fc.constantFrom(
      "stopped" as const,
      "starting" as const,
      "ready" as const,
      "backoff" as const,
      "failed" as const,
    ),
    wanted: fc.constantFrom(
      "active" as const,
      "suspended" as const,
      "deleted" as const,
    ),
    reason: fc.option(fc.string(), { nil: null }),
    updatedAt: arbDate.map((d) => d.toISOString()),
  }),
);

const arbRecord: fc.Arbitrary<HostedWorkspace | null | undefined> = fc.oneof(
  fc.constant(mine),
  fc.constant(null),
  fc.constant(undefined),
  arbDate.map((d) => mine.resume(d)),
  arbDate.map((d) => mine.suspend(d)),
  arbDate.map((d) => mine.attach("/srv/edge-dns", d)),
);

Deno.test("followVerdict: a record not the owner's or a gone host always ends the follow, and ready needs a ready status", () => {
  fc.assert(
    fc.property(
      arbRecord,
      arbStatus,
      fc.boolean(),
      fc.boolean(),
      (record, status, hostLive, readyBefore) => {
        const verdict = followVerdict({
          record,
          status,
          hostLive,
          mine: mine.changedAt!,
          readyBefore,
        });
        if (!hostLive) assert(verdict.kind === "host-gone");
        else if (
          record === null ||
          (record !== undefined && !record.heldBy(mine.changedAt!))
        ) {
          assert(verdict.kind === "replaced");
        }
        if (verdict.kind === "ready") {
          assert(status?.state === "ready");
        }
        if (verdict.kind === "failed") {
          assert(status?.state === "failed" && status.wanted === "active");
          assert(Date.parse(status.updatedAt) >= T0.getTime());
        }
      },
    ),
  );
});

Deno.test("stopVerdict: only a held record with a live host and a readable status that is not yet stopped waits", () => {
  const detached = mine.detach(new Date("2026-12-01T10:30:00.000Z"));
  fc.assert(
    fc.property(
      fc.oneof(arbRecord, fc.constant(detached)),
      arbStatus,
      fc.boolean(),
      fc.boolean(),
      (record, status, hostLive, unreadableTooLong) => {
        const verdict = stopVerdict({
          record,
          status,
          hostLive,
          mine: detached.changedAt!,
          unreadableTooLong,
        });
        if (verdict.kind === "wait") {
          assert(hostLive);
          assert(record !== null);
          assert(record === undefined || record.heldBy(detached.changedAt!));
          assert(status !== null);
          assert(
            status === undefined
              ? !unreadableTooLong
              : !(status.state === "stopped" && status.wanted === "suspended"),
          );
        }
      },
    ),
  );
});
