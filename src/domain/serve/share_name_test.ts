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

import { assertEquals, assertThrows } from "@std/assert";
import {
  MAX_SHARE_NAME_LENGTH,
  shareDataNameFor,
  ShareDigest,
  ShareName,
  ShareNameError,
} from "./share_name.ts";
import {
  shareDataNameProblem,
  shareSlugProblem,
} from "../extensions/manifest_share.ts";
import { InstanceId } from "./instance_id.ts";

Deno.test("ShareName.parse: splits the extension from the share at the last slash", () => {
  const name = ShareName.parse("@swamp/instance-sbom/sbom");
  assertEquals(name.extension, "@swamp/instance-sbom");
  assertEquals(name.share, "sbom");
  assertEquals(name.value, "@swamp/instance-sbom/sbom");
  assertEquals(JSON.stringify(name), '"@swamp/instance-sbom/sbom"');
  const nested = ShareName.parse("@acme/tools/inventory/hosts-1");
  assertEquals(nested.extension, "@acme/tools/inventory");
  assertEquals(nested.share, "hosts-1");
});

Deno.test("ShareName.parse: refuses names that break the extension or slug rule, without echoing them", () => {
  const refused: unknown[] = [
    undefined,
    42,
    "",
    "sbom",
    "@swamp/sbom",
    "swamp/instance-sbom/sbom",
    "@Swamp/instance-sbom/sbom",
    "@swamp/instance-sbom/SBOM",
    "@swamp/instance-sbom/-sbom",
    "@swamp/instance-sbom/",
    "@swamp/instance-sbom/s_bom",
    "@swamp/instance-sbom/" + "a".repeat(33),
    "@swamp/" + "a".repeat(MAX_SHARE_NAME_LENGTH) + "/sbom",
    "@swamp/instance-sbom/sb\u001bom",
    "@swamp/instance sbom/sbom",
  ];
  for (const input of refused) {
    const error = assertThrows(() => ShareName.parse(input), ShareNameError);
    if (typeof input === "string" && input.length > 0) {
      assertEquals(error.message.includes(input), false);
    }
    assertEquals(ShareName.problem(input) !== undefined, true);
  }
});

Deno.test("shareSlugProblem: accepts short lower-case slugs only", () => {
  assertEquals(shareSlugProblem("sbom"), undefined);
  assertEquals(shareSlugProblem("a".repeat(32)), undefined);
  assertEquals(shareSlugProblem("0-x"), undefined);
  for (const slug of ["", "A", "-a", "a_b", "a/b", "a".repeat(33), 1]) {
    assertEquals(shareSlugProblem(slug) !== undefined, true);
  }
});

Deno.test("ShareDigest.of: is the SHA-256 hex of the exact bytes", async () => {
  const digest = await ShareDigest.of(new TextEncoder().encode("abc"));
  assertEquals(
    digest.value,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  const spaced = await ShareDigest.of(new TextEncoder().encode("abc "));
  assertEquals(digest.equals(spaced), false);
});

Deno.test("ShareDigest.parse: accepts 64 lower-case hex characters only", () => {
  assertEquals(ShareDigest.parse("a".repeat(64)).value, "a".repeat(64));
  for (const value of ["A".repeat(64), "a".repeat(63), "g".repeat(64), 1]) {
    assertEquals(ShareDigest.isValid(value), false);
    assertThrows(() => ShareDigest.parse(value));
  }
});

Deno.test("shareDataNameFor: fills every {instanceId} with the instance's id", () => {
  const id = InstanceId.create("6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11");
  assertEquals(
    shareDataNameFor({ dataName: "sbom-{instanceId}" }, id),
    "sbom-6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11",
  );
  assertEquals(shareDataNameFor({ dataName: "sbom" }, id), "sbom");
});

Deno.test("shareDataNameProblem: checks the name with {instanceId} filled in", () => {
  for (const ok of ["sbom", "sbom-{instanceId}", "{instanceId}", "a.b_c"]) {
    assertEquals(shareDataNameProblem(ok), undefined);
  }
  for (const bad of ["", "a/b", "{other}", "../x", ".hidden", "a b", 3]) {
    assertEquals(shareDataNameProblem(bad) !== undefined, true);
  }
});
