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
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { unlockAndClose } from "./unlock_and_close.ts";

export const OWNER_LOCK_SUFFIX = ".owner-lock";

export function workspaceOwnerLockFile(stateDir: string, name: string): string {
  return join(stateDir, `${parseWorkspaceName(name)}${OWNER_LOCK_SUFFIX}`);
}

export interface WorkspaceOwnerLock {
  release(): void;
}

/**
 * one try of the kernel lock an attached workspace's owner holds, released
 * when that owner dies however it dies; null while another process holds it.
 * The file stays, since removing it races an owner taking it.
 */
export async function tryWorkspaceOwnerLock(
  stateDir: string,
  name: string,
): Promise<WorkspaceOwnerLock | null> {
  const file = await Deno.open(workspaceOwnerLockFile(stateDir, name), {
    read: true,
    write: true,
    create: true,
  });
  let locked: boolean;
  try {
    locked = await file.tryLock(true);
  } catch (error) {
    file.close();
    throw error;
  }
  if (!locked) {
    file.close();
    return null;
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
