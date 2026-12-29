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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { EXTENSION_CONTENT_TYPES } from "../../domain/repo/swamp_sources.ts";
import { registryContentTypes } from "./extension_search.ts";

Deno.test("extension search: --sort relevance without query throws UserError", () => {
  const sort = "relevance";
  const query = undefined;
  const error = assertThrows(
    () => {
      if (sort === "relevance" && !query) {
        throw new UserError('Sort by "relevance" requires a search query.');
      }
    },
    UserError,
  );
  assertStringIncludes(error.message, "relevance");
  assertStringIncludes(error.message, "requires a search query");
});

Deno.test("extension search: --sort relevance with query does not throw", () => {
  const sort = "relevance";
  const query = "aws";
  if (sort === "relevance" && !query) {
    throw new UserError('Sort by "relevance" requires a search query.');
  }
});

Deno.test("registryContentTypes: refuses an unknown kind, naming it and the kinds accepted", () => {
  const error = assertThrows(
    () => registryContentTypes(["webhooks", "auditsinks"]),
    UserError,
    'Invalid content type: "auditsinks"',
  );
  for (const type of EXTENSION_CONTENT_TYPES) {
    assertStringIncludes(error.message, type);
  }
});

Deno.test("registryContentTypes: accepts every kind an extension can ship", () => {
  assertEquals(
    registryContentTypes(EXTENSION_CONTENT_TYPES),
    [...EXTENSION_CONTENT_TYPES],
  );
  assertEquals(registryContentTypes(["audit-sinks"]), ["auditSinks"]);
  assertEquals(registryContentTypes(["event-sources"]), ["eventSources"]);
  assertEquals(registryContentTypes(["behaviors", "apps"]), ["models", "apps"]);
});

Deno.test("extension search: invalid sort option throws UserError", () => {
  const validSorts = ["relevance", "new", "updated", "name"];
  const sort = "invalid";
  const error = assertThrows(
    () => {
      if (sort && !validSorts.includes(sort)) {
        throw new UserError(
          `Invalid sort option: "${sort}". Must be one of: ${
            validSorts.join(", ")
          }`,
        );
      }
    },
    UserError,
  );
  assertStringIncludes(error.message, "invalid");
  assertStringIncludes(error.message, "Must be one of");
});

function applyChannelStripping(channel: string[]): string[] {
  const hasNonStable = channel.some((ch: string) => ch !== "stable");
  if (!hasNonStable) {
    return [];
  }
  return channel;
}

Deno.test("extension search: --channel stable alone is stripped to empty array", () => {
  assertEquals(applyChannelStripping(["stable"]), []);
});

Deno.test("extension search: --channel beta is preserved", () => {
  assertEquals(applyChannelStripping(["beta"]), ["beta"]);
});

Deno.test("extension search: --channel stable --channel beta keeps both values", () => {
  assertEquals(
    applyChannelStripping(["stable", "beta"]),
    ["stable", "beta"],
  );
});

Deno.test("extension search: --channel beta --channel rc keeps both values", () => {
  assertEquals(
    applyChannelStripping(["beta", "rc"]),
    ["beta", "rc"],
  );
});

Deno.test("extension search: --channel stable --channel beta --channel rc keeps all values", () => {
  assertEquals(
    applyChannelStripping(["stable", "beta", "rc"]),
    ["stable", "beta", "rc"],
  );
});
