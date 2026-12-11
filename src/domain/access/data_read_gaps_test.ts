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
import type { Grant } from "../models/access/grant_model.ts";
import { dataReadGaps } from "./data_read_gaps.ts";

const grant = (
  subject: string,
  actions: string[],
  on: string,
  extra: Partial<Grant> = {},
): Grant => {
  const [kind, name] = subject.split(":");
  const [resourceKind, pattern] = on.split(":");
  return {
    id: crypto.randomUUID(),
    subject: { kind, name },
    effect: "allow",
    actions,
    resource: { kind: resourceKind, pattern },
    state: "active",
    source: "cli",
    createdBy: "user:boss",
    createdAt: new Date(0).toISOString(),
    ...extra,
  } as unknown as Grant;
};

Deno.test("dataReadGaps: a subject who may run or read a model but not read its data is named with the grant that closes it", () => {
  assertEquals(
    dataReadGaps([
      grant("user:alice", ["run", "read"], "model:e1"),
      grant("user:bob", ["run"], "model:e2"),
      grant("user:bob", ["read"], "data:e2"),
      grant("user:carol", ["read"], "model:e3"),
      grant("user:carol", ["admin"], "data:*"),
      grant("user:dave", ["write"], "model:e4"),
      grant("user:erin", ["run"], "model:e5", { effect: "deny" }),
      grant("user:frank", ["run"], "model:e6", { state: "revoked" }),
    ]),
    [{
      subject: "user:alice",
      pattern: "e1",
      command:
        "swamp access grant create --subject user:alice --allow read --on data:e1",
    }],
  );
});

Deno.test("dataReadGaps: a data grant by prefix covers the models it matches, and a denied data read is no gap a grant could close", () => {
  assertEquals(
    dataReadGaps([
      grant("user:alice", ["run"], "model:prod-db"),
      grant("user:alice", ["read"], "data:prod-*"),
      grant("user:bob", ["run"], "model:prod-db"),
      grant("user:bob", ["read"], "data:prod-db", { effect: "deny" }),
      grant("user:carol", ["run"], "model:test-db"),
      grant("user:carol", ["read"], "data:prod-*"),
    ]).map((gap) => gap.subject),
    ["user:carol"],
  );
});

Deno.test("dataReadGaps: a pattern a shell would expand is quoted in the command, and a plain one is not", () => {
  assertEquals(
    dataReadGaps([grant("user:alice", ["run"], "model:prod-*")])[0].command,
    "swamp access grant create --subject user:alice --allow read --on 'data:prod-*'",
  );
});
