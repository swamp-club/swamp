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

import { assert, assertStringIncludes } from "@std/assert";
import {
  VaultEditReplySchema,
  VaultReadSecretReplySchema,
} from "../src/serve/reply_schemas.ts";
import { MalformedServerReplyError } from "../src/cli/remote_run.ts";

Deno.test("VaultReadSecretReplySchema: a secret of the wrong type is refused without its text in the error", () => {
  const secret = "hunter2-0f9e8d7c";
  for (
    const value of [
      [secret],
      { [secret]: secret },
      { nested: { value: secret } },
      [{ value: secret }],
      987654321012,
    ]
  ) {
    const parsed = VaultReadSecretReplySchema.safeParse({
      data: { vaultName: "v", secretKey: "k", value },
    });
    assert(!parsed.success, JSON.stringify(value));
    const error = new MalformedServerReplyError(
      "http://localhost:1",
      "vault.read-secret",
      parsed.error.issues[0],
    );
    assertStringIncludes(error.message, "at data.value");
    assert(!error.message.includes(secret), error.message);
    assert(!error.message.includes("987654321012"), error.message);
  }
});

Deno.test("VaultEditReplySchema: a null renamedFrom is refused, as the renderer tests it only against undefined", () => {
  const schema = VaultEditReplySchema;
  const data = { status: "updated", name: "n", type: "t", path: "p" };
  assert(schema.safeParse({ data: { ...data, renamedFrom: "o" } }).success);
  assert(!schema.safeParse({ data: { ...data, renamedFrom: null } }).success);
});
