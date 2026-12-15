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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { parseSddl } from "./windows_binary_trust.ts";
import {
  createDirectoryWithSddl,
  isElevated,
  isReparsePoint,
  readLinkOwnerAndDaclSddl,
  readOwnerAndDaclSddl,
} from "./windows_security.ts";
import { Win32ServiceControlManager } from "./windows_scm.ts";

Deno.test({
  name:
    "readOwnerAndDaclSddl: reads a folder's owner and access list through advapi32 (Windows)",
  ignore: Deno.build.os !== "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-sddl-" });
    try {
      const sd = parseSddl(readOwnerAndDaclSddl(dir));
      assert(sd.owner?.startsWith("S-1-"), sd.owner);
      assert(sd.aces.length > 0);
      assertEquals(isReparsePoint(dir), false);
      assertThrows(() => readOwnerAndDaclSddl(join(dir, "missing")));
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "isElevated: answers from the process token (Windows)",
  ignore: Deno.build.os !== "windows",
  fn: () => {
    assertEquals(typeof isElevated(), "boolean");
  },
});

Deno.test({
  name:
    "Win32ServiceControlManager.query: a service that does not exist reads as undefined (Windows)",
  ignore: Deno.build.os !== "windows",
  fn: () => {
    const scm = new Win32ServiceControlManager();
    assertEquals(scm.query(`swamp-test-${crypto.randomUUID()}`), undefined);
  },
});

Deno.test({
  name:
    "readLinkOwnerAndDaclSddl: reads a junction's own descriptor, not its target's (Windows)",
  ignore: Deno.build.os !== "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-link-" });
    try {
      const target = join(dir, "target");
      const link = join(dir, "link");
      createDirectoryWithSddl(
        target,
        "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)",
      );
      await Deno.symlink(target, link, { type: "junction" });
      assertEquals(isReparsePoint(link), true);
      const throughLink = parseSddl(readOwnerAndDaclSddl(link));
      const linkItself = parseSddl(readLinkOwnerAndDaclSddl(link));
      assertEquals(
        throughLink.aces.map((ace) => ace.sid),
        ["S-1-5-18", "S-1-5-32-544", "S-1-3-4"],
      );
      assert(
        linkItself.aces.some((ace) =>
          !["S-1-5-18", "S-1-5-32-544", "S-1-3-4"].includes(ace.sid)
        ),
        "the junction keeps the inherited entries of its folder",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
