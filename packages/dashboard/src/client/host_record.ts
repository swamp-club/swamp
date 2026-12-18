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

export type HostStartedBy = "detached" | "daemon" | "foreground";
export type HostState = "starting" | "listening" | "stopping" | "stopped";

export type HostRecordView =
  | {
    readonly kind: "found";
    readonly address: string;
    readonly version: string;
    readonly startedBy: HostStartedBy;
    readonly state: HostState;
    readonly live: boolean;
    readonly uptimeMs: number | null;
    /** null when the root sent none */
    readonly capabilities: readonly string[] | null;
  }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

const STARTED_BY: readonly HostStartedBy[] = [
  "detached",
  "daemon",
  "foreground",
];
const STATES: readonly HostState[] = [
  "starting",
  "listening",
  "stopping",
  "stopped",
];
// longer than any address or version a host writes
const MAX_ADDRESS_LENGTH = 2048;
const MAX_VERSION_LENGTH = 128;
// the root filters by this rule too; the page does not rely on it
const CAPABILITY_TOKEN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CAPABILITIES = 16;

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() !== "" &&
      value.length <= max
    ? value
    : undefined;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return allowed.find((entry) => entry === value);
}

function capabilitiesFrom(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((name): name is string =>
    typeof name === "string" && CAPABILITY_TOKEN.test(name)
  ).slice(0, MAX_CAPABILITIES);
}

/** null for a malformed or unknown reply */
export function hostRecordFrom(reply: unknown): HostRecordView | null {
  if (typeof reply !== "object" || reply === null) return null;
  const record = reply as Record<string, unknown>;
  if (record.kind === "absent") return { kind: "absent" };
  if (record.kind === "unreadable") return { kind: "unreadable" };
  if (record.kind !== "found") return null;
  const address = text(record.address, MAX_ADDRESS_LENGTH);
  const version = text(record.version, MAX_VERSION_LENGTH);
  const startedBy = oneOf(record.startedBy, STARTED_BY);
  const state = oneOf(record.state, STATES);
  const uptimeMs = record.uptimeMs;
  const uptimeOk = uptimeMs === null ||
    (typeof uptimeMs === "number" && Number.isFinite(uptimeMs) &&
      uptimeMs >= 0);
  if (
    address === undefined || version === undefined ||
    startedBy === undefined || state === undefined ||
    typeof record.live !== "boolean" || !uptimeOk
  ) {
    return null;
  }
  return {
    kind: "found",
    address,
    version,
    startedBy,
    state,
    live: record.live,
    uptimeMs: uptimeMs as number | null,
    // a bad list hides only itself, not the record
    capabilities: capabilitiesFrom(record.capabilities),
  };
}

export function hostRecordOfPayload(payload: unknown): HostRecordView | null {
  if (typeof payload !== "object" || payload === null) return null;
  return hostRecordFrom((payload as Record<string, unknown>).data);
}
