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

import { join } from "@std/path";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { unlockAndClose } from "./unlock_and_close.ts";

// no .lock suffix, so no workspace's .<name>.lock or removal folder can be this file
export const HOST_STATE_LOCK_FILE = ".host-lock";

export interface HostStateLock {
  release(): void;
}

export interface HostStateLockOptions {
  /** how long to keep trying; 0 tries once, as a check whether a host runs must */
  readonly retryMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** outlasts a launcher's or an attach's take-and-release check of the lock */
export const HOST_LOCK_RETRY_MS = 2_000;
const HOST_LOCK_POLL_MS = 50;

/**
 * a kernel lock, released when the process dies however it dies, so a held
 * file is never judged stale; the file stays, since removing it races a start
 */
export async function acquireHostStateLock(
  stateDir: string,
  options: HostStateLockOptions = {},
): Promise<HostStateLock> {
  await Deno.mkdir(stateDir, { recursive: true });
  const path = join(stateDir, HOST_STATE_LOCK_FILE);
  const file = await Deno.open(path, {
    read: true,
    write: true,
    create: true,
  });
  let locked: boolean;
  try {
    locked = await tryLockWithin(file, options);
  } catch (error) {
    file.close();
    throw error;
  }
  if (!locked) {
    file.close();
    throw markErrorPaths(
      new UserError(
        `Another swamp serve host is running on the state folder ${stateDir}. Stop it first; one host runs per state folder.`,
        "host_state_locked",
      ),
      [stateDir],
    );
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      unlockAndClose(file);
    },
  };
}

async function tryLockWithin(
  file: Deno.FsFile,
  options: HostStateLockOptions,
): Promise<boolean> {
  const retryMs = options.retryMs ?? 0;
  const pollMs = options.pollMs ?? HOST_LOCK_POLL_MS;
  const sleep = options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // counted in polls, not wall-clock time, so an injected sleep bounds it too
  const tries = 1 + Math.ceil(retryMs / pollMs);
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (await file.tryLock(true)) return true;
    if (attempt < tries) await sleep(pollMs);
  }
  return false;
}

/**
 * one tryLock, released at once, so a host starting in that instant fails
 * only if it does not retry its own; creates neither the folder nor the file
 */
export async function hostStateLockHeld(stateDir: string): Promise<boolean> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(join(stateDir, HOST_STATE_LOCK_FILE), {
      read: true,
      write: true,
    });
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
  let locked: boolean;
  try {
    locked = await file.tryLock(true);
  } catch (error) {
    file.close();
    throw error;
  }
  if (!locked) {
    file.close();
    return true;
  }
  unlockAndClose(file);
  return false;
}
