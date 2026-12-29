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

import { messageFor } from "../behavior_wording.ts";
import { assertEquals, assertThrows } from "@std/assert";
import {
  canonicalTypePattern,
  namesTypePath,
  parseResourceSelector,
  resourceSelectorMatches,
  resourceSelectorToString,
  typePatternMatchesIgnoringAt,
} from "./resource_selector.ts";

Deno.test("parseResourceSelector: parses workflow selector", () => {
  const s = parseResourceSelector("workflow:@acme/*");
  assertEquals(s, { kind: "workflow", pattern: "@acme/*" });
});

Deno.test("parseResourceSelector: parses model selector", () => {
  const s = parseResourceSelector("model:@acme/deploy");
  assertEquals(s, { kind: "model", pattern: "@acme/deploy" });
});

Deno.test("parseResourceSelector: parses data selector", () => {
  const s = parseResourceSelector("data:@acme/reports-*");
  assertEquals(s, { kind: "data", pattern: "@acme/reports-*" });
});

Deno.test("parseResourceSelector: parses access selector", () => {
  const s = parseResourceSelector("access:*");
  assertEquals(s, { kind: "access", pattern: "*" });
});

Deno.test("parseResourceSelector: rejects missing colon", () => {
  assertThrows(
    () => parseResourceSelector("workflow"),
    Error,
    "expected",
  );
});

Deno.test("parseResourceSelector: rejects empty pattern", () => {
  assertThrows(
    () => parseResourceSelector("workflow:"),
    Error,
    "pattern cannot be empty",
  );
});

Deno.test("parseResourceSelector: rejects invalid kind", () => {
  assertThrows(
    () => parseResourceSelector("secret:my-secret"),
    Error,
    'expected "workflow", "behavior", "data", "access", "vault", "workspace", or "workspace-log"',
  );
});

Deno.test("parseResourceSelector: an invalid kind names the behavior kind in both spellings", () => {
  const error = assertThrows(
    () => parseResourceSelector("secret:my-secret"),
    Error,
  );
  assertEquals(
    error.message,
    'Invalid resource kind "secret": expected "workflow", "behavior", "data", "access", "vault", "workspace", or "workspace-log"',
  );
  assertEquals(
    messageFor(error, "model"),
    'Invalid resource kind "secret": expected "workflow", "model", "data", "access", "vault", "workspace", or "workspace-log"',
  );
});

Deno.test("parseResourceSelector: accepts the vault kind", () => {
  assertEquals(parseResourceSelector("vault:prod-*"), {
    kind: "vault",
    pattern: "prod-*",
  });
});

Deno.test("parseResourceSelector: accepts a workspace name, a prefix of one, or *", () => {
  for (const pattern of ["data-x", "data-*", "*", "0-*"]) {
    assertEquals(parseResourceSelector(`workspace:${pattern}`), {
      kind: "workspace",
      pattern,
    });
  }
});

Deno.test("parseResourceSelector: refuses a workspace pattern no workspace could be named", () => {
  for (
    const pattern of [
      "Data-x",
      "-data",
      "data_x",
      "@data",
      "data/x",
      "-*",
      "a".repeat(64),
    ]
  ) {
    assertThrows(
      () => parseResourceSelector(`workspace:${pattern}`),
      Error,
      "a workspace pattern is a workspace name",
    );
  }
});

Deno.test("parseResourceSelector: a workspace-log pattern is a workspace name, a prefix of one, or *, as a workspace pattern is", () => {
  for (const pattern of ["edge-dns", "edge-*", "*"]) {
    assertEquals(parseResourceSelector(`workspace-log:${pattern}`), {
      kind: "workspace-log",
      pattern,
    });
  }
  for (const pattern of ["Edge", "-edge", "a/b*"]) {
    assertThrows(
      () => parseResourceSelector(`workspace-log:${pattern}`),
      Error,
      "a workspace pattern is a workspace name",
    );
  }
});

Deno.test("resourceSelectorMatches: a workspace prefix matches the names it starts", () => {
  const selector = parseResourceSelector("workspace:data-*");
  assertEquals(resourceSelectorMatches(selector, "data-x"), true);
  assertEquals(resourceSelectorMatches(selector, "ops-x"), false);
});

Deno.test("resourceSelectorMatches: vault pattern matches vault names", () => {
  const selector = parseResourceSelector("vault:prod-*");
  assertEquals(resourceSelectorMatches(selector, "prod-db"), true);
  assertEquals(resourceSelectorMatches(selector, "staging-db"), false);
  const exact = parseResourceSelector("vault:roomcontrol");
  assertEquals(resourceSelectorMatches(exact, "roomcontrol"), true);
  assertEquals(resourceSelectorMatches(exact, "roomcontrol2"), false);
});

Deno.test("resourceSelectorToString: roundtrips with parseResourceSelector", () => {
  const original = "data:@acme/reports-*";
  const parsed = parseResourceSelector(original);
  assertEquals(resourceSelectorToString(parsed), original);
});

Deno.test("resourceSelectorMatches: exact match", () => {
  const selector = parseResourceSelector("workflow:@acme/deploy");
  assertEquals(resourceSelectorMatches(selector, "@acme/deploy"), true);
  assertEquals(resourceSelectorMatches(selector, "@acme/build"), false);
});

Deno.test("resourceSelectorMatches: suffix wildcard", () => {
  const selector = parseResourceSelector("workflow:@acme/*");
  assertEquals(resourceSelectorMatches(selector, "@acme/deploy"), true);
  assertEquals(resourceSelectorMatches(selector, "@acme/build"), true);
  assertEquals(resourceSelectorMatches(selector, "@other/deploy"), false);
});

Deno.test("resourceSelectorMatches: global wildcard", () => {
  const selector = parseResourceSelector("model:*");
  assertEquals(resourceSelectorMatches(selector, "@acme/deploy"), true);
  assertEquals(resourceSelectorMatches(selector, "anything"), true);
});

Deno.test("resourceSelectorMatches: prefix wildcard does not match mid-string", () => {
  const selector = parseResourceSelector("data:@acme/reports-*");
  assertEquals(resourceSelectorMatches(selector, "@acme/reports-q1"), true);
  assertEquals(resourceSelectorMatches(selector, "@acme/reports-"), true);
  assertEquals(resourceSelectorMatches(selector, "@acme/other"), false);
});

Deno.test("parseResourceSelector: rejects wildcard in middle of pattern", () => {
  assertThrows(
    () => parseResourceSelector("data:@acme/*pii*"),
    Error,
    "wildcard * is only supported at the end of a pattern",
  );
});

Deno.test("parseResourceSelector: rejects wildcard at start of pattern", () => {
  assertThrows(
    () => parseResourceSelector("workflow:*deploy"),
    Error,
    "wildcard * is only supported at the end of a pattern",
  );
});

Deno.test("parseResourceSelector: allows trailing wildcard", () => {
  const s = parseResourceSelector("workflow:@acme/*");
  assertEquals(s, { kind: "workflow", pattern: "@acme/*" });
});

Deno.test("parseResourceSelector: allows lone wildcard", () => {
  const s = parseResourceSelector("model:*");
  assertEquals(s, { kind: "model", pattern: "*" });
});

Deno.test("canonicalTypePattern: folds case, separators and keeps a leading @", () => {
  assertEquals(canonicalTypePattern("@Acme/*"), "@acme/*");
  assertEquals(canonicalTypePattern("AWS::EC2::VPC"), "aws/ec2/vpc");
  assertEquals(
    canonicalTypePattern("Microsoft.Resources/*"),
    "microsoft/resources/*",
  );
  assertEquals(canonicalTypePattern("acme/deploy"), "acme/deploy");
  assertEquals(canonicalTypePattern("*"), "*");
});

Deno.test("canonicalTypePattern: keeps the separator before a trailing wildcard", () => {
  assertEquals(canonicalTypePattern("AWS::*"), "aws/*");
  assertEquals(canonicalTypePattern("AWS::EC2.*"), "aws/ec2/*");
  assertEquals(canonicalTypePattern("acme/*"), "acme/*");
  assertEquals(canonicalTypePattern("AWS*"), "aws*");
});

Deno.test("canonicalTypePattern: returns null for a pattern that names no type", () => {
  assertEquals(canonicalTypePattern("::*"), null);
  assertEquals(canonicalTypePattern("/"), null);
});

Deno.test("typePatternMatchesIgnoringAt: ignores a leading @ on either side", () => {
  assertEquals(typePatternMatchesIgnoringAt("acme/*", "@acme/deploy"), true);
  assertEquals(typePatternMatchesIgnoringAt("@acme/*", "acme/deploy"), true);
  assertEquals(typePatternMatchesIgnoringAt("exp/probe", "@exp/probe"), true);
  assertEquals(typePatternMatchesIgnoringAt("@exp/probe", "exp/probe"), true);
  assertEquals(typePatternMatchesIgnoringAt("exp/probe", "@exp/probe2"), false);
  assertEquals(typePatternMatchesIgnoringAt("acme/*", "@acmecorp/x"), false);
});

Deno.test("typePatternMatchesIgnoringAt: a prefix without a type path keeps its @ as written", () => {
  assertEquals(typePatternMatchesIgnoringAt("a*", "@acme/deploy"), false);
  assertEquals(typePatternMatchesIgnoringAt("a*", "acme/deploy"), true);
  assertEquals(typePatternMatchesIgnoringAt("prod-*", "@prod-x/y"), false);
  assertEquals(typePatternMatchesIgnoringAt("@acme*", "acme/deploy"), false);
  assertEquals(typePatternMatchesIgnoringAt("@acme*", "@acme/deploy"), true);
});

Deno.test("typePatternMatchesIgnoringAt: an @-only prefix is matched as written", () => {
  assertEquals(typePatternMatchesIgnoringAt("@*", "@acme/deploy"), true);
  assertEquals(typePatternMatchesIgnoringAt("@*", "command/shell"), false);
  assertEquals(typePatternMatchesIgnoringAt("*", "command/shell"), true);
  // a type that is only an @ has no name once the @ is set aside, and is still
  // matched as written
  assertEquals(typePatternMatchesIgnoringAt("@*", "@"), true);
  assertEquals(typePatternMatchesIgnoringAt("@", "@"), true);
  assertEquals(typePatternMatchesIgnoringAt("acme/*", "@"), false);
});

Deno.test("namesTypePath: a / or :: makes a type path; dots alone do not", () => {
  for (const p of ["acme/*", "@acme/deploy", "AWS::EC2::*", "@Acme::X"]) {
    assertEquals(namesTypePath(p), true, p);
  }
  for (const p of ["prod-*", "web.prod", "@*", "*", "@acme*"]) {
    assertEquals(namesTypePath(p), false, p);
  }
});
