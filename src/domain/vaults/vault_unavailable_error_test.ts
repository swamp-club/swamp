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
  VaultUnavailableError,
} from "./vault_unavailable_error.ts";

Deno.test("VaultUnavailableError: an unavailable type names the type and how to get it", () => {
  const error = VaultUnavailableError.typeUnavailable(
    "v",
    "@acme/kv",
    new Error("secret detail"),
  );
  assert(error instanceof UserError);
  assertEquals(error.code, "vault_type_unavailable");
  assertStringIncludes(error.message, "Vault 'v' exists");
  assertStringIncludes(error.message, "'@acme/kv' is not available");
  assertStringIncludes(error.message, "swamp extension pull");
  assert(!/not found|vault create|secret detail/i.test(error.message));
});

Deno.test("VaultUnavailableError: a load failure keeps provider text out of its message", () => {
  const error = VaultUnavailableError.loadFailed(
    "v",
    "@acme/kv",
    new Error("profile hunter2 does not exist"),
  );
  assertEquals(error.code, "vault_load_failed");
  assertEquals(error.reason, "profile hunter2 does not exist");
  assertStringIncludes(error.message, "swamp vault edit v");
  assert(!error.message.includes("hunter2"));
  assert(!/not found|vault create/i.test(error.message));
});

Deno.test("isVaultUnavailableError: matches the class only", () => {
  assert(isVaultUnavailableError(
    VaultUnavailableError.loadFailed("v", "t", "odd"),
  ));
  assert(!isVaultUnavailableError(new UserError("x", "vault_load_failed")));
});

Deno.test("VaultUnavailableError: an unreadable vault file stays out of the message", () => {
  const cause = new Error("/repo/vaults/t/does not exist.yaml has expired");
  for (
    const error of [
      VaultUnavailableError.configUnreadable("v", cause),
      VaultUnavailableError.noImplicitChoice(cause),
    ]
  ) {
    assert(isVaultUnavailableError(error));
    assertEquals(error.code, "vault_config_unreadable");
    assertEquals(error.vaultType, undefined);
    assertEquals(error.reason, cause.message);
    assert(!error.message.includes("/repo"));
    assert(!/not found|not exist|expired|vault create/i.test(error.message));
  }
});
