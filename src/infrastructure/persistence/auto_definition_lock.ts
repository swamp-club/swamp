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

import { FileLock } from "./file_lock.ts";

/**
 * flattens '/' from scoped names so the lock path gets no intermediate
 * directories
 */
export function autoDefinitionLockKey(name: string): string {
  const sanitized = name.replace(/\//g, "--");
  return `.auto-definition-create/${sanitized}.lock`;
}

/**
 * short initial interval: the lock guards only a re-check and a save, so the
 * FileLock default made race losers sleep through a release that came
 * milliseconds later; matches the per-model lock interval
 */
export const AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS = 25;

export function createAutoDefinitionLock(
  lockDir: string,
  name: string,
): FileLock {
  return new FileLock(lockDir, {
    lockKey: autoDefinitionLockKey(name),
    diagnosticKind: "auto_definition",
    ttlMs: 5_000,
    maxWaitMs: 10_000,
    retryIntervalMs: AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS,
  });
}
