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

import type { LogLevel } from "@logtape/logtape";
import { dirname, join } from "@std/path";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { RollingLogFile } from "../../infrastructure/logging/rolling_log_file.ts";
import { removeIfPresent } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import {
  workspaceLogFile,
  workspaceLogOwnerFile,
  workspaceLogsDir,
} from "./host_layout.ts";
import type { ChildOutputLine, ChildOutputSink } from "./serve_process.ts";

const logger = getSwampLogger(["serve", "host", "logs"]);

// a workspace's output is its team's, on a host other teams share
const LOG_FILE_MODE = 0o600;
const LOG_DIR_MODE = 0o700;

export interface WorkspaceLogsOptions {
  readonly stateDir: string;
  readonly now?: () => Date;
  readonly capBytes?: number;
  readonly maxPendingBytes?: number;
}

export interface WorkspaceLogs {
  /**
   * called as a child spawns from folder: the sink drops every line once the
   * workspace's log is removed or its folder changes
   */
  openOutput(name: string, folder: string): ChildOutputSink;
  /** closes, then deletes the file and its previous one; a failed delete is logged, never thrown */
  remove(name: string): Promise<void>;
  /** deletes the logs of every name not kept, such as those a removal by an older swamp's host left */
  sweep(keep: readonly string[]): Promise<void>;
  /** waits for every queued line; nothing is written after */
  closeAll(): Promise<void>;
}

interface Slot {
  generation: number;
  file: RollingLogFile | null;
  /** a later generation's first open waits for it, so the removal cannot delete its new file */
  removing: { readonly before: number; readonly done: Promise<void> } | null;
  /** a child opened output after the last removal began, so the slot is still in use */
  openedSinceRemove: boolean;
  folder: string | null;
}

const LOG_ENTRY = /^(.+)\.(log|log\.1|owner)$/;

export function createWorkspaceLogs(
  options: WorkspaceLogsOptions,
): WorkspaceLogs {
  const now = options.now ?? (() => new Date());
  const slots = new Map<string, Slot>();
  let closed = false;

  const slotOf = (name: string): Slot => {
    let slot = slots.get(name);
    if (slot === undefined) {
      slot = {
        generation: 0,
        file: null,
        removing: null,
        openedSinceRemove: false,
        folder: null,
      };
      slots.set(name, slot);
    }
    return slot;
  };

  const lineOf = (line: ChildOutputLine | DroppedLine): string =>
    JSON.stringify({ time: now().toISOString(), ...line });

  // a log another folder's workspace wrote under this name is not this one's to read
  const claim = async (name: string, folder: string): Promise<void> => {
    const owner = workspaceLogOwnerFile(options.stateDir, name);
    if (await readOwner(owner) === folder) return;
    const path = workspaceLogFile(options.stateDir, name);
    await removeIfPresent(path);
    await removeIfPresent(`${path}.1`);
    await Deno.mkdir(dirname(owner), { recursive: true, mode: LOG_DIR_MODE });
    await Deno.writeTextFile(owner, folder, { mode: LOG_FILE_MODE });
  };

  const fileOf = (
    name: string,
    slot: Slot,
    generation: number,
    folder: string,
  ): RollingLogFile => {
    if (slot.file !== null) return slot.file;
    const path = workspaceLogFile(options.stateDir, name);
    slot.file = new RollingLogFile(path, {
      mode: LOG_FILE_MODE,
      dirMode: LOG_DIR_MODE,
      beforeOpen: async () => {
        // the file of an earlier generation is the one the removal closes, so it never waits on it
        if (slot.removing !== null && generation >= slot.removing.before) {
          await slot.removing.done;
        }
        await claim(name, folder);
      },
      ...(options.capBytes !== undefined ? { capBytes: options.capBytes } : {}),
      ...(options.maxPendingBytes !== undefined
        ? { maxPendingBytes: options.maxPendingBytes }
        : {}),
      droppedLine: (count) =>
        lineOf({
          source: "host",
          level: "warning",
          message:
            `${count} lines of this workspace's output were not logged: they came faster than the disk took them`,
        }),
      onError: (error) => {
        logger.warn(
          "Writing the log of workspace {name} to {path} failed: {error}",
          {
            name,
            path,
            error,
          },
        );
      },
    });
    return slot.file;
  };

  return {
    openOutput(name, folder) {
      const slot = slotOf(name);
      slot.openedSinceRemove = true;
      if (slot.folder !== folder) {
        // a workspace now served from another folder starts afresh; its earlier lines stop here
        // bumped even before the old child's first line, so no sink of the old folder writes on
        if (slot.folder !== null) {
          slot.generation++;
          if (slot.file !== null) {
            const done = slot.file.close();
            slot.file = null;
            slot.removing = { before: slot.generation, done };
          }
        }
        slot.folder = folder;
      }
      const generation = slot.generation;
      return (line) => {
        if (closed || slot.generation !== generation) return;
        fileOf(name, slot, generation, folder).append(lineOf(line));
      };
    },
    async remove(name) {
      const slot = slotOf(name);
      slot.generation++;
      slot.openedSinceRemove = false;
      slot.folder = null;
      const file = slot.file;
      slot.file = null;
      const path = workspaceLogFile(options.stateDir, name);
      const removing = (async () => {
        // closed first: Windows refuses to delete a file held open
        await file?.close();
        try {
          await removeIfPresent(path);
          await removeIfPresent(`${path}.1`);
          await removeIfPresent(workspaceLogOwnerFile(options.stateDir, name));
        } catch (error) {
          logger.warn(
            "Removing the log of workspace {name} at {path} failed, and it is left: {error}",
            { name, path, error },
          );
        }
      })();
      const entry = { before: slot.generation, done: removing };
      slot.removing = entry;
      try {
        await removing;
      } finally {
        if (slot.removing === entry) {
          slot.removing = null;
          // sinks still holding this slot see its generation moved on, so dropping it is safe
          if (!slot.openedSinceRemove && slots.get(name) === slot) {
            slots.delete(name);
          }
        }
      }
    },
    async sweep(keep) {
      const kept = new Set(keep);
      const dir = workspaceLogsDir(options.stateDir);
      let entries: Deno.DirEntry[];
      try {
        entries = await Array.fromAsync(Deno.readDir(dir));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return;
        logger.warn("Reading the workspace logs in {dir} failed: {error}", {
          dir,
          error,
        });
        return;
      }
      for (const entry of entries) {
        const name = LOG_ENTRY.exec(entry.name)?.[1];
        if (name === undefined || kept.has(name) || slots.has(name)) continue;
        const path = join(dir, entry.name);
        try {
          await removeIfPresent(path);
        } catch (error) {
          logger.warn(
            "Removing {path}, the log of a workspace this host no longer has, failed: {error}",
            { path, error },
          );
        }
      }
    },
    async closeAll() {
      closed = true;
      const files = [...slots.values()].flatMap((slot) =>
        slot.file === null ? [] : [slot.file]
      );
      const closing = [...slots.values()].flatMap((slot) =>
        slot.removing === null ? [] : [slot.removing.done]
      );
      for (const slot of slots.values()) slot.file = null;
      await Promise.all([...files.map((file) => file.close()), ...closing]);
    },
  };
}

async function readOwner(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

interface DroppedLine {
  readonly source: "host";
  readonly level: LogLevel;
  readonly message: string;
}

export type WorkspaceLogOwner =
  | { readonly kind: "absent" }
  | { readonly kind: "found"; readonly folder: string }
  | { readonly kind: "not_a_file" };

/** the folder a workspace's log was written for */
export async function readWorkspaceLogOwner(
  stateDir: string,
  name: string,
): Promise<WorkspaceLogOwner> {
  const path = workspaceLogOwnerFile(stateDir, name);
  try {
    if (!(await Deno.lstat(path)).isFile) return { kind: "not_a_file" };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    throw error;
  }
  const folder = await readOwner(path);
  // the host's write empties the file before it fills it
  return folder === null || folder === ""
    ? { kind: "absent" }
    : { kind: "found", folder };
}
