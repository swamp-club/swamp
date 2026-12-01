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

import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../domain/errors.ts";

const REACH_TIMEOUT_MS = 30_000;

/** a longer timer fires at once */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** any key does: a missing one is an answer too */
const PROBED_FILE = "config/upstream_extensions.json";

export type RemoteReach = "reached" | "cannot_be_asked";

/**
 * asks the remote for one file. Never a pull, which replaces a local edit that
 * was not published, and never the provider's verifier, which may write
 */
export async function requireReachableRemote(
  service: Pick<DatastoreSyncService, "fetchContent"> | undefined,
  namespace: string | undefined,
  timeoutMs: number = REACH_TIMEOUT_MS,
): Promise<RemoteReach> {
  if (service?.fetchContent === undefined) return "cannot_be_asked";
  const fetchContent = service.fetchContent.bind(service);
  await withinDeadline(timeoutMs, async (signal) => {
    try {
      await fetchContent(
        namespace ? `${namespace}/${PROBED_FILE}` : PROBED_FILE,
        { ...(namespace ? { namespace } : {}), signal },
      );
    } catch (error) {
      throw datastoreUnreachable(error);
    }
  });
  return "reached";
}

export function datastoreUnreachable(error: unknown): UserError {
  return new UserError(
    `The workspace keeps its definitions in its datastore, which could not be reached, so nothing was compared: ${
      error instanceof Error ? error.message : String(error)
    }`,
    "datastore_unreachable",
  );
}

/** gives up on a provider that does not look at its signal */
export async function withinDeadline<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  hint?: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const late = datastoreUnreachable(
            new Error(
              `no answer after ${timeoutMs}ms${hint ? `. ${hint}` : ""}`,
            ),
          );
          reject(late);
          controller.abort(late);
        }, Math.min(timeoutMs, MAX_TIMER_MS));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
