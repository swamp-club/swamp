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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  checkRepoPath,
  decideFileRequest,
  excludedReason,
  matchesPattern,
} from "./repo_files.ts";

const segment = fc.stringMatching(/^[A-Za-z0-9._~ :\\-]{0,8}$/);
const path = fc.array(segment, { minLength: 1, maxLength: 6 }).map((parts) =>
  parts.join("/")
);
const casing = (word: string) =>
  fc.array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((upper) =>
      [...word].map((c, i) => upper[i] ? c.toUpperCase() : c).join("")
    );

Deno.test("checkRepoPath property: an accepted path has no empty, . or .. segment and no backslash or colon", () => {
  fc.assert(
    fc.property(path, (candidate) => {
      const checked = checkRepoPath(candidate);
      if (!checked.ok) return;
      assert(checked.path === candidate);
      for (const part of candidate.split("/")) {
        assert(part !== "" && part !== "." && part !== "..");
        assert(!part.includes("\\") && !part.includes(":"));
        assert(!/[. ]$/.test(part));
      }
    }),
  );
});

Deno.test("excludedReason property: any casing of .git or .swamp anywhere is excluded", () => {
  fc.assert(
    fc.property(
      fc.oneof(casing(".git"), casing(".swamp")),
      fc.array(fc.stringMatching(/^[a-z0-9]{1,6}$/), { maxLength: 3 }),
      fc.array(fc.stringMatching(/^[a-z0-9]{1,6}$/), { maxLength: 3 }),
      (name, before, after) => {
        assert(excludedReason([...before, name, ...after].join("/")) !== null);
      },
    ),
  );
});

Deno.test("decideFileRequest property: an allowed read is a checked, unexcluded path that ** matches", () => {
  fc.assert(
    fc.property(path, (candidate) => {
      const decision = decideFileRequest(["**"], "file.read", {
        path: candidate,
      });
      if (!decision.allowed) return;
      const sent = decision.payload.path as string;
      assert(checkRepoPath(sent).ok);
      assert(excludedReason(sent) === null);
      assert(matchesPattern(sent, "**"));
    }),
  );
});

Deno.test("matchesPattern property: a literal pattern matches exactly its own path", () => {
  fc.assert(
    fc.property(path, path, (a, b) => {
      if (!checkRepoPath(a).ok || /[*?]/.test(a)) return;
      assert(matchesPattern(a, a));
      if (a !== b) assert(!matchesPattern(b, a));
    }),
  );
});
