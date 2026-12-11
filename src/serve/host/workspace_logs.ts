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
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { RollingLogFile } from "../../infrastructure/logging/rolling_log_file.ts";
import { removeIfPresent } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { workspaceLogFile } from "./host_layout.ts";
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
  /** called as a child spawns: the sink drops every line once the workspace's log is removed */
  openOutput(name: string): ChildOutputSink;
  /** closes, then deletes the file and its previous one; a failed delete is logged, never thrown */
  remove(name: string): Promise<void>;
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
}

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
      };
      slots.set(name, slot);
    }
    return slot;
  };

  const lineOf = (line: ChildOutputLine | DroppedLine): string =>
    JSON.stringify({ time: now().toISOString(), ...line });

  const fileOf = (
    name: string,
    slot: Slot,
    generation: number,
  ): RollingLogFile => {
    if (slot.file !== null) return slot.file;
    const path = workspaceLogFile(options.stateDir, name);
    slot.file = new RollingLogFile(path, {
      mode: LOG_FILE_MODE,
      dirMode: LOG_DIR_MODE,
      // the file of an earlier generation is the one the removal closes, so it never waits on it
      beforeOpen: () =>
        slot.removing !== null && generation >= slot.removing.before
          ? slot.removing.done
          : Promise.resolve(),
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
    openOutput(name) {
      const slot = slotOf(name);
      slot.openedSinceRemove = true;
      const generation = slot.generation;
      return (line) => {
        if (closed || slot.generation !== generation) return;
        fileOf(name, slot, generation).append(lineOf(line));
      };
    },
    async remove(name) {
      const slot = slotOf(name);
      slot.generation++;
      slot.openedSinceRemove = false;
      const file = slot.file;
      slot.file = null;
      const path = workspaceLogFile(options.stateDir, name);
      const removing = (async () => {
        // closed first: Windows refuses to delete a file held open
        await file?.close();
        try {
          await removeIfPresent(path);
          await removeIfPresent(`${path}.1`);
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
    async closeAll() {
      closed = true;
      const files = [...slots.values()].flatMap((slot) =>
        slot.file === null ? [] : [slot.file]
      );
      for (const slot of slots.values()) slot.file = null;
      await Promise.all(files.map((file) => file.close()));
    },
  };
}

interface DroppedLine {
  readonly source: "host";
  readonly level: LogLevel;
  readonly message: string;
}
