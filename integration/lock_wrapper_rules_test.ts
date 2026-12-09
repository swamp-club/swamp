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

import { assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";

const SOURCE = fromFileUrl(
  new URL("../src/domain/datastore/distributed_lock.ts", import.meta.url),
);

/** the members `interface DistributedLock` declares, optional ones included */
function lockMembers(source: string): string[] {
  const body = source.match(
    /export interface DistributedLock \{([\s\S]*?)\n\}/,
  )?.[1] ?? "";
  return [...body.matchAll(/^ {2}([a-zA-Z]+)\??(?:<[^>]*>)?\(/gm)]
    .map((m) => m[1]).sort();
}

/** the members `withCoreLockErrors` forwards to the extension's lock */
function forwarded(source: string): string[] {
  const body = source.match(
    /export function withCoreLockErrors\([\s\S]*?\n\}/,
  )?.[0] ?? "";
  return [
    ...new Set([...body.matchAll(/lock\.([a-zA-Z]+)\b/g)].map((m) => m[1])),
  ]
    .sort();
}

Deno.test("withCoreLockErrors forwards every DistributedLock member, so wrapping an extension's lock never drops one (swamp-club#5567)", async () => {
  const source = await Deno.readTextFile(SOURCE);
  const members = lockMembers(source);
  // a regex that found nothing would pass vacuously
  assertEquals(members.includes("acquire") && members.includes("retain"), true);
  assertEquals(forwarded(source), members);
});
