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
  isTrustedOwner,
  parseSddl,
  type PathLevel,
  type ReadSddl,
  type SecurityDescriptor,
  untrustedWriteGrant,
} from "./windows_binary_trust.ts";

export interface AdminOnlyPathDeps {
  readonly readSddl: ReadSddl;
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

  async findShared(path: string): Promise<SharedPath | null> {
    const exists = await this.deps.exists(path);
    if (exists && this.deps.isReparsePoint(path)) {
      return await this.findShared(await this.deps.realPath(path));
    }
    const levels: [string, PathLevel][] = exists ? [[path, "contents"]] : [];
    for (const folder of ancestorFolders(path)) {
      if (await this.deps.exists(folder)) levels.push([folder, "ancestor"]);
    }
    for (const [candidate, level] of levels) {
      const shared = this.judge(candidate, level);
      if (shared !== null) return shared;
    }
    return null;
  }

  /** findShared, and everything inside; a link is judged by its target */
  async findSharedInside(folder: string): Promise<SharedPath | null> {
    const top = await this.findShared(folder);
    if (top !== null || !await this.deps.exists(folder)) return top;
    const pending = [folder];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      if (this.#checked.has(dir)) continue;
      this.#checked.add(dir);
      for (const { path, isDirectory } of await this.deps.entries(dir)) {
        if (this.deps.isReparsePoint(path)) {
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

  private judge(path: string, level: PathLevel): SharedPath | null {
    let sd: SecurityDescriptor;
    try {
      sd = parseSddl(this.deps.readSddl(path));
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
  security: Pick<AdminOnlyPathDeps, "readSddl" | "isReparsePoint">,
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
