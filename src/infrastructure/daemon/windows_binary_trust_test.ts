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
  ancestorFolders,
  broadWriteGrant,
  checkBinaryTrust,
  describeBinaryTrustFailure,
  inheritedByNewFolder,
  isTrustedOwner,
  parseSddl,
  parseSddlRights,
  SID_ADMINISTRATORS,
  SID_TRUSTED_INSTALLER,
  untrustedWriteGrant,
} from "./windows_binary_trust.ts";
import {
  DRIVE_ROOT_SDDL,
  PROGRAM_FILES_SDDL,
  SWAMP_EXE_SDDL,
  SWAMP_FOLDER_SDDL,
  USER_FOLDER_UNDER_ROOT_SDDL,
  USER_SID,
} from "./windows_sddl_fixtures_test_helpers.ts";

function reader(table: Record<string, string>): (path: string) => string {
  return (path) => {
    const sddl = table[path];
    if (sddl === undefined) throw new Error(`no fixture for ${path}`);
    return sddl;
  };
}

Deno.test("parseSddl: resolves aliases and keeps inheritance flags", () => {
  const sd = parseSddl("O:BAG:SYD:PAI(A;OICIIO;GA;;;CO)(A;;0x1200a9;;;BU)");
  assertEquals(sd.owner, SID_ADMINISTRATORS);
  assertEquals(sd.aces, [
    { type: "A", flags: ["OI", "CI", "IO"], mask: 0x10000000, sid: "S-1-3-0" },
    { type: "A", flags: [], mask: 0x1200a9, sid: "S-1-5-32-545" },
  ]);
});

Deno.test("parseSddl: reads a full owner SID, and an audit entry grants nothing", () => {
  const sd = parseSddl(
    `O:${SID_TRUSTED_INSTALLER}D:(A;;FA;;;SY)S:(AU;SA;FA;;;WD)`,
  );
  assertEquals(sd.owner, SID_TRUSTED_INSTALLER);
  assertEquals(untrustedWriteGrant(sd, "contents"), undefined);
});

Deno.test("parseSddlRights: reads hex and letter codes, and reads an unknown code as every right", () => {
  assertEquals(parseSddlRights("0x1301bf"), 0x1301bf);
  assertEquals(parseSddlRights("SDGW"), (0x10000 | 0x40000000) >>> 0);
  assertEquals(parseSddlRights("ZZ"), 0xffffffff);
});

Deno.test("isTrustedOwner: SYSTEM, Administrators and TrustedInstaller only", () => {
  assertEquals(isTrustedOwner("S-1-5-18"), true);
  assertEquals(isTrustedOwner(SID_ADMINISTRATORS), true);
  assertEquals(isTrustedOwner(SID_TRUSTED_INSTALLER), true);
  assertEquals(isTrustedOwner(USER_SID), false);
  assertEquals(isTrustedOwner(undefined), false);
});

Deno.test("untrustedWriteGrant: ignores inherit-only ACEs, which do not apply to the folder itself", () => {
  const sd = parseSddl("O:BAD:(A;OICIIO;SDGXGWGR;;;AU)(A;;FA;;;BA)");
  assertEquals(untrustedWriteGrant(sd, "binaryFolder"), undefined);
});

Deno.test("untrustedWriteGrant: allows the folder-creation right C:\\ gives signed-in users on an ancestor", () => {
  const sd = parseSddl(DRIVE_ROOT_SDDL);
  assertEquals(untrustedWriteGrant(sd, "ancestor"), undefined);
});

Deno.test("untrustedWriteGrant: refuses a user who can add files beside the binary, where a DLL could be planted", () => {
  const sd = parseSddl("O:BAD:(A;;FA;;;BA)(A;;0x2;;;BU)");
  assertEquals(untrustedWriteGrant(sd, "binaryFolder")?.sid, "S-1-5-32-545");
  assertEquals(untrustedWriteGrant(sd, "ancestor"), undefined);
});

Deno.test("untrustedWriteGrant: refuses delete-child on an ancestor, which lets a path component be renamed", () => {
  const sd = parseSddl("O:BAD:(A;;FA;;;BA)(A;;0x40;;;AU)");
  assertEquals(untrustedWriteGrant(sd, "ancestor")?.mask, 0x40);
});

Deno.test("checkBinaryTrust: the stock Program Files install passes", () => {
  const trust = checkBinaryTrust(
    "C:\\Program Files\\swamp\\swamp.exe",
    reader({
      "C:\\Program Files\\swamp\\swamp.exe": SWAMP_EXE_SDDL,
      "C:\\Program Files\\swamp": SWAMP_FOLDER_SDDL,
      "C:\\Program Files": PROGRAM_FILES_SDDL,
      "C:\\": DRIVE_ROOT_SDDL,
    }),
  );
  assertEquals(trust, { trusted: true });
});

Deno.test("checkBinaryTrust: a folder made under C:\\ is refused, since signed-in users can modify it", () => {
  const trust = checkBinaryTrust(
    "C:\\swamp\\bin\\swamp.exe",
    reader({
      "C:\\swamp\\bin\\swamp.exe": SWAMP_EXE_SDDL,
      "C:\\swamp\\bin": USER_FOLDER_UNDER_ROOT_SDDL.replace(
        `O:${USER_SID}`,
        "O:BA",
      ),
      "C:\\swamp": USER_FOLDER_UNDER_ROOT_SDDL.replace(`O:${USER_SID}`, "O:BA"),
      "C:\\": DRIVE_ROOT_SDDL,
    }),
  );
  assertEquals(trust.trusted, false);
  if (!trust.trusted) {
    assertEquals(trust.reason, "grant");
    assertEquals(trust.path, "C:\\swamp\\bin");
  }
});

Deno.test("checkBinaryTrust: a folder a user owns is refused, since its owner can rewrite its permissions", () => {
  const trust = checkBinaryTrust(
    "C:\\tools\\swamp.exe",
    reader({
      "C:\\tools\\swamp.exe": SWAMP_EXE_SDDL,
      "C:\\tools": `O:${USER_SID}D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)`,
      "C:\\": DRIVE_ROOT_SDDL,
    }),
  );
  assertEquals(trust.trusted, false);
  if (!trust.trusted) {
    assertEquals(trust.reason, "owner");
    assertEquals(trust.sid, USER_SID);
    assertStringIncludes(describeBinaryTrustFailure(trust), "C:\\tools");
  }
});

Deno.test("checkBinaryTrust: a path whose permissions cannot be read is refused", () => {
  const trust = checkBinaryTrust("C:\\x\\swamp.exe", reader({}));
  assertEquals(trust.trusted, false);
  if (!trust.trusted) assertEquals(trust.reason, "unreadable");
});

Deno.test("ancestorFolders: lists every folder up to the drive root, nearest first", () => {
  assertEquals(ancestorFolders("C:\\Program Files\\swamp\\swamp.exe"), [
    "C:\\Program Files\\swamp",
    "C:\\Program Files",
    "C:\\",
  ]);
});

Deno.test("broadWriteGrant: flags a repo every signed-in user can write to", () => {
  assertEquals(
    broadWriteGrant(parseSddl(USER_FOLDER_UNDER_ROOT_SDDL))?.sid,
    "S-1-5-11",
  );
  assertEquals(
    broadWriteGrant(parseSddl(`O:${USER_SID}D:PAI(A;OICI;FA;;;${USER_SID})`)),
    undefined,
  );
});

Deno.test("untrustedWriteGrant: a callback allow ACE grants as a plain one does", () => {
  const sd = parseSddl("O:BAD:(A;;FA;;;BA)(XA;;FA;;;AU;(WIN://x == 1))");
  assertEquals(untrustedWriteGrant(sd, "contents")?.sid, "S-1-5-11");
});

Deno.test("inheritedByNewFolder: a folder made in C:\\ is changeable by every signed-in user", () => {
  const inherited = inheritedByNewFolder(parseSddl(DRIVE_ROOT_SDDL));
  assertEquals(untrustedWriteGrant(inherited, "contents")?.sid, "S-1-5-11");
  assertEquals(
    untrustedWriteGrant(
      inheritedByNewFolder(parseSddl(PROGRAM_FILES_SDDL)),
      "contents",
    ),
    undefined,
  );
});

Deno.test("parseSddl: a NULL DACL, or none, reads as everyone with every right", () => {
  for (
    const sddl of [
      "O:BAD:NO_ACCESS_CONTROL",
      "O:BAD:PNO_ACCESS_CONTROL",
      "O:BA",
    ]
  ) {
    const grant = untrustedWriteGrant(parseSddl(sddl), "ancestor");
    assertEquals(grant?.sid, "S-1-1-0", sddl);
  }
});

Deno.test("parseSddl: an S: inside a conditional ACE does not end the DACL", () => {
  const sd = parseSddl(
    'O:BAD:(A;;FA;;;BA)(XA;;FA;;;WD;(@User.Title == "BOSS:"))(A;;FA;;;AU)',
  );
  assertEquals(sd.aces.map((ace) => ace.sid).at(-1), "S-1-5-11");
});

Deno.test("checkBinaryTrust: a link left on the resolved path is refused", () => {
  const trust = checkBinaryTrust(
    "C:\\Program Files\\swamp\\swamp.exe",
    () => "O:BAD:(A;;FA;;;BA)(A;;FA;;;SY)",
    (path) => path === "C:\\Program Files\\swamp",
  );
  assertEquals(trust, {
    trusted: false,
    path: "C:\\Program Files\\swamp",
    reason: "link",
  });
  assertStringIncludes(
    describeBinaryTrustFailure(
      trust as Exclude<typeof trust, { trusted: true }>,
    ),
    "is a link",
  );
});
