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

import type { HostVerdict } from "./attached_start.ts";

/** how long a launcher waits for the host it started to listen */
export const DETACHED_START_WAIT_MS = 30_000;

export interface LaunchWaitInput {
  /** hostVerdict of this poll, with .host-lock already probed when it asked */
  /** a launch wait never asks for a restart, so it is never given one */
  readonly host: Exclude<HostVerdict, { kind: "probe-lock" | "restart" }>;
  readonly launchedExited: boolean;
  /** since the launcher started the process */
  readonly elapsedMs: number;
}

export type LaunchWaitVerdict =
  | { readonly kind: "attach"; readonly address: string }
  | { readonly kind: "wait" }
  | { readonly kind: "fail"; readonly why: "exited" | "timeout" }
  | Extract<HostVerdict, { kind: "refuse" }>;

/**
 * every refusal exits 1, so a host that lost .host-lock is told from a crash
 * by what the state folder shows, never by its exit code
 */
export function launchWaitVerdict(input: LaunchWaitInput): LaunchWaitVerdict {
  const { host } = input;
  if (host.kind === "attach") return { kind: "attach", address: host.address };
  if (host.kind === "refuse") return host;
  if (input.elapsedMs >= DETACHED_START_WAIT_MS) {
    return { kind: "fail", why: "timeout" };
  }
  // a held lock or a starting record is a host on its way, whoever started it
  if (host.kind === "wait" && host.why !== "restarting") {
    return { kind: "wait" };
  }
  return input.launchedExited
    ? { kind: "fail", why: "exited" }
    : { kind: "wait" };
}
