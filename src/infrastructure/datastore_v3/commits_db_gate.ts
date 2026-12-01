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

import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "@std/path";
import { unlockAndClose } from "../persistence/unlock_and_close.ts";

/** the gate file beside a commits.db: `.<name>.open` */
export function commitsDbGatePath(path: string): string {
  return join(dirname(path), `.${basename(path)}.open`);
}

/**
 * held shared by every connection to a commits.db from before it opens until
 * it closes; an install takes it exclusive to swap the file by rename, so no
 * connection can bind the old inode beside the new file's WAL
 */
export class CommitsDbGate {
  readonly #file: Deno.FsFile;
  #released = false;

  private constructor(file: Deno.FsFile) {
    this.#file = file;
  }

  /** undefined only for a reader whose directory refuses the gate file */
  static holdShared(
    path: string,
    readOnly: boolean,
  ): CommitsDbGate | undefined {
    const gatePath = commitsDbGatePath(path);
    let file: Deno.FsFile;
    try {
      file = Deno.openSync(gatePath, { read: true, write: true, create: true });
    } catch (error) {
      try {
        // a flock needs only a readable descriptor
        file = Deno.openSync(gatePath, { read: true });
      } catch {
        // a directory no gate file can be made in cannot take a rename either
        if (readOnly) return undefined;
        throw error;
      }
    }
    try {
      file.lockSync(false);
    } catch (error) {
      file.close();
      throw error;
    }
    return new CommitsDbGate(file);
  }

  /** flock converts by unlocking first, so a refused upgrade takes the shared lock again */
  tryExclusive(): boolean {
    if (this.#file.tryLockSync(true)) return true;
    this.#file.lockSync(false);
    return false;
  }

  shared(): void {
    this.#file.lockSync(false);
  }

  get released(): boolean {
    return this.#released;
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    unlockAndClose(this.#file);
  }
}

export interface GatedDatabase {
  readonly db: DatabaseSync;
  readonly gate: CommitsDbGate | undefined;
  /** closes the connection, then releases the gate */
  close(): void;
}

/**
 * the only way to open a connection to a commits.db; `heldGate` reopens under a
 * gate the caller already holds, which a second shared lock would deadlock on
 * while it is exclusive
 */
export function openGatedDatabase(
  path: string,
  options: { readonly readOnly?: boolean; readonly heldGate?: CommitsDbGate } =
    {},
): GatedDatabase {
  const readOnly = options.readOnly === true;
  // a reader of a missing file fails to open it, and leaves no gate file behind
  const gate = options.heldGate ??
    (readOnly && !exists(path)
      ? undefined
      : CommitsDbGate.holdShared(path, readOnly));
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly });
  } catch (error) {
    gate?.release();
    throw error;
  }
  let closed = false;
  return {
    db,
    gate,
    close() {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } finally {
        gate?.release();
      }
    },
  };
}

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

export function withGatedDatabase<T>(
  path: string,
  options: { readonly readOnly?: boolean },
  body: (db: DatabaseSync) => T,
): T {
  const connection = openGatedDatabase(path, options);
  try {
    return body(connection.db);
  } finally {
    connection.close();
  }
}
