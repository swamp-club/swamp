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

import { z } from "zod";
import { type SignalStart, SignalStartSchema } from "./signal_start_claim.ts";
import type { StoredWaitRecord } from "./signal_wait_records.ts";

/** apart from signal-starts/, whose names an older serve counts as items */
export const SIGNAL_START_PAYLOAD_PREFIX = "signal-start-payloads/";

export const SIGNAL_START_PAYLOAD_MAX_BYTES = 64 * 1024;

/**
 * what a signal's run needs to start again if its serve dies before the run is
 * recorded; kept in plaintext, as a held signal is, and only until then
 */
export const SignalStartPayloadSchema = z.object({
  start: SignalStartSchema,
  payload: z.record(z.string(), z.unknown()),
  /** its run was never recorded: start it again once its item is free */
  lost: z.literal(true).optional(),
});

export type SignalStartPayload = z.infer<typeof SignalStartPayloadSchema>;

export interface SignalStartPayloadAddress {
  readonly workflowId: string;
  readonly runId: string;
}

export function signalStartPayloadAddressOf(
  record: SignalStartPayload,
): SignalStartPayloadAddress {
  return { workflowId: record.start.workflowId, runId: record.start.runId };
}

function isSinglePathSegment(id: string): boolean {
  return id.length > 0 && !/[\\/]/.test(id) && id !== "." && id !== "..";
}

export function signalStartPayloadWorkflowPrefix(workflowId: string): string {
  if (!isSinglePathSegment(workflowId)) {
    throw new Error(
      `Not a workflow id a signal start can be kept under: ${workflowId}`,
    );
  }
  return `${SIGNAL_START_PAYLOAD_PREFIX}${workflowId}/`;
}

export function signalStartPayloadKey(at: SignalStartPayloadAddress): string {
  if (!isSinglePathSegment(at.runId)) {
    throw new Error(`Not a run id: ${at.runId}`);
  }
  return `${signalStartPayloadWorkflowPrefix(at.workflowId)}${at.runId}`;
}

export function signalStartPayloadAddressFromKey(
  storeKey: string,
): SignalStartPayloadAddress | undefined {
  if (!storeKey.startsWith(SIGNAL_START_PAYLOAD_PREFIX)) return undefined;
  const segments = storeKey.slice(SIGNAL_START_PAYLOAD_PREFIX.length)
    .split("/");
  if (segments.length !== 2 || !segments.every(isSinglePathSegment)) {
    return undefined;
  }
  return { workflowId: segments[0], runId: segments[1] };
}

export function encodeSignalStartPayload(
  record: SignalStartPayload,
): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(record));
}

/**
 * a record that is too large, unparseable, at another address, or whose payload
 * parsing altered (e.g. a dropped __proto__ key) is unreadable, never absent
 */
export function decodeSignalStartPayload(
  bytes: Uint8Array | null,
  expected: SignalStartPayloadAddress,
): StoredWaitRecord<SignalStartPayload> {
  if (bytes === null) return { kind: "absent" };
  if (bytes.byteLength > SIGNAL_START_PAYLOAD_MAX_BYTES) {
    return { kind: "unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = SignalStartPayloadSchema.safeParse(raw);
  if (!parsed.success) return { kind: "unreadable" };
  const record = parsed.data;
  if (
    record.start.workflowId !== expected.workflowId ||
    record.start.runId !== expected.runId ||
    JSON.stringify((raw as { payload: unknown }).payload) !==
      JSON.stringify(record.payload)
  ) return { kind: "unreadable" };
  return { kind: "found", record };
}

export interface SignalStartPayloads {
  /**
   * replaces the run's earlier record; every writer stores the same payload, so
   * a race changes only the start and the lost mark
   */
  saveSignalStartPayload(record: SignalStartPayload): Promise<void>;

  findSignalStartPayload(
    at: SignalStartPayloadAddress,
  ): Promise<StoredWaitRecord<SignalStartPayload>>;

  /** read from names alone */
  listSignalStartPayloads(): Promise<SignalStartPayloadAddress[]>;

  removeSignalStartPayload(at: SignalStartPayloadAddress): Promise<void>;
}

/** false when the payload was not kept, so the run cannot be started again */
export async function markSignalStartLost(
  store: Pick<
    SignalStartPayloads,
    "findSignalStartPayload" | "saveSignalStartPayload"
  >,
  start: SignalStart,
): Promise<boolean> {
  const kept = await store.findSignalStartPayload(start);
  if (kept.kind !== "found") return false;
  await store.saveSignalStartPayload({ ...kept.record, start, lost: true });
  return true;
}
