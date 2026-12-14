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
import type { HostStopReason } from "../../domain/serve/host_record.ts";
import {
  hostStopRequestText,
  parseHostStopRequest,
} from "../../domain/serve/host_stop_request.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { readCapped } from "./hosted_workspace_file_repository.ts";

export const HOST_STOP_REQUEST_FILE = "stop-requested";
export const MAX_STOP_REQUEST_BYTES = 1024;

export function hostStopRequestPath(stateDir: string): string {
  return join(stateDir, HOST_STOP_REQUEST_FILE);
}

export async function writeHostStopRequest(
  stateDir: string,
  reason: HostStopReason,
): Promise<void> {
  await atomicWriteTextFile(
    hostStopRequestPath(stateDir),
    hostStopRequestText(reason),
  );
}

/** reads and removes the request; null when there is none, and a file that cannot be read is a stop */
export async function takeHostStopRequest(
  stateDir: string,
): Promise<HostStopReason | null> {
  const path = hostStopRequestPath(stateDir);
  let text: string | null;
  try {
    const read = await readCapped(path, MAX_STOP_REQUEST_BYTES);
    text = read === "not a file" ? null : read;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    text = null;
  }
  try {
    // a link is removed itself, never its target
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return parseHostStopRequest(text);
}
