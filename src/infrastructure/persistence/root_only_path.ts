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

import {
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  SEPARATOR_PATTERN,
} from "@std/path";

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
// what the kernel allows on one path
const MAX_LINKS = 40;
// Deno refuses /dev itself to any process without --allow-all; only root changes these
const DEVICES: ReadonlySet<string> = new Set([
  "null",
  "zero",
  "full",
  "random",
  "urandom",
  "tty",
  "stdin",
  "stdout",
  "stderr",
]);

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

class Uncheckable extends Error {
  constructor(readonly path: string) {
    super(`${path} cannot be checked`);
  }
}

type Walked =
  | { readonly shared: SharedPath }
  /** null for a path not there yet, or a standard device */
  | { readonly shared: null; readonly real: string | null };

/**
 * finds what lets a user other than root change a path: the path, the folders
 * above it, the links on the way. ACLs are not read; what cannot be read is shared
 */
export class RootOnlyPaths {
  readonly #walkedDirs = new Set<string>();

  constructor(private readonly lstat: Lstat = Deno.lstat) {}

  async findShared(path: string): Promise<SharedPath | null> {
    return await sharedIfUncheckable(
      path,
      async () => (await this.#walk(path)).shared,
    );
  }

  /** findShared, and everything inside; a link out of the folder is followed to its target only */
  async findSharedInside(folder: string): Promise<SharedPath | null> {
    return await sharedIfUncheckable(folder, () => this.#walkInside(folder));
  }

  async #walkInside(folder: string): Promise<SharedPath | null> {
    const top = await this.#walk(folder);
    if (top.shared !== null || top.real === null) return top.shared;
    // from the real folder, as a link inside is relative to it
    const pending = [top.real];
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      if (this.#walkedDirs.has(dir)) continue;
      this.#walkedDirs.add(dir);
      for (const name of await this.#names(dir)) {
        const path = join(dir, name);
        const stat = await this.#stat(path);
        if (stat === null) continue;
        const shared = stat.isSymlink
          ? await this.findShared(path)
          : judge(path, stat, "end");
        if (shared !== null) return shared;
        if (stat.isDirectory) pending.push(path);
      }
    }
    return null;
  }

  // one component at a time: a target's .. climbs from the real folder, not the spelled one
  async #walk(path: string): Promise<Walked> {
    const full = resolve(path);
    let at = parse(full).root;
    let names = componentsOf(full.slice(at.length));
    let links = 0;
    for (let name = names.shift(); name !== undefined; name = names.shift()) {
      if (name === "..") {
        at = dirname(at);
        continue;
      }
      const above = await this.#judgeAt(at, "ancestor");
      if (above !== null) return { shared: above };
      if (at === parse(full).root && isDevice([name, ...names])) {
        return { shared: null, real: null };
      }
      const next = join(at, name);
      const stat = await this.#stat(next);
      if (stat === null) {
        // whoever may write the last folder there could make the rest
        return { shared: await this.#judgeAt(at, "end"), real: null };
      }
      if (!stat.isSymlink) {
        at = next;
        continue;
      }
      const link = judge(next, stat, "end");
      if (link !== null) return { shared: link };
      if (++links > MAX_LINKS) {
        return { shared: { path: next, reason: "is in a loop of links" } };
      }
      const target = await this.#target(next);
      if (target === null) {
        return { shared: await this.#judgeAt(at, "end"), real: null };
      }
      const root = isAbsolute(target) ? parse(target).root : "";
      if (root !== "") at = root;
      names = [...componentsOf(target.slice(root.length)), ...names];
    }
    return { shared: await this.#judgeAt(at, "end"), real: at };
  }

  async #judgeAt(path: string, place: Place): Promise<SharedPath | null> {
    const stat = await this.#stat(path);
    return stat === null ? null : judge(path, stat, place);
  }

  async #stat(path: string): Promise<PathStat | null> {
    try {
      return await this.lstat(path);
    } catch (error) {
      if (isAbsent(error)) return null;
      throw uncheckable(path, error);
    }
  }

  // a running host may remove a link between the two reads
  async #target(link: string): Promise<string | null> {
    try {
      return await Deno.readLink(link);
    } catch (error) {
      if (isAbsent(error)) return null;
      throw uncheckable(link, error);
    }
  }

  async #names(dir: string): Promise<string[]> {
    const names: string[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    } catch (error) {
      if (!isAbsent(error)) throw uncheckable(dir, error);
    }
    return names;
  }
}

function judge(path: string, stat: PathStat, place: Place): SharedPath | null {
  const reason = sharedReason(stat, place);
  return reason === null ? null : { path, reason };
}

function componentsOf(path: string): string[] {
  return path.split(SEPARATOR_PATTERN).filter((name) =>
    name !== "" && name !== "."
  );
}

function isDevice(names: readonly string[]): boolean {
  return names.length === 2 && names[0] === "dev" && DEVICES.has(names[1]);
}

// NotCapable is Deno's own refusal of /dev, /proc and /sys; root meets PermissionDenied on a FUSE mount
function uncheckable(path: string, error: unknown): unknown {
  return error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied
    ? new Uncheckable(path)
    : error;
}

async function sharedIfUncheckable(
  path: string,
  find: () => Promise<SharedPath | null>,
): Promise<SharedPath | null> {
  try {
    return await find();
  } catch (error) {
    if (!(error instanceof Uncheckable)) throw error;
    const full = resolve(path);
    return {
      path: full,
      reason: error.path === full
        ? "cannot be checked by swamp"
        : `leads to ${error.path}, which swamp cannot check`,
    };
  }
}

function isAbsent(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory;
}
