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
  createNamespace,
  formatNamespacedModelName,
  isEmptyNamespace,
  isForeignToReader,
  isReservedNamespaceName,
  namespaceCollidesWithLayout,
  ownNamespaceTerm,
  parseNamespacedModelName,
  RESERVED_NAMESPACE_NAMES,
  restoreNamespace,
  SOLO_NAMESPACE,
} from "./namespace.ts";
import {
  ALWAYS_LOCAL_SUBDIRS,
  DEFAULT_DATASTORE_SUBDIRS,
  SWAMP_OWNED_DIR_NAMES,
} from "../datastore/datastore_config.ts";

Deno.test("createNamespace: accepts valid lowercase slug", () => {
  assertEquals(createNamespace("infra") as string, "infra");
});

Deno.test("createNamespace: accepts slug with digits", () => {
  assertEquals(createNamespace("team42") as string, "team42");
});

Deno.test("createNamespace: accepts slug with hyphens", () => {
  assertEquals(createNamespace("security-prod") as string, "security-prod");
});

Deno.test("createNamespace: accepts slug starting with digit", () => {
  assertEquals(createNamespace("1team") as string, "1team");
});

Deno.test("createNamespace: accepts single character", () => {
  assertEquals(createNamespace("a") as string, "a");
});

Deno.test("createNamespace: accepts maximum length (64 chars)", () => {
  const slug = "a".repeat(64);
  assertEquals(createNamespace(slug) as string, slug);
});

Deno.test("createNamespace: throws on empty string", () => {
  assertThrows(
    () => createNamespace(""),
    Error,
    "Namespace cannot be empty",
  );
});

Deno.test("createNamespace: throws on exceeding max length", () => {
  assertThrows(
    () => createNamespace("a".repeat(65)),
    Error,
    "Namespace must be at most 64 characters",
  );
});

Deno.test("createNamespace: throws on uppercase letters", () => {
  assertThrows(
    () => createNamespace("Infra"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on underscores", () => {
  assertThrows(
    () => createNamespace("my_ns"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on dots", () => {
  assertThrows(
    () => createNamespace("my.ns"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on spaces", () => {
  assertThrows(
    () => createNamespace("my ns"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on leading hyphen", () => {
  assertThrows(
    () => createNamespace("-infra"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on trailing hyphen", () => {
  assertThrows(
    () => createNamespace("infra-"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on consecutive hyphens at end", () => {
  assertThrows(
    () => createNamespace("team--"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on slash", () => {
  assertThrows(
    () => createNamespace("a/b"),
    Error,
    "Namespace must match",
  );
});

Deno.test("createNamespace: throws on colon", () => {
  assertThrows(
    () => createNamespace("a:b"),
    Error,
    "Namespace must match",
  );
});

Deno.test("SOLO_NAMESPACE: is empty string", () => {
  assertEquals(SOLO_NAMESPACE as string, "");
});

Deno.test("SOLO_NAMESPACE: isEmptyNamespace returns true", () => {
  assertEquals(isEmptyNamespace(SOLO_NAMESPACE), true);
});

Deno.test("isEmptyNamespace: returns false for non-empty namespace", () => {
  assertEquals(isEmptyNamespace(createNamespace("infra")), false);
});

Deno.test("createNamespace: equal slugs produce identical values", () => {
  const a = createNamespace("infra");
  const b = createNamespace("infra");
  assertEquals(a === b, true);
});

Deno.test("createNamespace: different slugs are not equal", () => {
  const a = createNamespace("infra");
  const b = createNamespace("security");
  assertEquals(a === b, false);
});

Deno.test("parseNamespacedModelName: returns undefined namespace when no colon", () => {
  const result = parseNamespacedModelName("scanner");
  assertEquals(result, { namespace: undefined, modelName: "scanner" });
});

Deno.test("parseNamespacedModelName: splits on first colon", () => {
  const result = parseNamespacedModelName("security:scanner");
  assertEquals(result, { namespace: "security", modelName: "scanner" });
});

Deno.test("parseNamespacedModelName: handles wildcard namespace", () => {
  const result = parseNamespacedModelName("*:scanner");
  assertEquals(result, { namespace: "*", modelName: "scanner" });
});

Deno.test("parseNamespacedModelName: multiple colons — first colon wins", () => {
  const result = parseNamespacedModelName("a:b:c");
  assertEquals(result, { namespace: "a", modelName: "b:c" });
});

Deno.test("parseNamespacedModelName: empty prefix treated as no namespace", () => {
  const result = parseNamespacedModelName(":model");
  assertEquals(result, { namespace: undefined, modelName: "model" });
});

Deno.test("parseNamespacedModelName: throws on empty model name", () => {
  assertThrows(
    () => parseNamespacedModelName("ns:"),
    Error,
    "behavior name is empty",
  );
});

Deno.test("parseNamespacedModelName: throws on empty input", () => {
  assertThrows(
    () => parseNamespacedModelName(""),
    Error,
    "input is empty",
  );
});

Deno.test("parseNamespacedModelName: handles model name with slashes", () => {
  const result = parseNamespacedModelName("infra:@swamp/echo");
  assertEquals(result, { namespace: "infra", modelName: "@swamp/echo" });
});

Deno.test("parseNamespacedModelName: plain model name with no special chars", () => {
  const result = parseNamespacedModelName("my-model");
  assertEquals(result, { namespace: undefined, modelName: "my-model" });
});

Deno.test("formatNamespacedModelName: returns bare name when namespace undefined", () => {
  assertEquals(formatNamespacedModelName(undefined, "scanner"), "scanner");
});

Deno.test("formatNamespacedModelName: returns bare name when namespace empty", () => {
  assertEquals(formatNamespacedModelName("", "scanner"), "scanner");
});

Deno.test("formatNamespacedModelName: prefixes namespace with colon", () => {
  assertEquals(
    formatNamespacedModelName("security", "scanner"),
    "security:scanner",
  );
});

Deno.test("formatNamespacedModelName: round-trips with parseNamespacedModelName", () => {
  const formatted = formatNamespacedModelName("infra", "@swamp/echo");
  const parsed = parseNamespacedModelName(formatted);
  assertEquals(parsed, { namespace: "infra", modelName: "@swamp/echo" });
});

Deno.test("RESERVED_NAMESPACE_NAMES: is every name swamp uses in .swamp/", () => {
  assertEquals(
    [...RESERVED_NAMESPACE_NAMES].sort(),
    [...SWAMP_OWNED_DIR_NAMES].sort(),
  );
});

Deno.test("RESERVED_NAMESPACE_NAMES: holds every datastore layout directory", () => {
  for (const dir of [...DEFAULT_DATASTORE_SUBDIRS, ...ALWAYS_LOCAL_SUBDIRS]) {
    assertEquals(RESERVED_NAMESPACE_NAMES.has(dir), true, dir);
  }
});

Deno.test("createNamespace: rejects swamp's own .swamp/ names outside the datastore layout (swamp-club#3691)", () => {
  for (
    const name of [
      "vault",
      "definitions",
      "workflows",
      "datastore-bundles",
      "pulled-extensions",
      "inputs",
      "inputs-evaluated",
      "resources",
      "cache",
      "start",
      "repos",
      "deno",
      "source",
    ]
  ) {
    assertThrows(() => createNamespace(name), Error, "is reserved", name);
  }
});

Deno.test("createNamespace: rejects every reserved name", () => {
  for (const name of RESERVED_NAMESPACE_NAMES) {
    assertThrows(
      () => createNamespace(name),
      Error,
      "is reserved: it is a directory of the datastore layout",
    );
  }
});

Deno.test("createNamespace: accepts names that only resemble a reserved name", () => {
  for (const slug of ["data-1", "mydata", "datas", "output", "my-logs"]) {
    assertEquals(createNamespace(slug) as string, slug);
  }
});

Deno.test("restoreNamespace: accepts a reserved name", () => {
  assertEquals(restoreNamespace("data") as string, "data");
});

Deno.test("restoreNamespace: still rejects a malformed slug", () => {
  assertThrows(() => restoreNamespace(""), Error, "Namespace cannot be empty");
  assertThrows(
    () => restoreNamespace("Not Valid"),
    Error,
    "Namespace must match",
  );
  assertThrows(
    () => restoreNamespace("a".repeat(65)),
    Error,
    "at most 64 characters",
  );
});

Deno.test("isReservedNamespaceName: true only for layout directory names", () => {
  assertEquals(isReservedNamespaceName("data"), true);
  assertEquals(isReservedNamespaceName("workflow-runs"), true);
  assertEquals(isReservedNamespaceName("infra"), false);
});

Deno.test("namespaceCollidesWithLayout: true for a reserved name with no directories", () => {
  assertEquals(namespaceCollidesWithLayout("outputs", []), true);
});

Deno.test("namespaceCollidesWithLayout: true for a configured directory", () => {
  assertEquals(
    namespaceCollidesWithLayout("scratch", ["data", "scratch"]),
    true,
  );
});

Deno.test("namespaceCollidesWithLayout: false for an unrelated name", () => {
  assertEquals(
    namespaceCollidesWithLayout("infra", ["data", "scratch"]),
    false,
  );
});

Deno.test("namespaceCollidesWithLayout: a name reserved for swamp's own .swamp/ directories does not collide with the v2 layout (swamp-club#3691)", () => {
  for (const name of ["workflows", "vault", "definitions", "log"]) {
    assertEquals(isReservedNamespaceName(name), true, name);
    assertEquals(namespaceCollidesWithLayout(name, []), false, name);
  }
  assertEquals(namespaceCollidesWithLayout("data", []), true);
});

Deno.test("isForeignToReader: a row of the reader's namespace is its own", () => {
  for (const readsSoloNamespace of [false, true]) {
    assertEquals(
      isForeignToReader("eng", { namespace: "eng", readsSoloNamespace }),
      false,
    );
    assertEquals(
      isForeignToReader("", { namespace: "", readsSoloNamespace }),
      false,
    );
  }
});

Deno.test("isForeignToReader: a row of another named namespace is foreign", () => {
  for (const readsSoloNamespace of [false, true]) {
    assertEquals(
      isForeignToReader("security", { namespace: "eng", readsSoloNamespace }),
      true,
    );
    assertEquals(
      isForeignToReader("security", { namespace: "", readsSoloNamespace }),
      true,
    );
  }
});

Deno.test("isForeignToReader: a solo row is a namespaced reader's own unless it reads the solo namespace (swamp-club#3785)", () => {
  assertEquals(
    isForeignToReader("", { namespace: "eng", readsSoloNamespace: false }),
    false,
  );
  assertEquals(
    isForeignToReader("", { namespace: "eng", readsSoloNamespace: true }),
    true,
  );
});

Deno.test("ownNamespaceTerm: quotes and escapes the namespace as a CEL string", () => {
  assertEquals(ownNamespaceTerm("team-a"), 'ns == "team-a"');
  assertEquals(ownNamespaceTerm(""), 'ns == ""');
  assertEquals(ownNamespaceTerm('a"b\\c'), 'ns == "a\\"b\\\\c"');
});
