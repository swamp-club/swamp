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

import type { HostRecordView } from "./attached_start.ts";
import type { HostStartedBy } from "./host_record.ts";

/** how long an owner waits for a host being restarted, or one a daemon unit runs, to come back */
export const HOST_LOSS_WAIT_MS = 30_000;
/** a second death of a detached host within this window ends its owner */
export const HOST_DEATH_WINDOW_MS = 600_000;

export interface HostLossInput {
  readonly record: HostRecordView;
  /** since the record first read stopped, stale or absent in this loss; 0 while it reads live */
  readonly downForMs: number;
  /** when this owner restarted a detached host that died, in ms since the epoch */
  readonly deaths: readonly number[];
  readonly now: number;
}

export type HostLossExit =
  | "stopped"
  | "second-death"
  | "daemon"
  | "foreground"
  | "gone"
  | "unreadable";

export type HostLossVerdict =
  /** a host runs again, or is starting: attach to it as at first */
  | { readonly kind: "back" }
  | { readonly kind: "wait"; readonly why: "restart" | "daemon" }
  /** the detached host died for the first time in the window: start it again */
  | { readonly kind: "restart" }
  | {
    readonly kind: "exit";
    readonly why: HostLossExit;
    readonly detail: string | null;
  };

/** what an owner does once the host it followed is no longer live */
export function hostLossVerdict(input: HostLossInput): HostLossVerdict {
  const { record } = input;
  if (record.kind === "absent") {
    return { kind: "exit", why: "gone", detail: null };
  }
  if (record.kind === "unreadable") {
    return { kind: "exit", why: "unreadable", detail: record.reason };
  }
  const fields = record.record;
  if (record.liveness === "live") {
    if (fields.state !== "stopping") return { kind: "back" };
    // a drain takes as long as its children do; the wait starts once it ends
    return fields.stopReason === "restart"
      ? { kind: "wait", why: "restart" }
      : { kind: "exit", why: "stopped", detail: null };
  }
  if (fields.stopReason === "stop") {
    return { kind: "exit", why: "stopped", detail: null };
  }
  const waited = input.downForMs >= HOST_LOSS_WAIT_MS;
  if (fields.stopReason === "restart" && !waited) {
    return { kind: "wait", why: "restart" };
  }
  // no reason, or a restart nobody finished: the host died
  return deathVerdict(fields.startedBy, waited, input);
}

function deathVerdict(
  startedBy: HostStartedBy,
  waited: boolean,
  input: HostLossInput,
): HostLossVerdict {
  switch (startedBy) {
    case "detached":
      return input.deaths.some((at) => input.now - at < HOST_DEATH_WINDOW_MS)
        ? { kind: "exit", why: "second-death", detail: null }
        : { kind: "restart" };
    case "daemon":
      return waited
        ? { kind: "exit", why: "daemon", detail: null }
        : { kind: "wait", why: "daemon" };
    case "foreground":
      return { kind: "exit", why: "foreground", detail: null };
  }
}
