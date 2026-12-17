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

import { assert, assertEquals } from "@std/assert";
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import { repoSchema, type RepoSchemaEvent } from "./schema.ts";
import {
  DatastoreBlockSchema,
  RepoMarkerSchema,
} from "../../domain/repo/repo_marker_schema.ts";

function asRecord(value: unknown): Record<string, unknown> {
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "expected an object node in the generated schema",
  );
  return value as Record<string, unknown>;
}

async function schema(): Promise<Record<string, unknown>> {
  const events = await collect<RepoSchemaEvent>(
    repoSchema(createLibSwampContext()),
  );
  assertEquals(events.length, 1);
  const completed = events[0] as Extract<
    RepoSchemaEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  return asRecord(completed.data.schema);
}

Deno.test("repoSchema: lists every .swamp.yaml key and refuses others at the top level", async () => {
  const root = await schema();

  assertEquals(root.title, ".swamp.yaml");
  assertEquals(root.additionalProperties, false);
  assertEquals(
    Object.keys(asRecord(root.properties)).sort(),
    Object.keys(RepoMarkerSchema.shape).sort(),
  );
  assertEquals(root.required, ["swampVersion", "initializedAt"]);
});

Deno.test("repoSchema: the datastore block refuses unknown keys but leaves config open", async () => {
  const datastore = asRecord(asRecord((await schema()).properties).datastore);
  const properties = asRecord(datastore.properties);

  assertEquals(datastore.additionalProperties, false);
  assertEquals(
    Object.keys(properties).sort(),
    Object.keys(DatastoreBlockSchema.shape).sort(),
  );
  assertEquals(asRecord(properties.config).additionalProperties, {});
  assertEquals(asRecord(properties.managedConfig).type, ["boolean", "string"]);
});
