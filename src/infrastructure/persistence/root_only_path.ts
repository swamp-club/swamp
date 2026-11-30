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

import { dirname, join, resolve } from "@std/path";

export type PathStat = Pick<
  Deno.FileInfo,
  "uid" | "gid" | "mode" | "isDirectory" | "isSymlink"
>;

export type Lstat = (path: string) => Promise<PathStat>;

export interface SharedPath {
  readonly path: string;
  readonly reason: string;
}

const STICKY = 0o1000;
const GROUP_WRITE = 0o020;
const OTHER_WRITE = 0o002;

type Place = "ancestor" | "end";

function sharedReason(stat: PathStat, place: Place): string | null {
  if (stat.uid !== null && stat.uid !== 0) return `belongs to uid ${stat.uid}`;
  // a link's own mode grants nothing
  if (stat.isSymlink || stat.mode === null) return null;
  // in a sticky folder no one else can replace root's entry
  if (place === "ancestor" && (stat.mode & STICKY) !== 0) return null;
  if ((stat.mode & OTHER_WRITE) !== 0) return "is writable by every user";
  if ((stat.mode & GROUP_WRITE) !== 0 && stat.gid !== 0) {
    return `is writable by group ${stat.gid}`;
  }
  return null;
}

/**
 * finds what lets a user other than root change a path or replace it: the path,
 * every folder above it and every link on the way; for a path not there yet,
 * what is above it. ACLs beyond the mode bits are not read
 */
export class RootOnlyPaths {
  readonly #followed = new Set<string>();
  readonly #walked = new Set<string>();

  constructor(private readonly lstat: Lstat = Deno.lstat) {}

  async findShared(
    path: string,
    end: Place = "end",
  ): Promise<SharedPath | null> {
    const full = resolve(path);
    const steps = [full];
    while (dirname(steps[0]) !== steps[0]) steps.unshift(dirname(steps[0]));
    for (const [index, step] of steps.entries()) {
      const stat = await this.#stat(step);
      if (stat === null) {
        // whoever may write the last folder there could make the rest
        const parent = steps[index - 1];
        return parent === undefined ? null : await this.#judge(parent, "end");
      }
      const place = index === steps.length - 1 ? end : "ancestor";
      const shared = await this.#judge(step, place, stat) ??
        (stat.isSymlink ? await this.#throughLink(step, place) : null);
      if (shared !== null) return shared;
    }
    return null;
  }

  /** findShared, and everything inside; a link out of the folder is followed to its target only */
  async findSharedInside(folder: string): Promise<SharedPath | null> {
    const above = await this.findShared(folder);
    if (above !== null) return above;
    const pending = [resolve(folder)];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      if (this.#walked.has(dir)) continue;
      this.#walked.add(dir);
      for (const name of await this.#names(dir)) {
        const path = join(dir, name);
        const stat = await this.#stat(path);
        if (stat === null) continue;
        const shared = await this.#judge(path, "end", stat) ??
          (stat.isSymlink ? await this.#throughLink(path, "end") : null);
        if (shared !== null) return shared;
        if (stat.isDirectory) pending.push(path);
      }
    }
    return null;
  }

  // one call per link, so a loop of links ends
  async #throughLink(link: string, place: Place): Promise<SharedPath | null> {
    const key = `${place} ${link}`;
    if (this.#followed.has(key)) return null;
    this.#followed.add(key);
    return await this.findShared(
      resolve(dirname(link), await Deno.readLink(link)),
      place,
    );
  }

  async #judge(
    path: string,
    place: Place,
    known?: PathStat,
  ): Promise<SharedPath | null> {
    const stat = known ?? await this.#stat(path);
    const reason = stat === null ? null : sharedReason(stat, place);
    return reason === null ? null : { path, reason };
  }

  async #stat(path: string): Promise<PathStat | null> {
    try {
      return await this.lstat(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  }

  async #names(dir: string): Promise<string[]> {
    const names: string[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.NotADirectory)
      ) throw error;
    }
    return names;
  }
}
