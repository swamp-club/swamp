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

import {
  assertEquals,
  assertInstanceOf,
  assertStrictEquals,
} from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { vaultPreviewError } from "./vault_preview_error.ts";

Deno.test("vaultPreviewError: returns a UserError unchanged, keeping its code", () => {
  const error = new UserError("no type", "vault_type_unavailable");
  assertStrictEquals(vaultPreviewError(error), error);
});

Deno.test("vaultPreviewError: turns a coded libswamp error into a UserError", () => {
  const error = vaultPreviewError({ code: "not_found", message: "gone" });
  assertInstanceOf(error, UserError);
  assertEquals(error.message, "gone");
});

Deno.test("vaultPreviewError: returns any other error unchanged", () => {
  const error = new Error("boom");
  assertStrictEquals(vaultPreviewError(error), error);
});
