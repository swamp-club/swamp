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
import { ArchivePathAliases } from "./archive_path_aliases.ts";
import type { ArchiveEntryRefusal } from "./archive_root_sources.ts";
import { RESERVED_ROOT_NAMES } from "./source_archive_plan.ts";

function firstRefusal(
  paths: readonly string[],
  maxNames?: number,
): ArchiveEntryRefusal | undefined {
  const aliases = new ArchivePathAliases(maxNames);
  for (const path of paths) {
    const refusal = aliases.refusal(path);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

const APP = "extension/apps/cost/app.yaml";

Deno.test("ArchivePathAliases: two spellings a file system may open as one path are refused in either order", () => {
  const pairs: [string, string][] = [
    [APP, "extension/apps/COST/app.yaml"],
    [APP, "extension/apps/COST/dist/run.sh"],
    [APP, "extension/apps/COST/"],
    [APP, "extension/apps/coſt/app.yaml"],
    [APP, "extension/apps/cost./app.yaml"],
    [APP, "extension/apps/cost. . /app.yaml"],
    [APP, "extension/apps/cost/app.yaml::$DATA"],
    [APP, "extension/apps/co‍st/app.yaml"],
    ["extension/files/café", "extension/files/café"],
    ["extension/files/straße", "extension/files/strasse"],
    ["extension/files/straße", "extension/files/straẞe"],
    ["extension/files/Kelvin", "extension/files/kelvin"],
    ["extension/files/áͅ", "extension/files/áͅ"],
    ["extension/files/ẹ́", "extension/files/é͏̣"],
    ["extension/files/\u0391\u03a3", "extension/files/\u0391\u03a3:x"],
    ["extension/files/\u0391\u03a3", "extension/files/\u03b1\u03c3"],
    ["extension/files/\u03b1\u03c2b", "extension/files/\u03b1\u03c3b"],
    ["extension/models/Foo.ts", "extension/models/foo.ts"],
    ["other/Foo.ts", "other/foo.ts"],
  ];
  for (const [a, b] of pairs) {
    for (const order of [[a, b], [b, a]]) {
      assertStringIncludes(
        firstRefusal(order)?.reason ?? `accepted ${JSON.stringify(order)}`,
        "is the same path as",
      );
    }
  }
});

Deno.test("ArchivePathAliases: a refusal names the spelling and the path it collides with", () => {
  assertEquals(firstRefusal([APP, "extension/apps/COST/app.yaml"]), {
    path: "extension/apps/COST",
    reason: "is the same path as extension/apps/cost on some file systems",
    otherPath: "extension/apps/cost",
    remedy: "Rename one of them.",
  });
});

Deno.test("ArchivePathAliases: paths that print alike, or hold control characters, are printed apart", () => {
  assertEquals(
    firstRefusal(["extension/files/caf\u00e9", "extension/files/cafe\u0301"]),
    {
      path: "extension/files/cafe\\u{301}",
      reason:
        "is the same path as extension/files/caf\\u{e9} on some file systems",
      otherPath: "extension/files/caf\\u{e9}",
      remedy: "Rename one of them.",
    },
  );
  const forged = firstRefusal([
    "extension/files/a\nInstalled\u001b[31m",
    "extension/files/A\nInstalled\u001b[31m",
  ])!;
  for (const text of [forged.path, forged.reason, forged.otherPath!]) {
    assertEquals(/[^\x20-\x7e]/.test(text), false, text);
  }
});

Deno.test("ArchivePathAliases: an alias of a name pull looks up is refused on its own", () => {
  for (
    const path of [
      "EXTENSION/manifest.yaml",
      "extension./manifest.yaml",
      "extension/Manifest.yaml",
      "extension/manifeſt.yaml",
      "extension/manifeﬆ.yaml",
      "extension/manifest.yaml.",
      "extension/manifest.yaml::$DATA",
      ...[...RESERVED_ROOT_NAMES].map((n) => `extension/${n.toUpperCase()}`),
    ]
  ) {
    assertStringIncludes(
      firstRefusal([path])?.reason ?? `accepted ${path}`,
      "is the same path as extension",
    );
  }
});

Deno.test("ArchivePathAliases: a name that folds to nothing or looks like a short name is refused on its own", () => {
  for (
    const path of [
      "extension/../x.js",
      "extension/files/.../x.js",
      "extension/files/. /x.js",
      "extension/files/:x/x.js",
      "extension/files/‍/x.js",
      "EXTENS~1/manifest.yaml",
      "extension/MANIFE~1.YAM",
      "extension/MANIFE~1.YAM.",
      "extension/manife~1.yam:x",
      "extension/files/COST~12",
      "extension/apps/MY~COO~1/app.yaml",
      "extension/apps/~$NORM~1/app.yaml",
      "extension/apps/~~~~~~~1/app.yaml",
      "extension/apps/\u00c9CLAIR~1/app.yaml",
      "extension/apps/E\u0301CLAIR~1/app.yaml",
      "extension/apps/\u{1f40a}\u{1f40a}ABCD~1/app.yaml",
      "extension/apps/CO\u200dST~1/app.yaml",
    ]
  ) {
    assertStringIncludes(
      firstRefusal([path])?.reason ?? `accepted ${path}`,
      /~\d/.test(path)
        ? "has the form of a Windows short name"
        : "has no name left",
    );
  }
});

Deno.test("ArchivePathAliases: a backslash is refused, since only some systems read it as a separator", () => {
  for (
    const path of [
      "extension\\apps\\cost\\app.yaml",
      "extension/models\\x.ts",
      "extension/files/a\\b.txt",
    ]
  ) {
    assertEquals(firstRefusal([path]), {
      path,
      reason: "contains a backslash; archive paths use forward slashes",
    });
  }
});

Deno.test("ArchivePathAliases: dots inside a name count, and a trailing run of them does not", () => {
  const dots = ".".repeat(5000);
  assertEquals(
    firstRefusal([`extension/files/${dots}a`, `extension/files/${dots}b`]),
    undefined,
  );
  assertStringIncludes(
    firstRefusal(["extension/files/a", `extension/files/a${dots}`])!.reason,
    "is the same path as",
  );
});

Deno.test("ArchivePathAliases: the paths an ordinary extension ships are accepted", () => {
  assertEquals(
    firstRefusal([
      "extension/",
      ...[...RESERVED_ROOT_NAMES].map((name) => `extension/${name}`),
      "extension/models/foo.ts",
      "./extension//models/foo.ts",
      "extension/models/foo.test.ts",
      "extension/models/foo_bar.ts",
      "extension/models/foobar.ts",
      "extension/apps/cost.v2/app.yaml",
      "extension/apps/costs/dist/assets/index-BsT1x_-9.js",
      "extension/skills/a/SKILL.md",
      "extension/skills/b/skill.md",
      "extension/files/a:b.txt",
      "extension/files/notes~.txt",
      "extension/files/my~cool-app/x.js",
      "extension/files/~lock.notes.odt#",
      "extension/files/longer-name~1.txt",
      "extension/files/.hidden",
      "extension/files/café.txt",
      "extension/files/cafe.txt",
      "extension/files/日本.txt",
      "README.md",
    ]),
    undefined,
  );
});

Deno.test("ArchivePathAliases: the names one archive may hold are bounded", () => {
  const paths = (n: number) =>
    Array.from({ length: n }, (_, i) => `extension/files/f${i}`);
  assertEquals(firstRefusal([...paths(5), ...paths(5)], 5), undefined);
  const past = firstRefusal(paths(6), 5);
  assertEquals(past?.reason, "is past the limit of 5 names in an archive");
  assertEquals(past?.remedy, "Ship fewer files.");
});
