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

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { RequiredAccess } from "../domain/datastore_v3/commit_authorization.ts";
import { partitionReadRefusal } from "./datastore_api.ts";

const read = (kind: string, name: string): RequiredAccess =>
  ({
    action: "read",
    resource: { kind, name, fields: {} },
  }) as unknown as RequiredAccess;

const required = [read("data", "e1"), read("model", "e1")];

Deno.test("partitionReadRefusal: a caller who may read the model but not its data is told the grant it lacks", () => {
  const message = partitionReadRefusal(
    required,
    (access) => access.resource.kind === "model",
  );
  assertStringIncludes(message, "needs read on data:e1");
  assertStringIncludes(message, "--allow read --on data:e1");
});

Deno.test("partitionReadRefusal: a caller who may read none of the partition learns nothing of it", () => {
  assertEquals(
    partitionReadRefusal(required, () => false),
    "No such partition",
  );
});
