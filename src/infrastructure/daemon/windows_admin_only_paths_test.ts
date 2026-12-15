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
  type AdminOnlyPathDeps,
  WindowsAdminOnlyPaths,
} from "./windows_admin_only_paths.ts";
import {
  DRIVE_ROOT_SDDL,
  USER_FOLDER_UNDER_ROOT_SDDL,
  USER_SID,
} from "./windows_sddl_fixtures_test_helpers.ts";

/** as Windows sets it on C:\Users and a profile */
const USERS_SDDL = "O:SYG:SYD:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)" +
  "(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;OICI;0x1200a9;;;WD)";
const PROFILE_SDDL =
  `O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
const OWN_FILE_SDDL =
  `O:${USER_SID}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${USER_SID})`;

interface Entry {
  sddl: string;
  dir?: boolean;
  link?: string;
  /** the link's own descriptor; an admin-made link by default */
  linkSddl?: string;
}

const ADMIN_LINK_SDDL = "O:BAD:(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;AU)";

function deps(entries: Record<string, Entry>): AdminOnlyPathDeps {
  return {
    userSid: USER_SID,
    readSddl: (path) => {
      const entry = entries[path];
      if (entry === undefined) throw new Error(`missing ${path}`);
      return entry.sddl;
    },
    readLinkSddl: (path) => {
      const entry = entries[path];
      if (entry?.link === undefined) throw new Error(`not a link ${path}`);
      return entry.linkSddl ?? ADMIN_LINK_SDDL;
    },
    isReparsePoint: (path) => entries[path]?.link !== undefined,
    exists: (path) => Promise.resolve(path in entries),
    entries: (folder) =>
      Promise.resolve(
        Object.entries(entries)
          .filter(([path]) =>
            path.startsWith(`${folder}\\`) &&
            !path.slice(folder.length + 1).includes("\\")
          )
          .map(([path, entry]) => ({ path, isDirectory: entry.dir === true })),
      ),
    realPath: (path) => Promise.resolve(entries[path]?.link ?? path),
  };
}

const PROFILE = {
  "C:\\": { sddl: DRIVE_ROOT_SDDL, dir: true },
  "C:\\Users": { sddl: USERS_SDDL, dir: true },
  "C:\\Users\\admin": { sddl: PROFILE_SDDL, dir: true },
  "C:\\Users\\admin\\.swamp": { sddl: OWN_FILE_SDDL, dir: true },
  "C:\\Users\\admin\\.swamp\\host.yaml": { sddl: OWN_FILE_SDDL },
};

Deno.test("WindowsAdminOnlyPaths: the enabling admin's own profile is theirs alone", async () => {
  const paths = new WindowsAdminOnlyPaths(deps(PROFILE));
  assertEquals(await paths.findSharedInside("C:\\Users\\admin\\.swamp"), null);
});

Deno.test("WindowsAdminOnlyPaths: a folder under C:\\ that every signed-in user may change is shared", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    "C:\\": { sddl: DRIVE_ROOT_SDDL, dir: true },
    "C:\\repo": { sddl: USER_FOLDER_UNDER_ROOT_SDDL, dir: true },
  }));
  const shared = await paths.findShared("C:\\repo");
  assertEquals(shared?.path, "C:\\repo");
  assertStringIncludes(shared!.reason, "S-1-5-11");
});

Deno.test("WindowsAdminOnlyPaths: a file inside owned by another user is shared", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\Users\\admin\\.swamp\\theirs": {
      sddl: "O:S-1-5-21-1-2-3-1002D:AI(A;ID;FA;;;SY)",
    },
  }));
  const shared = await paths.findSharedInside("C:\\Users\\admin\\.swamp");
  assertEquals(shared?.path, "C:\\Users\\admin\\.swamp\\theirs");
  assertStringIncludes(shared!.reason, "owned by S-1-5-21-1-2-3-1002");
});

Deno.test("WindowsAdminOnlyPaths: a link inside is judged by where it leads", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\Users\\admin\\.swamp\\out": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\open",
    },
    "C:\\open": { sddl: USER_FOLDER_UNDER_ROOT_SDDL, dir: true },
  }));
  const shared = await paths.findSharedInside("C:\\Users\\admin\\.swamp");
  assertEquals(shared?.path, "C:\\open");
});

Deno.test("WindowsAdminOnlyPaths: a folder not made yet is judged by the folders above it", async () => {
  const paths = new WindowsAdminOnlyPaths(deps(PROFILE));
  assertEquals(
    await paths.findShared("C:\\Users\\admin\\.swamp\\workspaces"),
    null,
  );
});

Deno.test("WindowsAdminOnlyPaths: a path whose permissions cannot be read is shared", async () => {
  const paths = new WindowsAdminOnlyPaths({
    ...deps(PROFILE),
    readSddl: () => {
      throw new Error("access denied");
    },
  });
  const shared = await paths.findShared("C:\\Users\\admin\\.swamp");
  assertEquals(shared?.reason, "cannot be checked");
});

Deno.test("WindowsAdminOnlyPaths: a folder not made yet under C:\\ is shared, since it would inherit write for every signed-in user", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    "C:\\": { sddl: DRIVE_ROOT_SDDL, dir: true },
  }));
  const shared = await paths.findShared("C:\\hostdata\\state");
  assertEquals(shared?.path, "C:\\hostdata\\state");
  assertStringIncludes(shared!.reason, "S-1-5-11");
});

Deno.test("WindowsAdminOnlyPaths: a link in a folder others can change is shared, wherever it leads", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\dev": { sddl: USER_FOLDER_UNDER_ROOT_SDDL, dir: true },
    "C:\\dev\\proj": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\Users\\admin\\.swamp",
    },
  }));
  const shared = await paths.findShared("C:\\dev\\proj");
  assertEquals(shared?.path, "C:\\dev");
});

Deno.test("WindowsAdminOnlyPaths: a reparse point that resolves to itself is judged in place, not followed forever", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\Users\\admin\\.swamp\\dedup.bin": {
      sddl: OWN_FILE_SDDL,
      link: "C:\\Users\\admin\\.swamp\\dedup.bin",
    },
  }));
  assertEquals(await paths.findSharedInside("C:\\Users\\admin\\.swamp"), null);
});

Deno.test("WindowsAdminOnlyPaths: an entry whose attributes cannot be read is shared", async () => {
  const paths = new WindowsAdminOnlyPaths({
    ...deps(PROFILE),
    isReparsePoint: (path) => {
      if (path.endsWith("host.yaml")) throw new Error("sharing violation");
      return false;
    },
  });
  const shared = await paths.findSharedInside("C:\\Users\\admin\\.swamp");
  assertEquals(shared, {
    path: "C:\\Users\\admin\\.swamp\\host.yaml",
    reason: "cannot be checked",
  });
});

Deno.test("WindowsAdminOnlyPaths: a folder not made yet is shared when another user may add folders where it would go", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    "C:\\": { sddl: DRIVE_ROOT_SDDL, dir: true },
    "C:\\data": {
      sddl: "O:BAD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;;0x1200ad;;;BU)",
      dir: true,
    },
  }));
  const shared = await paths.findShared("C:\\data\\swamp-state");
  assertEquals(shared?.path, "C:\\data");
  assertStringIncludes(shared!.reason, "S-1-5-32-545");
});

Deno.test("WindowsAdminOnlyPaths: a folder that cannot be listed or checked is shared, not an error", async () => {
  const unlistable = new WindowsAdminOnlyPaths({
    ...deps(PROFILE),
    entries: () => Promise.reject(new Deno.errors.PermissionDenied("denied")),
  });
  assertEquals(
    await unlistable.findSharedInside("C:\\Users\\admin\\.swamp"),
    { path: "C:\\Users\\admin\\.swamp", reason: "cannot be checked" },
  );
  const unstattable = new WindowsAdminOnlyPaths({
    ...deps(PROFILE),
    exists: () => Promise.reject(new Deno.errors.PermissionDenied("denied")),
  });
  assertEquals(
    (await unstattable.findShared("C:\\Users\\admin\\.swamp"))?.reason,
    "cannot be checked",
  );
});

const OTHER_SID = "S-1-5-21-1246508801-2966950843-3208676251-1002";
/** a junction made in C:\\, which takes C:\\'s inheritable entries */
const JUNCTION_IN_ROOT = (owner: string) =>
  `O:${owner}D:AI(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;0x1301bf;;;AU)(A;ID;0x1200a9;;;BU)`;

Deno.test("WindowsAdminOnlyPaths: a junction another user owns is shared, though it leads to an admin's folder", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\ws": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\Users\\admin\\.swamp",
      linkSddl: `O:${OTHER_SID}D:(A;;FA;;;${OTHER_SID})(A;;FA;;;BA)`,
    },
  }));
  const shared = await paths.findShared("C:\\ws");
  assertEquals(shared?.path, "C:\\ws");
  assertStringIncludes(shared!.reason, `owned by ${OTHER_SID}`);
});

Deno.test("WindowsAdminOnlyPaths: an admin's junction that signed-in users may change is shared", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\ws": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\Users\\admin\\.swamp",
      linkSddl: JUNCTION_IN_ROOT("BA"),
    },
  }));
  const shared = await paths.findShared("C:\\ws");
  assertEquals(shared?.path, "C:\\ws");
  assertStringIncludes(shared!.reason, "S-1-5-11");
});

Deno.test("WindowsAdminOnlyPaths: a link above the path is judged by its own descriptor too", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\ws": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\Users\\admin\\.swamp",
      linkSddl: JUNCTION_IN_ROOT(OTHER_SID),
    },
    "C:\\ws\\host.yaml": { sddl: OWN_FILE_SDDL },
  }));
  assertEquals(
    (await paths.findShared("C:\\ws\\host.yaml"))?.path,
    "C:\\ws",
  );
});

Deno.test("WindowsAdminOnlyPaths: an admin's own junction in their profile is theirs alone", async () => {
  const paths = new WindowsAdminOnlyPaths(deps({
    ...PROFILE,
    "C:\\Users\\admin\\ws": {
      sddl: OWN_FILE_SDDL,
      dir: true,
      link: "C:\\Users\\admin\\.swamp",
      linkSddl: `O:${USER_SID}D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`,
    },
  }));
  assertEquals(await paths.findShared("C:\\Users\\admin\\ws"), null);
});
