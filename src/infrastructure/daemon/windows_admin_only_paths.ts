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

import { join } from "@std/path/windows";
import type { SharedPath } from "../persistence/root_only_path.ts";
import {
  ancestorFolders,
  inheritedByNewFolder,
  isTrustedOwner,
  parseSddl,
  type PathLevel,
  type ReadSddl,
  type SecurityDescriptor,
  untrustedWriteGrant,
} from "./windows_binary_trust.ts";

const MAX_LINKS = 40;

export interface AdminOnlyPathDeps {
  /** follows a link to its target */
  readonly readSddl: ReadSddl;
  /** a link's own descriptor, which decides who can retarget it */
  readonly readLinkSddl: ReadSddl;
  readonly isReparsePoint: (path: string) => boolean;
  readonly exists: (path: string) => Promise<boolean>;
  readonly entries: (
    folder: string,
  ) => Promise<{ readonly path: string; readonly isDirectory: boolean }[]>;
  readonly realPath: (path: string) => Promise<string>;
  /** the elevated admin enabling the service, whose own folders the host may use */
  readonly userSid: string;
}

/**
 * The Windows counterpart of RootOnlyPaths for a host run as LocalSystem:
 * what anyone but SYSTEM, Administrators, TrustedInstaller or the enabling
 * admin can change, read from security descriptors rather than mode bits.
 */
export class WindowsAdminOnlyPaths {
  readonly #checked = new Set<string>();

  constructor(private readonly deps: AdminOnlyPathDeps) {}

  // the folders as spelled are checked first: whoever can replace a link can redirect it
  async findShared(path: string, hops = 0): Promise<SharedPath | null> {
    const ancestors: string[] = [];
    for (const folder of ancestorFolders(path)) {
      const exists = await this.exists(folder);
      if (typeof exists === "object") return exists;
      if (exists) ancestors.push(folder);
    }
    for (const folder of ancestors) {
      const shared = this.judgeLinkItself(folder) ??
        this.judge(folder, "ancestor");
      if (shared !== null) return shared;
    }
    const exists = await this.exists(path);
    if (typeof exists === "object") return exists;
    if (!exists) {
      const nearest = ancestors[0];
      if (nearest === undefined) return null;
      // a folder made later takes its permissions from the nearest one above,
      // and whoever can add to that one could make it first
      return this.judgeInherited(nearest, path) ??
        this.judge(nearest, "contents") ??
        await this.followLink(nearest, hops);
    }
    return this.judgeLinkItself(path) ?? this.judge(path, "contents") ??
      await this.followLink(path, hops);
  }

  private async exists(path: string): Promise<boolean | SharedPath> {
    try {
      return await this.deps.exists(path);
    } catch {
      return { path, reason: "cannot be checked" };
    }
  }

  private async followLink(
    path: string,
    hops: number,
  ): Promise<SharedPath | null> {
    let real: string;
    try {
      real = await this.deps.realPath(path);
    } catch {
      return { path, reason: "cannot be checked" };
    }
    // a placeholder or deduplicated file is a reparse point that leads nowhere else
    if (real.toLowerCase() === path.toLowerCase()) return null;
    if (hops >= MAX_LINKS) return { path, reason: "has too many links" };
    return await this.findShared(real, hops + 1);
  }

  private judgeInherited(folder: string, missing: string): SharedPath | null {
    let sd: SecurityDescriptor;
    try {
      sd = parseSddl(this.deps.readSddl(folder));
    } catch {
      return { path: folder, reason: "cannot be checked" };
    }
    const grant = untrustedWriteGrant(
      inheritedByNewFolder(sd),
      "contents",
      this.deps.userSid,
    );
    return grant === undefined ? null : {
      path: missing,
      reason:
        `does not exist yet, and would let ${grant.sid} change it (access mask 0x${
          grant.mask.toString(16)
        }) once made in ${folder}`,
    };
  }

  private isLink(path: string): boolean | SharedPath {
    try {
      return this.deps.isReparsePoint(path);
    } catch {
      return { path, reason: "cannot be checked" };
    }
  }

  /** findShared, and everything inside; a link is judged by its target */
  async findSharedInside(folder: string): Promise<SharedPath | null> {
    const top = await this.findShared(folder);
    if (top !== null || await this.exists(folder) !== true) return top;
    const pending = [folder];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      if (this.#checked.has(dir)) continue;
      this.#checked.add(dir);
      let entries: { path: string; isDirectory: boolean }[];
      try {
        entries = await this.deps.entries(dir);
      } catch {
        return { path: dir, reason: "cannot be checked" };
      }
      for (const { path, isDirectory } of entries) {
        const link = this.isLink(path);
        if (typeof link === "object") return link;
        if (link) {
          const shared = await this.findShared(path);
          if (shared !== null) return shared;
          continue;
        }
        const shared = this.judge(path, "contents");
        if (shared !== null) return shared;
        if (isDirectory) pending.push(path);
      }
    }
    return null;
  }

  // reading a link's descriptor reads its target's, so the link is judged apart
  private judgeLinkItself(path: string): SharedPath | null {
    const link = this.isLink(path);
    if (typeof link === "object") return link;
    return link ? this.judge(path, "link", this.deps.readLinkSddl) : null;
  }

  private judge(
    path: string,
    level: PathLevel,
    read: ReadSddl = this.deps.readSddl,
  ): SharedPath | null {
    let sd: SecurityDescriptor;
    try {
      sd = parseSddl(read(path));
    } catch {
      return { path, reason: "cannot be checked" };
    }
    if (!isTrustedOwner(sd.owner) && sd.owner !== this.deps.userSid) {
      return {
        path,
        reason: `is owned by ${sd.owner ?? "an unknown account"}`,
      };
    }
    const grant = untrustedWriteGrant(sd, level, this.deps.userSid);
    return grant === undefined ? null : {
      path,
      reason: `can be changed by ${grant.sid} (access mask 0x${
        grant.mask.toString(16)
      })`,
    };
  }
}

export function defaultAdminOnlyPathDeps(
  security: Pick<
    AdminOnlyPathDeps,
    "readSddl" | "readLinkSddl" | "isReparsePoint"
  >,
  userSid: string,
): AdminOnlyPathDeps {
  return {
    ...security,
    userSid,
    exists: async (path) => {
      try {
        await Deno.lstat(path);
        return true;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    },
    entries: async (folder) => {
      const found: { path: string; isDirectory: boolean }[] = [];
      for await (const entry of Deno.readDir(folder)) {
        found.push({
          path: join(folder, entry.name),
          isDirectory: entry.isDirectory,
        });
      }
      return found;
    },
    realPath: (path) => Deno.realPath(path),
  };
}
