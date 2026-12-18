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
import { UserError } from "../../domain/errors.ts";
import type { FederationShareGetResponse } from "../../serve/protocol.ts";
import { assembleShareReply } from "./serve_member_share_get.ts";

const INSTANCE = "aaaa1111-2222-4333-8444-555555555555";

function reply(
  extra: Partial<FederationShareGetResponse> = {},
): FederationShareGetResponse {
  return {
    record: {
      memberName: "edge-1",
      memberId: "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11",
      instanceId: INSTANCE,
      share: "@swamp/instance-sbom/sbom",
      digest: "a".repeat(64),
      receivedAt: "2026-12-18T12:00:00.000Z",
      withdrawn: false,
      document: null,
    },
    version: 1,
    versions: [1],
    dataName: `share-x-${INSTANCE}`,
    ...extra,
  };
}

Deno.test("assembleShareReply: joins the parts back into the record's document", () => {
  const data = assembleShareReply(
    reply({ documentParts: 2, documentLength: 11 }),
    [{ content: '{"a":[1,' }, { content: "2]}" }],
  );
  assertEquals(data.record.document, { a: [1, 2] });
  assertEquals("documentParts" in data, false);
});

Deno.test("assembleShareReply: a whole reply is read as it came", () => {
  const whole = reply();
  const data = assembleShareReply(
    { ...whole, record: { ...whole.record, document: { b: 1 } } },
    [],
  );
  assertEquals(data.record.document, { b: 1 });
});

Deno.test("assembleShareReply: missing parts or parts that are not JSON are refused, never shown short", () => {
  assertThrows(
    () =>
      assembleShareReply(reply({ documentParts: 2, documentLength: 2 }), [
        { content: "{" },
      ]),
    UserError,
    "sent 1 of the 2 content parts",
  );
  assertThrows(
    () =>
      assembleShareReply(reply({ documentParts: 1, documentLength: 2 }), [
        { content: "{x" },
      ]),
    UserError,
    "not valid JSON",
  );
});
