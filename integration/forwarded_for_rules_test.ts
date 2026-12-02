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
import { join } from "@std/path";
import {
  assertPinnedSet,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  ROOT,
} from "./arch_fitness_helpers.ts";

// Headers.get ignores case, so any spelling of the name in quotes is a read
const HEADER_NAME = /["'`]x-forwarded-for["'`]/i;

function namesHeader(source: string): boolean {
  return source.split("\n").some((line) =>
    !isCommentLine(line) && HEADER_NAME.test(line)
  );
}

Deno.test("forwarded-for rules: only the client address resolver and the forwarders that rewrite X-Forwarded-For name it", async () => {
  const naming: string[] = [];
  for await (const path of productionSourceFiles(join(ROOT, "src"))) {
    if (namesHeader(await Deno.readTextFile(path))) {
      naming.push(repoRelative(path));
    }
  }
  assertPinnedSet(
    naming,
    [
      "src/serve/follower_forwarder.ts",
      "src/serve/host/forwarding_headers.ts",
      "src/serve/leader_link.ts",
      "src/serve/peer_auth.ts",
    ],
    "source files that name the X-Forwarded-For header",
    "A client controls the left of X-Forwarded-For. Take the caller's address\n" +
      "from requestClientAddress (src/serve/peer_auth.ts), resolved once per\n" +
      "request, or from forwardedClientAddress (src/serve/client_address.ts).",
  );
});

Deno.test("forwarded-for rules: the rule sees a read in any spelling and skips comments and prose", () => {
  assert(namesHeader(`const a = req.headers.get("x-forwarded-for");`));
  assert(namesHeader(`const a = req.headers.get('X-Forwarded-For');`));
  assert(namesHeader("headers.set(`X-FORWARDED-FOR`, peer);"));
  assert(!namesHeader(`// reads "x-forwarded-for" from the proxy`));
  assert(!namesHeader(`"Trust X-Forwarded-For for the client IP",`));
});
