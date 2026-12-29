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
import {
  REDIRECT_REFUSED_CODE,
  refusedRedirectError,
} from "./refused_redirect.ts";

Deno.test("refusedRedirectError: names the request, the status and the target, with the remedy", () => {
  const err = refusedRedirectError(
    "https://swamp-club.test",
    "post",
    "/api/v1/extensions/push",
    307,
    "https://elsewhere.test/api/v1/extensions/push",
  );
  assertEquals(err.code, REDIRECT_REFUSED_CODE);
  assertStringIncludes(
    err.message,
    "https://swamp-club.test answered POST /api/v1/extensions/push with a redirect (HTTP 307) to https://elsewhere.test/api/v1/extensions/push.",
  );
  assertStringIncludes(err.message, "SWAMP_CLUB_URL");
  assertStringIncludes(err.message, "swamp auth login --club");
});

Deno.test("refusedRedirectError: drops the query and userinfo of the target and the query of the request", () => {
  const err = refusedRedirectError(
    "https://swamp-club.test",
    "GET",
    "/api/v1/extensions/%40a%2Fb/latest?channel=beta",
    302,
    "https://user:hunter2@storage.test/blob?X-Amz-Signature=s3cret",
  );
  assertStringIncludes(
    err.message,
    "answered GET /api/v1/extensions/%40a%2Fb/latest with a redirect (HTTP 302) to https://storage.test/blob.",
  );
  for (const leaked of ["hunter2", "s3cret", "channel=beta"]) {
    assertEquals(err.message.includes(leaked), false, leaked);
  }
});

Deno.test("refusedRedirectError: resolves a relative target against the request", () => {
  const err = refusedRedirectError(
    "https://swamp-club.test",
    "GET",
    "/api/whoami",
    301,
    "/v2/whoami",
  );
  assertStringIncludes(err.message, "to https://swamp-club.test/v2/whoami.");
});

for (const location of [null, "http://[not a url"]) {
  Deno.test(`refusedRedirectError: a target of ${location} is named as unusable`, () => {
    const err = refusedRedirectError(
      "https://swamp-club.test",
      "GET",
      "/api/whoami",
      302,
      location,
    );
    assertStringIncludes(
      err.message,
      "with a redirect (HTTP 302) that names no usable target.",
    );
  });
}
