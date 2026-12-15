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

import {
  ATTACHED_START_CAPABILITY,
  type HostRecordFields,
  type HostRecordLiveness,
} from "./host_record.ts";
import type {
  HostedWorkspace,
  HostedWorkspaceWanted,
} from "./hosted_workspace.ts";
import type { ObservedServeState } from "./managed_serve.ts";
import { HOST_LOSS_WAIT_MS } from "./host_loss.ts";
import { isNewerCalVer } from "../update/calver.ts";

/** what the host last wrote of a workspace, as an attached start reads it */
export interface ObservedWorkspace {
  readonly state: ObservedServeState;
  readonly wanted: HostedWorkspaceWanted;
  readonly reason: string | null;
  readonly updatedAt: string;
}

export type HostRecordView =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | {
    readonly kind: "found";
    readonly record: HostRecordFields;
    readonly liveness: HostRecordLiveness;
    /** the record file's mtime in ms, where it could be read */
    readonly writtenAt?: number;
  };

export interface HostVerdictInput {
  readonly record: HostRecordView;
  /** whether .host-lock was held when no live record was found; undefined when not probed */
  readonly hostLockHeld?: boolean;
  /** the wait for a starting host, or for a record behind a held lock, is over */
  readonly waitedEnough: boolean;
  readonly version: string;
  /** nothing would reap a detached host started by an init process */
  readonly pidOne?: boolean;
  /** an update replaced the live host's binary, so it can start no workspace */
  readonly hostReplaced?: boolean;
  /** the shell signs in with SWAMP_API_KEY, which a detached host is never given */
  readonly bareApiKey?: boolean;
  /** how long a stopped or stale record with reason restart has been seen; unset is just now */
  readonly restartSeenForMs?: number;
  /** no wanted file but host-root's reads active; unset never restarts the host */
  readonly upgradeIdle?: boolean;
}

export type HostVerdict =
  | {
    readonly kind: "attach";
    readonly address: string;
    /** the host's version when it differs from this swamp's */
    readonly otherVersion: string | null;
  }
  /** probe .host-lock and read again */
  | { readonly kind: "probe-lock" }
  | { readonly kind: "start" }
  | {
    readonly kind: "wait";
    readonly why: "starting" | "no-record-yet" | "restarting";
  }
  /** stop the older host with reason restart and start one of this version */
  | { readonly kind: "restart"; readonly hostVersion: string }
  | {
    readonly kind: "refuse";
    readonly why:
      | "pid-one"
      | "api-key"
      | "replaced"
      | "old"
      | "stopping"
      | "still-starting"
      | "unreadable";
    readonly detail: string | null;
  };

/** what an attach does with the host it finds */
export function hostVerdict(input: HostVerdictInput): HostVerdict {
  const { record } = input;
  if (record.kind === "unreadable") {
    return { kind: "refuse", why: "unreadable", detail: record.reason };
  }
  if (record.kind === "found" && record.liveness === "live") {
    const fields = record.record;
    if (fields.state === "stopping") {
      return fields.stopReason === "restart"
        ? { kind: "wait", why: "restarting" }
        : { kind: "refuse", why: "stopping", detail: null };
    }
    // a host from before the capability reads a start field as unreadable
    if (!fields.capabilities.includes(ATTACHED_START_CAPABILITY)) {
      return { kind: "refuse", why: "old", detail: fields.version };
    }
    // before the replaced refusal: an update leaves the old host both replaced and older
    if (
      // a bare key could start no host to replace it
      input.upgradeIdle === true && input.bareApiKey !== true &&
      fields.state === "listening" &&
      fields.startedBy === "detached" &&
      isNewerCalVer(input.version, fields.version)
    ) {
      return { kind: "restart", hostVersion: fields.version };
    }
    if (input.hostReplaced === true) {
      return { kind: "refuse", why: "replaced", detail: String(fields.pid) };
    }
    if (fields.state === "starting") {
      return input.waitedEnough
        ? { kind: "refuse", why: "still-starting", detail: null }
        : { kind: "wait", why: "starting" };
    }
    return {
      kind: "attach",
      address: fields.address,
      otherVersion: fields.version === input.version ? null : fields.version,
    };
  }
  // whoever restarts it starts the next host; starting another would race it
  if (
    record.kind === "found" && record.record.stopReason === "restart" &&
    (input.restartSeenForMs ?? 0) < HOST_LOSS_WAIT_MS
  ) {
    return { kind: "wait", why: "restarting" };
  }
  if (input.hostLockHeld === undefined) return { kind: "probe-lock" };
  if (!input.hostLockHeld) {
    if (input.pidOne === true) {
      return { kind: "refuse", why: "pid-one", detail: null };
    }
    return input.bareApiKey === true
      ? { kind: "refuse", why: "api-key", detail: null }
      : { kind: "start" };
  }
  // a gated host writes its record once it holds the lock; an older or ungated one never does
  return input.waitedEnough
    ? { kind: "refuse", why: "old", detail: null }
    : { kind: "wait", why: "no-record-yet" };
}

export type ExistingVerdict =
  | { readonly kind: "own"; readonly takeover: boolean }
  | { readonly kind: "report" }
  | { readonly kind: "refuse-deleted" };

/** a failed workspace is not running, so it is owned, not reported; one in backoff still runs */
export function existingVerdict(
  record: HostedWorkspace | null,
  status: ObservedWorkspace | null,
): ExistingVerdict {
  if (record === null || record.wanted === "suspended") {
    return { kind: "own", takeover: false };
  }
  if (record.wanted === "deleted") return { kind: "refuse-deleted" };
  if (record.start === "attached") return { kind: "own", takeover: true };
  return status?.state === "failed"
    ? { kind: "own", takeover: false }
    : { kind: "report" };
}

export interface FollowInput {
  /** null when the wanted file is gone; undefined when it cannot be read */
  readonly record: HostedWorkspace | null | undefined;
  /** null when the host has written none; undefined when it cannot be read */
  readonly status: ObservedWorkspace | null | undefined;
  readonly hostLive: boolean;
  /** the changedAt of the record this owner wrote */
  readonly mine: string;
  /** the status said ready, wanted active, when read under the lock before the owner's write */
  readonly readyBefore: boolean;
  /** after a host was lost, a status written before the loss is the old host's */
  readonly freshAfter?: string;
}

export type FollowVerdict =
  | { readonly kind: "host-gone" }
  | {
    readonly kind: "replaced";
    readonly wanted: HostedWorkspaceWanted | null;
  }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly reason: string | null }
  | { readonly kind: "backoff"; readonly reason: string | null }
  | {
    readonly kind: "waiting";
    readonly state: ObservedServeState | null;
    readonly reason: string | null;
  };

/** the host writes a status only on a change, so one older than the owner's write is ready when readyBefore */
export function followVerdict(input: FollowInput): FollowVerdict {
  if (!input.hostLive) return { kind: "host-gone" };
  const { record, status } = input;
  if (record === null) return { kind: "replaced", wanted: null };
  // an unreadable record is an edit in progress, which the host also leaves as it is
  if (record !== undefined && !record.heldBy(input.mine)) {
    return { kind: "replaced", wanted: record.wanted };
  }
  if (status === undefined || status === null) {
    return { kind: "waiting", state: null, reason: null };
  }
  if (input.freshAfter !== undefined) {
    if (!isAtOrAfter(status.updatedAt, input.freshAfter)) {
      return { kind: "waiting", state: null, reason: null };
    }
  } else if (!isAtOrAfter(status.updatedAt, input.mine)) {
    return input.readyBefore && status.state === "ready"
      ? { kind: "ready" }
      : { kind: "waiting", state: status.state, reason: null };
  }
  if (status.wanted !== "active") {
    return { kind: "waiting", state: status.state, reason: status.reason };
  }
  switch (status.state) {
    case "ready":
      return { kind: "ready" };
    case "failed":
      return { kind: "failed", reason: status.reason };
    case "backoff":
      return { kind: "backoff", reason: status.reason };
    default:
      return { kind: "waiting", state: status.state, reason: status.reason };
  }
}

export interface StopInput {
  readonly record: HostedWorkspace | null | undefined;
  readonly status: ObservedWorkspace | null | undefined;
  readonly hostLive: boolean;
  /** the changedAt of the suspended record this owner wrote */
  readonly mine: string;
  /** the status has stayed unreadable for longer than the owner waits on it */
  readonly unreadableTooLong: boolean;
}

export type StopVerdict =
  | { readonly kind: "wait" }
  | {
    readonly kind: "done";
    readonly why: "stopped" | "replaced" | "host-gone" | "unreadable";
  };

/** the wait after Ctrl-C ends on every outcome the owner cannot change */
export function stopVerdict(input: StopInput): StopVerdict {
  if (!input.hostLive) return { kind: "done", why: "host-gone" };
  const { record, status } = input;
  if (record === null) return { kind: "done", why: "replaced" };
  if (record !== undefined && !record.heldBy(input.mine)) {
    return { kind: "done", why: "replaced" };
  }
  // the host removes a status only with the workspace
  if (status === null) return { kind: "done", why: "stopped" };
  if (status === undefined) {
    return input.unreadableTooLong
      ? { kind: "done", why: "unreadable" }
      : { kind: "wait" };
  }
  return status.state === "stopped" && status.wanted === "suspended"
    ? { kind: "done", why: "stopped" }
    : { kind: "wait" };
}

function isAtOrAfter(updatedAt: string, changedAt: string): boolean {
  const a = Date.parse(updatedAt);
  const b = Date.parse(changedAt);
  return !Number.isNaN(a) && !Number.isNaN(b) && a >= b;
}
