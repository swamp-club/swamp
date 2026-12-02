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
import fc from "fast-check";
import { isWorkspaceName } from "../workspace/workspace_name.ts";
import { ItemDigest } from "./item_digest.ts";
import {
  PromotionRecord,
  type PromotionRecordRead,
} from "./promotion_record.ts";
import { promotionTarget } from "./promotion_target.ts";

const name = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/);

const record: fc.Arbitrary<PromotionRecordRead> = fc.oneof(
  fc.constant({ kind: "absent" as const }),
  fc.constant({ kind: "other_repo" as const }),
  fc.tuple(name, fc.boolean()).map(([serverName, createPending]) => {
    const record = PromotionRecord.start({
      workspace: "local",
      serverAddress: "https://host",
      repoId: "repo",
      serverName,
      createPending,
    });
    record.setSent(
      { kind: "workflow", name: "w" },
      ItemDigest.parse("b".repeat(64)),
    );
    return { kind: "found" as const, record };
  }),
);

Deno.test("promotionTarget property: what was sent is used only for the workspace it was sent to", () => {
  fc.assert(
    fc.property(
      name,
      fc.option(name, { nil: undefined }),
      record,
      (workspace, requestedName, record) => {
        const target = promotionTarget({ workspace, requestedName, record });
        assertEquals(isWorkspaceName(target.serverName), true);
        if (requestedName !== undefined) {
          assertEquals(target.serverName, requestedName);
        }
        const same = record.kind === "found" &&
          record.record.serverName === target.serverName &&
          !record.record.createPending;
        assertEquals(target.needsExisting, !same);
        assertEquals(target.sent.size, same ? 1 : 0);
        if (
          record.kind === "found" && requestedName === undefined &&
          !record.record.createPending
        ) {
          assertEquals(target.needsExisting, false);
        }
      },
    ),
  );
});
