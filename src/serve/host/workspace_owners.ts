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
import type {
  HostedWorkspace,
  HostedWorkspaceRead,
} from "../../domain/serve/hosted_workspace.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { removeIfPresent } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import {
  tryWorkspaceOwnerLock,
  type WorkspaceOwnerLock,
} from "../../infrastructure/persistence/workspace_owner_lock.ts";
import { attachedEnvFile, attachedEnvFileOf } from "./attached_env_file.ts";

const logger = getSwampLogger(["serve", "host", "workspaces"]);

/** the status reason of an attached workspace the host stopped for want of an owner */
export const NO_OWNER_REASON = "no owner";

/** owned: another process holds the lock; ownerless: the host took it */
export type Ownership = "owned" | "ownerless";

export interface OwnerCheck {
  readonly owners: ReadonlyMap<string, Ownership>;
  /** removes the environment file of each workspace whose lock the host holds, then releases it; never rejects */
  finish(): Promise<void>;
  /** releases every lock without acting, for a reconcile that failed */
  release(): void;
}

/** the names whose record, as read or as kept across an unreadable read, runs only with an owner */
export function namesNeedingOwner(
  reads: ReadonlyMap<
    string,
    HostedWorkspaceRead | { readonly kind: "vanished" }
  >,
  kept: (name: string) => HostedWorkspace | null = () => null,
): string[] {
  const names: string[] = [];
  for (const [name, read] of reads) {
    const record = read.kind === "found"
      ? read.workspace
      : read.kind === "unreadable"
      ? kept(name)
      : null;
    if (record?.needsOwner() === true) names.push(name);
  }
  return names;
}

/**
 * tries the owner lock of every workspace that needs an owner and of every
 * one with an environment file; the caller acts on the result while the
 * host holds the locks it took, then calls finish
 */
export async function checkOwners(
  stateDir: string,
  needingOwner: Iterable<string>,
): Promise<OwnerCheck> {
  const names = new Set([...needingOwner, ...await listEnvFiles(stateDir)]);
  const owners = new Map<string, Ownership>();
  const held = new Map<string, WorkspaceOwnerLock>();
  for (const name of [...names].sort()) {
    let lock: WorkspaceOwnerLock | null;
    try {
      lock = await tryWorkspaceOwnerLock(stateDir, name);
    } catch (error) {
      // never stop a workspace on a lock the host cannot even try
      logger.warn(
        "The owner lock of workspace {name} cannot be tried, so it is left as it is: {error}",
        { name, error },
      );
      owners.set(name, "owned");
      continue;
    }
    if (lock === null) {
      owners.set(name, "owned");
      continue;
    }
    owners.set(name, "ownerless");
    held.set(name, lock);
  }
  const releaseAll = () => {
    for (const lock of held.values()) lock.release();
    held.clear();
  };
  return {
    owners,
    async finish() {
      try {
        for (const name of held.keys()) {
          const path = attachedEnvFile(stateDir, name);
          try {
            await removeIfPresent(path);
          } catch (error) {
            logger.warn(
              "Removing the environment file {path} of workspace {name}, which has no owner, failed, and is tried again at the next rescan: {error}",
              { path, name, error },
            );
          }
        }
      } finally {
        releaseAll();
      }
    },
    release: releaseAll,
  };
}

async function listEnvFiles(stateDir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(stateDir)) {
      const name = attachedEnvFileOf(entry.name);
      if (name !== null) names.push(name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names;
}
