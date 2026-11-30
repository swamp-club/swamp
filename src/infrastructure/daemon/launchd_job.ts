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

import { UserError } from "../../domain/errors.ts";
import { getSwampLogger } from "../logging/logger.ts";

const logger = getSwampLogger(["daemon", "launchd"]);

/** launchd cuts a larger ExitTimeOut to this, and kills at once on 0. */
export const LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS = 60;

const STOP_WAIT_SECONDS = LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS + 10;
const STOP_POLL_INTERVAL_MS = 250;
const STOP_POLL_ATTEMPTS = STOP_WAIT_SECONDS * 1000 / STOP_POLL_INTERVAL_MS;
// an idle daemon is gone before this, so only a drain is announced
const STOP_NOTICE_ATTEMPT = 3_000 / STOP_POLL_INTERVAL_MS;

// only a refusal is final; other bootout failures leave the job going or gone
const EPERM = 1;

export interface StopLoadedJobOptions {
  readonly pollIntervalMs?: number;
}

async function launchctl(
  args: string[],
): Promise<{ success: boolean; code: number; stderr: string }> {
  const result = await new Deno.Command("launchctl", {
    args,
    stdout: "null",
    stderr: "piped",
  }).output();
  return {
    success: result.success,
    code: result.code,
    stderr: new TextDecoder().decode(result.stderr).trim(),
  };
}

// bootout returns while the job drains, and bootstrap fails until it is gone
export async function stopLoadedJob(
  target: string,
  options: StopLoadedJobOptions = {},
): Promise<void> {
  const isLoaded = async () => (await launchctl(["print", target])).success;
  if (!await isLoaded()) return;

  const bootout = await launchctl(["bootout", target]);
  if (bootout.code === EPERM) {
    throw new UserError(
      `Not permitted to stop the running daemon (${target})` +
        (bootout.stderr ? `: ${bootout.stderr}` : "") +
        (target.startsWith("system/")
          ? "\nRun the enable command with sudo."
          : ""),
    );
  }
  const pollIntervalMs = options.pollIntervalMs ?? STOP_POLL_INTERVAL_MS;
  for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS; attempt++) {
    if (!await isLoaded()) return;
    if (attempt === STOP_NOTICE_ATTEMPT) {
      logger.info(
        "Waiting up to {seconds} s for the running daemon to stop",
        { seconds: STOP_WAIT_SECONDS },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  throw new UserError(
    `The running daemon (${target}) did not stop within ${STOP_WAIT_SECONDS} s, so the new one was not started.` +
      (bootout.stderr ? `\nlaunchctl bootout: ${bootout.stderr}` : "") +
      "\nRun the enable command again once it has stopped.",
  );
}

export async function bootstrapJob(
  domain: string,
  plistPath: string,
): Promise<void> {
  const result = await launchctl(["bootstrap", domain, plistPath]);
  if (result.success) return;
  throw new UserError(
    `launchctl bootstrap failed with exit code ${result.code}` +
      (result.stderr ? `: ${result.stderr}` : ""),
  );
}
