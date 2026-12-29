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
import type { DatastoreProvider as CoreDatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import type { DatastoreProvider as PublishedDatastoreProvider } from "../packages/testing/datastore_types.ts";

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// a member added to one contract and not the other fails type checking here
const sameMembers: Exact<
  keyof CoreDatastoreProvider,
  keyof PublishedDatastoreProvider
> = true;

Deno.test("DatastoreProvider: the published contract names every member core calls, and no other", () => {
  assertEquals(sameMembers, true);
});
