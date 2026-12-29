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

// Windows paths on every host, so the checks are tested on Linux and macOS too
import { dirname } from "@std/path/windows";

export const SID_SYSTEM = "S-1-5-18";
export const SID_ADMINISTRATORS = "S-1-5-32-544";
export const SID_TRUSTED_INSTALLER =
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const SID_CREATOR_OWNER = "S-1-3-0";
const SID_OWNER_RIGHTS = "S-1-3-4";

const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  SY: SID_SYSTEM,
  BA: SID_ADMINISTRATORS,
  BU: "S-1-5-32-545",
  AU: "S-1-5-11",
  WD: "S-1-1-0",
  AN: "S-1-5-7",
  IU: "S-1-5-4",
  SU: "S-1-5-6",
  CO: SID_CREATOR_OWNER,
  OW: SID_OWNER_RIGHTS,
  LS: "S-1-5-19",
  NS: "S-1-5-20",
  PU: "S-1-5-32-547",
  BO: "S-1-5-32-551",
  SO: "S-1-5-32-549",
  AC: "S-1-15-2-1",
};

/** the principals a system-wide service may share its binary with; the owner-rights SIDs act only for a trusted owner */
const TRUSTED_SIDS: ReadonlySet<string> = new Set([
  SID_SYSTEM,
  SID_ADMINISTRATORS,
  SID_TRUSTED_INSTALLER,
  SID_CREATOR_OWNER,
  SID_OWNER_RIGHTS,
]);

const TRUSTED_OWNERS: ReadonlySet<string> = new Set([
  SID_SYSTEM,
  SID_ADMINISTRATORS,
  SID_TRUSTED_INSTALLER,
]);

const BROAD_SIDS: ReadonlySet<string> = new Set([
  "S-1-1-0",
  "S-1-5-7",
  "S-1-5-11",
  "S-1-5-32-545",
  "S-1-5-4",
]);

const RIGHT_LETTERS: Readonly<Record<string, number>> = {
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
  SD: 0x10000,
  RC: 0x20000,
  WD: 0x40000,
  WO: 0x80000,
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
  KA: 0xf003f,
  KR: 0x20019,
  KW: 0x20006,
  KX: 0x20019,
};

const FILE_WRITE_DATA = 0x2;
const FILE_APPEND_DATA = 0x4;
const FILE_WRITE_EA = 0x10;
const FILE_DELETE_CHILD = 0x40;
const FILE_WRITE_ATTRIBUTES = 0x100;
const DELETE = 0x10000;
const WRITE_DAC = 0x40000;
const WRITE_OWNER = 0x80000;
const GENERIC_ALL = 0x10000000;
const GENERIC_WRITE = 0x40000000;

/** what lets someone replace the object or take its permissions, by where it sits on the binary's path */
export type PathLevel =
  | "binary"
  | "binaryFolder"
  | "ancestor"
  | "contents"
  | "link";

// the add-folder right (LC) that C:\ grants Authenticated Users is allowed
// on ancestors; on the binary's own folder an added file could be a DLL it loads
const FORBIDDEN_RIGHTS: Readonly<Record<PathLevel, number>> = {
  binary: FILE_WRITE_DATA | FILE_APPEND_DATA | DELETE | WRITE_DAC |
    WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE,
  binaryFolder: FILE_WRITE_DATA | FILE_DELETE_CHILD | DELETE | WRITE_DAC |
    WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE,
  ancestor: FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL,
  contents: FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_DELETE_CHILD | DELETE |
    WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE,
  // a link's target is rewritten through its data, attributes or extended attributes
  link: FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA |
    FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | DELETE | WRITE_DAC |
    WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE,
};

export interface SddlAce {
  readonly type: string;
  readonly flags: readonly string[];
  readonly mask: number;
  readonly sid: string;
}

export interface SecurityDescriptor {
  readonly owner?: string;
  readonly aces: readonly SddlAce[];
}

function resolveSid(token: string): string {
  return SDDL_SID_ALIASES[token] ?? token;
}

/** a rights field is hex or a run of two-letter codes; an unknown code reads as every right, so it is never trusted */
export function parseSddlRights(field: string): number {
  if (/^0x[0-9a-f]+$/i.test(field)) return Number.parseInt(field, 16);
  let mask = 0;
  for (let i = 0; i < field.length; i += 2) {
    const right = RIGHT_LETTERS[field.slice(i, i + 2).toUpperCase()];
    if (right === undefined) return 0xffffffff;
    mask |= right;
  }
  return mask >>> 0;
}

function splitFlags(field: string): string[] {
  const flags: string[] = [];
  for (let i = 0; i < field.length; i += 2) flags.push(field.slice(i, i + 2));
  return flags;
}

// a NULL DACL, or none, lets everyone do anything
const EVERYONE_ALL: SddlAce = {
  type: "A",
  flags: [],
  mask: 0xffffffff,
  sid: "S-1-1-0",
};

/** reads the owner and the DACL, the only parts readOwnerAndDaclSddl asks for */
export function parseSddl(sddl: string): SecurityDescriptor {
  const owner = /^O:([A-Z]{2}|S-[0-9-]+)/.exec(sddl)?.[1];
  const daclStart = sddl.indexOf("D:");
  const firstAce = sddl.indexOf("(", daclStart);
  const daclFlags = daclStart < 0
    ? undefined
    : sddl.slice(daclStart + 2, firstAce < 0 ? undefined : firstAce);
  const aces: SddlAce[] = [];
  if (daclFlags === undefined || daclFlags.includes("NO_ACCESS_CONTROL")) {
    aces.push(EVERYONE_ALL);
  } else {
    for (const match of sddl.slice(daclStart).matchAll(/\(([^)]*)\)/g)) {
      const fields = match[1].split(";");
      if (fields.length < 6) continue;
      aces.push({
        type: fields[0],
        flags: splitFlags(fields[1]),
        mask: parseSddlRights(fields[2]),
        sid: resolveSid(fields[5]),
      });
    }
  }
  return {
    ...(owner === undefined ? {} : { owner: resolveSid(owner) }),
    aces,
  };
}

export function isTrustedOwner(sid: string | undefined): boolean {
  return sid !== undefined && TRUSTED_OWNERS.has(sid);
}

// callback and object allows grant access as plain ones do when their condition holds
export const ALLOW_TYPES: ReadonlySet<string> = new Set([
  "A",
  "XA",
  "ZA",
  "OA",
]);

/** allow ACEs that apply to the object itself; inherit-only ones reach only its children */
function effectiveAllows(sd: SecurityDescriptor): SddlAce[] {
  return sd.aces.filter((ace) =>
    ALLOW_TYPES.has(ace.type) && !ace.flags.includes("IO")
  );
}

/** what a folder created inside this one would be granted */
export function inheritedByNewFolder(
  sd: SecurityDescriptor,
): SecurityDescriptor {
  return {
    ...(sd.owner === undefined ? {} : { owner: sd.owner }),
    aces: sd.aces
      .filter((ace) => ace.flags.includes("CI"))
      .map((ace) => ({
        ...ace,
        flags: ace.flags.filter((flag) => flag !== "IO"),
      })),
  };
}

export interface UntrustedGrant {
  readonly sid: string;
  readonly mask: number;
}

export function untrustedWriteGrant(
  sd: SecurityDescriptor,
  level: PathLevel,
  alsoTrusted?: string,
): UntrustedGrant | undefined {
  const forbidden = FORBIDDEN_RIGHTS[level];
  for (const ace of effectiveAllows(sd)) {
    if (TRUSTED_SIDS.has(ace.sid) || ace.sid === alsoTrusted) continue;
    if ((ace.mask & forbidden) !== 0) {
      return { sid: ace.sid, mask: ace.mask & forbidden };
    }
  }
  return undefined;
}

/** a broad principal that can add files to the folder */
export function broadWriteGrant(
  sd: SecurityDescriptor,
): UntrustedGrant | undefined {
  for (const ace of effectiveAllows(sd)) {
    if (!BROAD_SIDS.has(ace.sid)) continue;
    const mask = ace.mask & (FILE_WRITE_DATA | GENERIC_WRITE | GENERIC_ALL);
    if (mask !== 0) return { sid: ace.sid, mask };
  }
  return undefined;
}

/** every folder from the binary's own up to the drive root, nearest first */
export function ancestorFolders(path: string): string[] {
  const folders: string[] = [];
  let current = dirname(path);
  while (true) {
    folders.push(current);
    const parent = dirname(current);
    if (parent === current) return folders;
    current = parent;
  }
}

export type BinaryTrust =
  | { readonly trusted: true }
  | {
    readonly trusted: false;
    readonly path: string;
    readonly reason: "owner" | "grant" | "unreadable" | "link";
    readonly sid?: string;
    readonly mask?: number;
  };

/** reads a path's owner and DACL as SDDL; throws when it cannot */
export type ReadSddl = (path: string) => string;

/**
 * A system-wide service runs its binary as LocalSystem at every start, so
 * anyone who can replace the binary, or rename a folder on its path, can run
 * code as SYSTEM.
 */
export function checkBinaryTrust(
  binaryPath: string,
  readSddl: ReadSddl,
  // the path is resolved first, so a link left on it was put there since
  isLink: (path: string) => boolean = () => false,
): BinaryTrust {
  const levels: [string, PathLevel][] = [[binaryPath, "binary"]];
  ancestorFolders(binaryPath).forEach((folder, i) =>
    levels.push([folder, i === 0 ? "binaryFolder" : "ancestor"])
  );
  for (const [path, level] of levels) {
    try {
      if (isLink(path)) return { trusted: false, path, reason: "link" };
    } catch {
      return { trusted: false, path, reason: "unreadable" };
    }
    let sd: SecurityDescriptor;
    try {
      sd = parseSddl(readSddl(path));
    } catch {
      return { trusted: false, path, reason: "unreadable" };
    }
    if (!isTrustedOwner(sd.owner)) {
      return {
        trusted: false,
        path,
        reason: "owner",
        ...(sd.owner === undefined ? {} : { sid: sd.owner }),
      };
    }
    const grant = untrustedWriteGrant(sd, level);
    if (grant !== undefined) {
      return {
        trusted: false,
        path,
        reason: "grant",
        sid: grant.sid,
        mask: grant.mask,
      };
    }
  }
  return { trusted: true };
}

export function describeBinaryTrustFailure(
  failure: Exclude<BinaryTrust, { trusted: true }>,
): string {
  switch (failure.reason) {
    case "unreadable":
      return `the permissions of ${failure.path} could not be read`;
    case "link":
      return `${failure.path} is a link, which whoever owns it could point elsewhere`;
    case "owner":
      return `${failure.path} is owned by ${
        failure.sid ?? "an unknown account"
      }, not SYSTEM, Administrators or TrustedInstaller`;
    case "grant":
      return `${failure.sid} can modify or replace ${failure.path} (access mask 0x${
        (failure.mask ?? 0).toString(16)
      })`;
  }
}

/** a system-wide serve runs the repository's code as LocalSystem, so a repo anyone can write to is a way in */
export function broadlyWritableRepoWarning(
  repoDir: string,
  readSddl: ReadSddl,
): string | undefined {
  let grant: UntrustedGrant | undefined;
  try {
    grant = broadWriteGrant(parseSddl(readSddl(repoDir)));
  } catch {
    return undefined;
  }
  if (grant === undefined) return undefined;
  return `${grant.sid} can write to ${repoDir}, and the service runs this repository's behaviors, extensions and workflows as LocalSystem, so anyone in that group could run code as SYSTEM. Restrict the repository to the accounts that maintain it.`;
}
