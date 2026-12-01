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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { UserError } from "../errors.ts";
import {
  isVaultUnavailableError,
  UnsupportedVaultTypeError,
  VaultUnavailableError,
} from "./vault_unavailable_error.ts";

Deno.test("VaultUnavailableError: an unsupported type names the type and how to get it", () => {
  const error = VaultUnavailableError.fromLoadFailure(
    "v",
    "@acme/kv",
    new UnsupportedVaultTypeError("Unsupported vault type: '@acme/kv'"),
  );
  assert(error instanceof UserError);
  assertEquals(error.code, "vault_type_unavailable");
  assertEquals(error.clientMessage, error.message);
  assertStringIncludes(error.message, "Vault 'v' exists");
  assertStringIncludes(error.message, "'@acme/kv' is not available");
  assertStringIncludes(error.message, "swamp extension pull");
  assert(!/not found|vault create/i.test(error.message));
});

Deno.test("VaultUnavailableError: a load failure keeps the reason out of clientMessage", () => {
  const error = VaultUnavailableError.fromLoadFailure(
    "v",
    "@acme/kv",
    new Error("region s3cret was not found"),
  );
  assertEquals(error.code, "vault_load_failed");
  assertStringIncludes(error.message, "region s3cret was not found");
  assertStringIncludes(error.message, "swamp vault edit v");
  assert(!error.clientMessage.includes("s3cret"));
  assert(!/not found|vault create/i.test(error.clientMessage));
});

Deno.test("isVaultUnavailableError: matches the class only", () => {
  assert(isVaultUnavailableError(
    VaultUnavailableError.fromLoadFailure("v", "t", "odd"),
  ));
  assert(!isVaultUnavailableError(new UserError("x", "vault_load_failed")));
});
