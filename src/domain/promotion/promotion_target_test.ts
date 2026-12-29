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

import { assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../errors.ts";
import { ItemDigest } from "./item_digest.ts";
import { PromotionRecord } from "./promotion_record.ts";
import { promotionTarget } from "./promotion_target.ts";

const DIGEST = ItemDigest.parse("a".repeat(64));

function found() {
  const record = PromotionRecord.start({
    workspace: "edge-dns",
    serverAddress: "https://serve.acme.internal",
    repoId: "repo-1",
    serverName: "edge",
  });
  record.setSent({ kind: "behavior", name: "dns" }, DIGEST);
  return { kind: "found" as const, record };
}

Deno.test("promotionTarget: the record's server name, with what was sent to it", () => {
  const target = promotionTarget({ workspace: "edge-dns", record: found() });
  assertEquals(target.serverName, "edge");
  assertEquals(target.needsExisting, false);
  assertEquals([...target.sent], [["behavior:dns", DIGEST]]);
});

Deno.test("promotionTarget: a name that is the record's needs nothing more", () => {
  const target = promotionTarget({
    workspace: "edge-dns",
    requestedName: "edge",
    record: found(),
  });
  assertEquals(target.needsExisting, false);
  assertEquals(target.sent.size, 1);
});

Deno.test("promotionTarget: another name needs --existing and has nothing sent", () => {
  assertEquals(
    promotionTarget({
      workspace: "edge-dns",
      requestedName: "edge-dns",
      record: found(),
    }),
    { serverName: "edge-dns", needsExisting: true, sent: new Map() },
  );
});

Deno.test("promotionTarget: without a usable record the name is the workspace's", () => {
  for (const kind of ["absent", "other_repo"] as const) {
    assertEquals(
      promotionTarget({ workspace: "edge-dns", record: { kind } }),
      { serverName: "edge-dns", needsExisting: true, sent: new Map() },
    );
  }
});

Deno.test("promotionTarget: refuses a name no workspace can have", () => {
  for (const requestedName of ["", "Edge", "a/b", "../x"]) {
    assertThrows(
      () =>
        promotionTarget({
          workspace: "edge-dns",
          requestedName,
          record: { kind: "absent" },
        }),
      UserError,
      "Invalid workspace name",
    );
  }
});
