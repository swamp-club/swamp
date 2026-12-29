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
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  ALLOW_TYPES,
  isTrustedOwner,
  parseSddl,
  SID_ADMINISTRATORS,
  SID_SYSTEM,
} from "./windows_binary_trust.ts";
import { type CommandRunner, runCommand } from "./schtasks.ts";

/** where every system-wide daemon keeps its spec, pid record and log */
export function windowsSystemDaemonRoot(
  getEnv: (name: string) => string | undefined = (name) => Deno.env.get(name),
): string {
  const programData = getEnv("ProgramData");
  if (programData === undefined || programData === "") {
    throw new UserError(
      "ProgramData is not set, so there is no machine-wide folder for the service's files.",
    );
  }
  return join(programData, "swamp");
}

export function windowsSystemDaemonBaseDir(root: string): string {
  return join(root, "daemons");
}

/** a worker service keeps its machine id here across reinstalls */
export function windowsWorkerServiceCacheDir(
  root: string = windowsSystemDaemonRoot(),
): string {
  return join(root, "worker-cache");
}

/** what lock() leaves, given to a folder as it is created so nothing can be added first */
export const LOCKED_FOLDER_SDDL = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

export interface ServiceFolderDeps {
  /** owner and DACL as SDDL */
  readSddl(path: string): string;
  isReparsePoint(path: string): boolean;
  exists(path: string): Promise<boolean>;
  /** creates the folder already restricted to SYSTEM and Administrators */
  mkdir(path: string): Promise<void>;
  /** entries below the folder, depth first, never following a reparse point */
  entries(path: string): Promise<string[]>;
  removeTree(path: string): Promise<void>;
  icacls: CommandRunner;
}

export function defaultServiceFolderDeps(
  security: Pick<ServiceFolderDeps, "readSddl" | "isReparsePoint" | "mkdir">,
): ServiceFolderDeps {
  return {
    ...security,
    exists: async (path) => {
      try {
        await Deno.lstat(path);
        return true;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    },
    async entries(path) {
      const found: string[] = [];
      const walk = async (folder: string) => {
        for await (const entry of Deno.readDir(folder)) {
          const child = join(folder, entry.name);
          found.push(child);
          if (entry.isDirectory && !security.isReparsePoint(child)) {
            await walk(child);
          }
        }
      };
      await walk(path);
      return found;
    },
    removeTree: (path) => Deno.remove(path, { recursive: true }),
    icacls: runCommand,
  };
}

// users can create folders in ProgramData, so each level is checked and locked
// before the next is made; a folder or link planted first fails the owner check
export class ServiceFolders {
  constructor(
    private readonly root: string,
    private readonly deps: ServiceFolderDeps,
  ) {}

  /** the daemon's own folder, made afresh so nothing planted in an earlier one survives */
  async recreate(folder: string): Promise<void> {
    await this.prepareParents(folder);
    if (await this.deps.exists(folder)) {
      await this.refuseLinks(folder);
      await this.deps.removeTree(folder);
    }
    await this.deps.mkdir(folder);
    await this.lock(folder);
  }

  /** a folder whose contents must outlive a reinstall, such as a worker's cache */
  async keep(folder: string): Promise<void> {
    await this.prepareParents(folder);
    if (await this.deps.exists(folder)) {
      this.refuseUntrusted(folder);
      await this.refuseLinks(folder);
      await this.refuseForeignEntries(folder);
    } else {
      await this.deps.mkdir(folder);
    }
    await this.lock(folder);
  }

  /** checks an existing folder and its parents without changing anything, before files in it are removed */
  async assertSafe(folder: string): Promise<void> {
    for (const path of [...this.parentsOf(folder), folder]) {
      if (await this.deps.exists(path)) this.refuseUntrusted(path);
    }
  }

  /** what recreate would refuse, checked before an install tears down the running service */
  async assertRecreatable(folder: string): Promise<void> {
    await this.assertSafe(folder);
    if (await this.deps.exists(folder)) await this.refuseLinks(folder);
  }

  private parentsOf(folder: string): string[] {
    const root = this.root.toLowerCase();
    const under = folder.toLowerCase();
    if (
      !under.startsWith(root) ||
      (under.length > root.length && !root.endsWith("\\") &&
        under[root.length] !== "\\")
    ) {
      throw markErrorPaths(new Error(`${folder} is not under ${this.root}`), [
        folder,
        this.root,
      ]);
    }
    const rest = folder.slice(this.root.length).split("\\").filter((part) =>
      part !== ""
    );
    let current = this.root;
    const parents = [current];
    for (const part of rest.slice(0, -1)) {
      current = join(current, part);
      parents.push(current);
    }
    return parents;
  }

  private async prepareParents(folder: string): Promise<void> {
    for (const parent of this.parentsOf(folder)) {
      if (await this.deps.exists(parent)) {
        this.refuseUntrusted(parent);
      } else {
        await this.deps.mkdir(parent);
      }
      await this.lock(parent);
    }
  }

  private refuseUntrusted(folder: string): void {
    if (this.deps.isReparsePoint(folder)) {
      throw markErrorPaths(
        new UserError(
          `${folder} is a link, so the service's files could be redirected elsewhere. Remove it from an elevated shell and run enable again.`,
        ),
        [folder],
      );
    }
    const owner = parseSddl(this.deps.readSddl(folder)).owner;
    if (!isTrustedOwner(owner)) {
      throw markErrorPaths(
        new UserError(
          `${folder} is owned by ${
            owner ?? "an unknown account"
          }, not SYSTEM or Administrators, so whoever made it could reach the service's files. Remove it from an elevated shell and run enable again.`,
        ),
        [folder],
      );
    }
  }

  private async refuseLinks(folder: string): Promise<void> {
    for (const path of [folder, ...await this.deps.entries(folder)]) {
      if (this.deps.isReparsePoint(path)) {
        throw markErrorPaths(
          new UserError(
            `${path} is a link, and removing or writing through it with admin rights could change files elsewhere. Remove it from an elevated shell and run enable again.`,
          ),
          [path],
        );
      }
    }
  }

  // locking the folder leaves its entries' owners as they were, and an owner can always regrant itself
  private async refuseForeignEntries(folder: string): Promise<void> {
    for (const path of await this.deps.entries(folder)) {
      const owner = parseSddl(this.deps.readSddl(path)).owner;
      if (!isTrustedOwner(owner)) {
        throw markErrorPaths(
          new UserError(
            `${path} is owned by ${
              owner ?? "an unknown account"
            }, not SYSTEM or Administrators, so whoever made it could change what the service reads from ${folder}. Remove ${folder} from an elevated shell and run enable again.`,
          ),
          [path, folder],
        );
      }
    }
  }

  private async lock(folder: string): Promise<void> {
    const result = await this.deps.icacls("icacls", [
      folder,
      "/inheritance:r",
      "/grant:r",
      `*${SID_SYSTEM}:(OI)(CI)F`,
      `*${SID_ADMINISTRATORS}:(OI)(CI)F`,
    ]);
    if (!result.success) {
      throw markErrorPaths(
        new UserError(
          `Could not restrict ${folder} to SYSTEM and Administrators: ${
            result.stderr || result.stdout
          }`,
        ),
        [folder],
      );
    }
    const sd = parseSddl(this.deps.readSddl(folder));
    const stray = sd.aces.find((ace) =>
      ALLOW_TYPES.has(ace.type) && ace.sid !== SID_SYSTEM &&
      ace.sid !== SID_ADMINISTRATORS
    );
    if (!isTrustedOwner(sd.owner) || stray !== undefined) {
      throw markErrorPaths(
        new UserError(
          `${folder} ${
            stray !== undefined
              ? `still grants access to ${stray.sid}`
              : `is owned by ${sd.owner ?? "an unknown account"}`
          } after it was restricted to SYSTEM and Administrators. Remove the folder from an elevated shell and run enable again.`,
        ),
        [folder],
      );
    }
  }
}
