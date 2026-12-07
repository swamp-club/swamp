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
import {
  checkRepoPath,
  decideFileRequest,
  excludedReason,
  matchesPattern,
  patternProblem,
  patternReachesBelow,
  patternRoot,
} from "./repo_files.ts";

Deno.test("checkRepoPath: accepts a plain relative path as it is", () => {
  assertEquals(checkRepoPath("theme/fonts/a.woff2"), {
    ok: true,
    path: "theme/fonts/a.woff2",
  });
});

Deno.test("checkRepoPath: refuses every spelling that could name another file", () => {
  for (
    const path of [
      "",
      "/etc/passwd",
      "../x",
      "a/../b",
      "./a",
      "a//b",
      "a/",
      "a\\b",
      "a:stream",
      "GIT~1/config",
      ".git./config",
      "a /b",
      "a\u0000b",
      "x".repeat(1025),
      42,
      undefined,
    ]
  ) {
    assertEquals(checkRepoPath(path).ok, false, String(path));
  }
});

Deno.test("excludedReason: refuses .git, .swamp, root vaults/ and secret names in any case", () => {
  for (
    const path of [
      ".git/config",
      "sub/.git/HEAD",
      ".GIT/config",
      ".Swamp/secrets/x",
      "vaults/prod.yaml",
      "VAULTS/prod.yaml",
      ".env",
      "app/.env.local",
      ".ENV",
      "certs/server.pem",
      "tls/server.KEY",
      "keys/id_ed25519",
      "keys/id_rsa.pub",
      ".npmrc",
      "home/.netrc",
      ".pgpass",
      "a/b.p12",
      "a/b.pfx",
    ]
  ) {
    assert(excludedReason(path) !== null, path);
  }
});

Deno.test("excludedReason: serves ordinary files, including a vaults folder below the root", () => {
  for (
    const path of [
      "README.md",
      "docs/vaults/notes.md",
      "theme/a.css",
      "environment.md",
      "keys.md",
      "gitignore.txt",
    ]
  ) {
    assertEquals(excludedReason(path), null, path);
  }
});

Deno.test("patternProblem: accepts the issue's patterns", () => {
  for (
    const pattern of [
      "factories/**/*.yaml",
      "prompts/**",
      ".claude/skills/**",
      "theme/**",
      "*.md",
      "docs/a?.md",
    ]
  ) {
    assertEquals(patternProblem(pattern), null, pattern);
  }
});

Deno.test("patternProblem: refuses escapes, other wildcards and patterns that match only excluded files", () => {
  for (
    const pattern of [
      "",
      "/abs/**",
      "../**",
      "a/./b",
      "docs/[ab].md",
      "docs/{a,b}.md",
      "!docs/**",
      "a**b",
      ".git/**",
      ".swamp/*",
      "vaults/**",
      ".env",
      "x".repeat(201),
    ]
  ) {
    assert(patternProblem(pattern) !== null, pattern);
  }
});

Deno.test("matchesPattern: * and ? stay within a segment, ** spans any number", () => {
  assert(matchesPattern("docs/a.md", "docs/*.md"));
  assert(!matchesPattern("docs/sub/a.md", "docs/*.md"));
  assert(matchesPattern("docs/sub/a.md", "docs/**/*.md"));
  assert(matchesPattern("docs/a.md", "docs/**/*.md"));
  assert(matchesPattern("docs/a/b/c", "docs/**"));
  assert(!matchesPattern("docs", "docs/**/x"));
  assert(matchesPattern("ab.md", "a?.md"));
  assert(!matchesPattern("a/b.md", "a?b.md"));
  assert(!matchesPattern("docsx/a.md", "docs/**"));
  // a dot is literal, never "any character"
  assert(!matchesPattern("axmd", "a.md"));
});

Deno.test("matchesPattern: many ** segments stay fast", () => {
  const path = Array.from({ length: 60 }, () => "a").join("/");
  assert(!matchesPattern(path, "**/**/**/**/**/**/**/**/b"));
});

Deno.test("patternReachesBelow and patternRoot: a listing walks only folders a pattern can use", () => {
  assert(patternReachesBelow("docs", "docs/*.md"));
  assert(!patternReachesBelow("docs/sub", "docs/*.md"));
  assert(patternReachesBelow("docs/sub/deep", "docs/**"));
  assert(!patternReachesBelow("src", "docs/**"));
  assert(patternReachesBelow("anything", "**/*.md"));
  assertEquals(patternRoot("factories/**/*.yaml"), "factories");
  assertEquals(patternRoot("*.md"), "");
  assertEquals(patternRoot("a/b/c.md"), "a/b");
});

Deno.test("decideFileRequest: a read passes on only the checked path and its options", () => {
  assertEquals(
    decideFileRequest(["theme/**"], "file.read", {
      path: "theme/a.css",
      encoding: "bytes",
      ifDigest: "abc",
      extra: "dropped",
    }),
    {
      allowed: true,
      payload: { path: "theme/a.css", encoding: "bytes", ifDigest: "abc" },
    },
  );
});

Deno.test("decideFileRequest: refuses a path no pattern matches, an excluded path and an escape", () => {
  assertEquals(
    decideFileRequest(["theme/**"], "file.read", { path: "README.md" })
      .allowed,
    false,
  );
  assertEquals(
    decideFileRequest(["**"], "file.read", { path: ".git/config" }).allowed,
    false,
  );
  assertEquals(
    decideFileRequest(["**"], "file.read", { path: "theme/../.env" }).allowed,
    false,
  );
});

Deno.test("decideFileRequest: a listing names only the app's own patterns, all of them by default", () => {
  assertEquals(decideFileRequest(["a/**", "b/*"], "file.list", undefined), {
    allowed: true,
    payload: { patterns: ["a/**", "b/*"] },
  });
  assertEquals(
    decideFileRequest(["a/**", "b/*"], "file.list", { patterns: ["b/*"] }),
    { allowed: true, payload: { patterns: ["b/*"] } },
  );
  assertEquals(
    decideFileRequest(["a/**"], "file.list", { patterns: ["**"] }).allowed,
    false,
  );
  assertEquals(
    decideFileRequest(["a/**"], "file.list", { patterns: [] }).allowed,
    false,
  );
  assertEquals(decideFileRequest([], "file.list", {}).allowed, false);
});

Deno.test("matchesPattern: a segment of many wildcards matches in linear time", () => {
  const pattern = "*?".repeat(100);
  const name = "repo_file_reader_property_test_long.ts";
  // a backtracking regex would not return here for hours
  assert(!matchesPattern(name, pattern));
  assert(matchesPattern("x".repeat(100), pattern));
  assert(!matchesPattern("a".repeat(40) + "c", "*a*a*a*a*a*a*a*a*a*a*b"));
});

Deno.test("matchesPattern: stars and question marks match like a shell glob", () => {
  assert(matchesPattern("abc.md", "a*c.md"));
  assert(matchesPattern("ac.md", "a*c.md"));
  assert(!matchesPattern("abd.md", "a*c.md"));
  assert(matchesPattern("a.b.c", "*.*.*"));
  assert(!matchesPattern("a.b", "*.*.*"));
  assert(matchesPattern("x", "*"));
  assert(!matchesPattern("xy", "?"));
});

Deno.test("excludedReason: .swamp.yaml and other .swamp names are never served", () => {
  for (
    const path of [
      ".swamp.yaml",
      ".swamp-sources.yaml",
      "app/.swamp-platform/x",
    ]
  ) {
    assert(excludedReason(path) !== null, path);
  }
});
