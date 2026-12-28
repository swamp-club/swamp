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
  decodeWaitOutcome,
  decodeWaitRegistration,
  encodeWaitRecord,
  type StoredWaitRecord,
  type WaitOutcome,
  type WaitRegistration,
} from "./signal_wait_records.ts";
import type {
  SignalWaitStore,
  SignalWaitSupport,
} from "./signal_wait_store.ts";
import {
  decodeWaitKeyRecord,
  encodeWaitKeyRecord,
  type HighestKeyRecord,
  type WaitKeyAddress,
  waitKeyAddressFromKey,
  waitKeyAddressOf,
  waitKeyPrefix,
  type WaitKeyRecord,
  waitKeyRecordKey,
  waitKeyWorkflowPrefix,
} from "./wait_key_claim.ts";
import {
  decodePendingRecord,
  encodePendingRecord,
  type HighestPendingRecord,
  type PendingAddress,
  pendingAddressFromKey,
  pendingAddressOf,
  pendingKeyPrefix,
  type PendingRecord,
  pendingRecordKey,
  type PendingSignalTakenListener,
  type PendingSlot,
  pendingSlotPrefix,
  pendingWorkflowPrefix,
} from "./pending_signal.ts";
import { type ScopedWaitKey, scopedWaitKey } from "./wait_scope.ts";
import {
  decodeSignalStartRecord,
  encodeSignalStartRecord,
  signalOpenAddressFromKey,
  signalOpenKey,
  signalOpenWorkflowPrefix,
  type SignalStartAddress,
  signalStartAddressFromKey,
  signalStartAddressOf,
  type SignalStartItem,
  signalStartItems,
  signalStartPrefix,
  type SignalStartRecord,
  signalStartRecordKey,
  signalStartWorkflowPrefix,
} from "./signal_start_claim.ts";
import {
  decodeSignalStartPayload,
  encodeSignalStartPayload,
  type SignalStartPayload,
  type SignalStartPayloadAddress,
  signalStartPayloadAddressFromKey,
  signalStartPayloadAddressOf,
  signalStartPayloadKey,
  signalStartPayloadWorkflowPrefix,
} from "./signal_start_payload.ts";

export class InMemorySignalWaitStore implements SignalWaitStore {
  readonly registrations = new Map<string, Uint8Array>();
  readonly outcomes = new Map<string, Uint8Array>();
  readonly keyRecords = new Map<string, Uint8Array>();
  readonly pendingRecords = new Map<string, Uint8Array>();
  readonly signalStartRecords = new Map<string, Uint8Array>();
  readonly signalStartPayloads = new Map<string, Uint8Array>();
  readonly signalStartFloors = new Map<string, Set<number>>();
  readonly openSignalStarts = new Set<string>();
  pendingTaken?: PendingSignalTakenListener;

  register(registration: WaitRegistration): Promise<void> {
    if (!this.registrations.has(registration.waitId)) {
      this.registrations.set(
        registration.waitId,
        encodeWaitRecord(registration),
      );
    }
    return Promise.resolve();
  }

  findRegistration(
    waitId: string,
  ): Promise<StoredWaitRecord<WaitRegistration>> {
    return Promise.resolve(
      decodeWaitRegistration(this.registrations.get(waitId) ?? null, waitId),
    );
  }

  async listRegistrations(): Promise<WaitRegistration[]> {
    const found: WaitRegistration[] = [];
    for (const waitId of [...this.registrations.keys()]) {
      const stored = await this.findRegistration(waitId);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  findOutcome(waitId: string): Promise<StoredWaitRecord<WaitOutcome>> {
    return Promise.resolve(
      decodeWaitOutcome(this.outcomes.get(waitId) ?? null, waitId),
    );
  }

  async listOutcomes(): Promise<WaitOutcome[]> {
    const found: WaitOutcome[] = [];
    for (const waitId of [...this.outcomes.keys()]) {
      const stored = await this.findOutcome(waitId);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  settle(outcome: WaitOutcome): Promise<StoredWaitRecord<WaitOutcome>> {
    if (!this.outcomes.has(outcome.waitId)) {
      this.outcomes.set(outcome.waitId, encodeWaitRecord(outcome));
    }
    return this.findOutcome(outcome.waitId);
  }

  removeRegistration(waitId: string): Promise<void> {
    this.registrations.delete(waitId);
    return Promise.resolve();
  }

  removeOutcome(waitId: string): Promise<void> {
    this.outcomes.delete(waitId);
    return Promise.resolve();
  }

  createSignalStartRecord(
    record: SignalStartRecord,
  ): Promise<StoredWaitRecord<SignalStartRecord>> {
    const at = signalStartAddressOf(record);
    const storeKey = signalStartRecordKey(at);
    if (!this.signalStartRecords.has(storeKey)) {
      this.signalStartRecords.set(storeKey, encodeSignalStartRecord(record));
    }
    return Promise.resolve(this.#findSignalStartRecord(at));
  }

  findSignalStartRecord(
    at: SignalStartAddress,
  ): Promise<StoredWaitRecord<SignalStartRecord>> {
    return Promise.resolve(this.#findSignalStartRecord(at));
  }

  listSignalStartItems(workflowId?: string): Promise<SignalStartItem[]> {
    const prefix = workflowId === undefined
      ? ""
      : signalStartWorkflowPrefix(workflowId);
    return Promise.resolve(signalStartItems(
      [...this.signalStartRecords.keys()].filter((key) =>
        key.startsWith(prefix)
      ),
    ));
  }

  listSignalStartGenerations(at: ScopedWaitKey): Promise<number[]> {
    const prefix = signalStartPrefix(at);
    const generations: number[] = [];
    for (const storeKey of this.signalStartRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const found = signalStartAddressFromKey(storeKey);
      if (found !== undefined && found.scopeHash === at.scopeHash) {
        generations.push(found.generation);
      }
    }
    return Promise.resolve(generations);
  }

  removeSignalStartRecord(at: SignalStartAddress): Promise<void> {
    this.signalStartRecords.delete(signalStartRecordKey(at));
    return Promise.resolve();
  }

  countOpenSignalStarts(workflowId: string): Promise<number> {
    const prefix = signalOpenWorkflowPrefix(workflowId);
    return Promise.resolve(
      [...this.openSignalStarts].filter((key) => key.startsWith(prefix)).length,
    );
  }

  listOpenSignalStarts(): Promise<SignalStartAddress[]> {
    return Promise.resolve(
      [...this.openSignalStarts].map(signalOpenAddressFromKey)
        .filter((at) => at !== undefined),
    );
  }

  markSignalStartOpen(at: SignalStartAddress): Promise<void> {
    this.openSignalStarts.add(signalOpenKey(at));
    return Promise.resolve();
  }

  unmarkSignalStartOpen(at: SignalStartAddress): Promise<void> {
    this.openSignalStarts.delete(signalOpenKey(at));
    return Promise.resolve();
  }

  listSignalStartFloors(workflowId: string): Promise<number[]> {
    return Promise.resolve([...this.signalStartFloors.get(workflowId) ?? []]);
  }

  createSignalStartFloor(workflowId: string, floor: number): Promise<void> {
    const floors = this.signalStartFloors.get(workflowId) ?? new Set();
    this.signalStartFloors.set(workflowId, floors.add(floor));
    return Promise.resolve();
  }

  removeSignalStartFloor(workflowId: string, floor: number): Promise<void> {
    this.signalStartFloors.get(workflowId)?.delete(floor);
    return Promise.resolve();
  }

  removeSignalStartRecordsOfWorkflow(workflowId: string): Promise<void> {
    const prefix = signalStartWorkflowPrefix(workflowId);
    for (const storeKey of [...this.signalStartRecords.keys()]) {
      if (storeKey.startsWith(prefix)) this.signalStartRecords.delete(storeKey);
    }
    const payloads = signalStartPayloadWorkflowPrefix(workflowId);
    for (const storeKey of [...this.signalStartPayloads.keys()]) {
      if (storeKey.startsWith(payloads)) {
        this.signalStartPayloads.delete(storeKey);
      }
    }
    const openPrefix = signalOpenWorkflowPrefix(workflowId);
    for (const storeKey of [...this.openSignalStarts]) {
      if (storeKey.startsWith(openPrefix)) {
        this.openSignalStarts.delete(storeKey);
      }
    }
    this.signalStartFloors.delete(workflowId);
    return Promise.resolve();
  }

  saveSignalStartPayload(record: SignalStartPayload): Promise<void> {
    this.signalStartPayloads.set(
      signalStartPayloadKey(signalStartPayloadAddressOf(record)),
      encodeSignalStartPayload(record),
    );
    return Promise.resolve();
  }

  findSignalStartPayload(
    at: SignalStartPayloadAddress,
  ): Promise<StoredWaitRecord<SignalStartPayload>> {
    return Promise.resolve(
      decodeSignalStartPayload(
        this.signalStartPayloads.get(signalStartPayloadKey(at)) ?? null,
        at,
      ),
    );
  }

  listSignalStartPayloads(): Promise<SignalStartPayloadAddress[]> {
    return Promise.resolve(
      [...this.signalStartPayloads.keys()].flatMap((key) =>
        signalStartPayloadAddressFromKey(key) ?? []
      ),
    );
  }

  removeSignalStartPayload(at: SignalStartPayloadAddress): Promise<void> {
    this.signalStartPayloads.delete(signalStartPayloadKey(at));
    return Promise.resolve();
  }

  #findSignalStartRecord(
    at: SignalStartAddress,
  ): StoredWaitRecord<SignalStartRecord> {
    return decodeSignalStartRecord(
      this.signalStartRecords.get(signalStartRecordKey(at)) ?? null,
      at,
    );
  }

  highestKeyRecord(at: ScopedWaitKey): Promise<HighestKeyRecord> {
    const prefix = waitKeyPrefix(at);
    let generation = 0;
    for (const storeKey of this.keyRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const found = waitKeyAddressFromKey(storeKey);
      if (
        found !== undefined && found.scopeHash === at.scopeHash &&
        found.generation > generation
      ) {
        generation = found.generation;
      }
    }
    if (generation === 0) return Promise.resolve({ kind: "none" });
    const stored = this.#findKeyRecord({
      workflowId: at.workflowId,
      key: at.key,
      scopeHash: at.scopeHash,
      generation,
    });
    return Promise.resolve(
      stored.kind === "found" ? stored : { kind: "unreadable", generation },
    );
  }

  createKeyRecord(
    record: WaitKeyRecord,
  ): Promise<StoredWaitRecord<WaitKeyRecord>> {
    const at = waitKeyAddressOf(record);
    const storeKey = waitKeyRecordKey(at);
    if (!this.keyRecords.has(storeKey)) {
      this.keyRecords.set(storeKey, encodeWaitKeyRecord(record));
    }
    return Promise.resolve(this.#findKeyRecord(at));
  }

  findKeyRecord(at: WaitKeyAddress): Promise<StoredWaitRecord<WaitKeyRecord>> {
    return Promise.resolve(this.#findKeyRecord(at));
  }

  listKeyRecords(): Promise<WaitKeyRecord[]> {
    const found: WaitKeyRecord[] = [];
    for (const storeKey of [...this.keyRecords.keys()]) {
      const at = waitKeyAddressFromKey(storeKey);
      if (at === undefined) continue;
      const stored = this.#findKeyRecord(at);
      if (stored.kind === "found") found.push(stored.record);
    }
    return Promise.resolve(found);
  }

  listKeyScopes(workflowId: string, key: string): Promise<Set<string>> {
    const prefix = waitKeyPrefix(scopedWaitKey({ workflowId, key }));
    const scopes = new Set<string>();
    for (const storeKey of this.keyRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const hash = waitKeyAddressFromKey(storeKey)?.scopeHash;
      if (hash !== undefined) scopes.add(hash);
    }
    return Promise.resolve(scopes);
  }

  removeKeyRecord(at: WaitKeyAddress): Promise<void> {
    this.keyRecords.delete(waitKeyRecordKey(at));
    return Promise.resolve();
  }

  removeKeyRecordsOfWorkflow(workflowId: string): Promise<void> {
    const prefix = waitKeyWorkflowPrefix(workflowId);
    for (const storeKey of [...this.keyRecords.keys()]) {
      if (storeKey.startsWith(prefix)) this.keyRecords.delete(storeKey);
    }
    return Promise.resolve();
  }

  highestPendingRecord(at: PendingSlot): Promise<HighestPendingRecord> {
    const prefix = pendingSlotPrefix(at);
    let number = 0;
    for (const storeKey of this.pendingRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const found = pendingAddressFromKey(storeKey);
      if (
        found !== undefined && found.scopeHash === at.scopeHash &&
        found.number > number
      ) number = found.number;
    }
    if (number === 0) return Promise.resolve({ kind: "none" });
    const stored = this.#findPendingRecord({ ...at, number });
    return Promise.resolve(
      stored.kind === "found" ? stored : { kind: "unreadable", number },
    );
  }

  createPendingRecord(
    record: PendingRecord,
  ): Promise<StoredWaitRecord<PendingRecord>> {
    const at = pendingAddressOf(record);
    const storeKey = pendingRecordKey(at);
    if (!this.pendingRecords.has(storeKey)) {
      this.pendingRecords.set(storeKey, encodePendingRecord(record));
    }
    return Promise.resolve(this.#findPendingRecord(at));
  }

  findPendingRecord(
    at: PendingAddress,
  ): Promise<StoredWaitRecord<PendingRecord>> {
    return Promise.resolve(this.#findPendingRecord(at));
  }

  listPendingAddresses(item?: ScopedWaitKey): Promise<PendingAddress[]> {
    const found: PendingAddress[] = [];
    const prefix = item === undefined ? "" : pendingKeyPrefix(item);
    for (const storeKey of this.pendingRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const at = pendingAddressFromKey(storeKey);
      if (at !== undefined && (!item || at.scopeHash === item.scopeHash)) {
        found.push(at);
      }
    }
    return Promise.resolve(found);
  }

  listPendingScopes(workflowId: string, key: string): Promise<Set<string>> {
    const prefix = pendingKeyPrefix(scopedWaitKey({ workflowId, key }));
    const scopes = new Set<string>();
    for (const storeKey of this.pendingRecords.keys()) {
      if (!storeKey.startsWith(prefix)) continue;
      const hash = pendingAddressFromKey(storeKey)?.scopeHash;
      if (hash !== undefined) scopes.add(hash);
    }
    return Promise.resolve(scopes);
  }

  removePendingRecord(at: PendingAddress): Promise<void> {
    this.pendingRecords.delete(pendingRecordKey(at));
    return Promise.resolve();
  }

  removePendingRecordsOfWorkflow(workflowId: string): Promise<void> {
    const prefix = pendingWorkflowPrefix(workflowId);
    for (const storeKey of [...this.pendingRecords.keys()]) {
      if (storeKey.startsWith(prefix)) this.pendingRecords.delete(storeKey);
    }
    return Promise.resolve();
  }

  #findPendingRecord(at: PendingAddress): StoredWaitRecord<PendingRecord> {
    return decodePendingRecord(
      this.pendingRecords.get(pendingRecordKey(at)) ?? null,
      at,
    );
  }

  #findKeyRecord(at: WaitKeyAddress): StoredWaitRecord<WaitKeyRecord> {
    return decodeWaitKeyRecord(
      this.keyRecords.get(waitKeyRecordKey(at)) ?? null,
      at,
    );
  }
}

export function inMemorySignalWaits(): {
  supported: true;
  store: InMemorySignalWaitStore;
} & SignalWaitSupport {
  return { supported: true, store: new InMemorySignalWaitStore() };
}

export function acceptedOutcomeFor(
  wait: { id: string; deadline: Date },
  payload: Record<string, unknown>,
  options: { at?: Date; submittedBy?: string; runId?: string } = {},
): Extract<WaitOutcome, { kind: "accepted" }> {
  const at = (options.at ?? new Date()).toISOString();
  return {
    kind: "accepted",
    waitId: wait.id,
    workflowId: "wf-test",
    runId: options.runId ?? "00000000-0000-4000-8000-000000000001",
    deadline: wait.deadline.toISOString(),
    settledAt: at,
    receipt: {
      id: crypto.randomUUID(),
      waitId: wait.id,
      receivedAt: at,
      submittedBy: options.submittedBy ?? "ada",
    },
    payload,
  };
}

export function unsignalledOutcomeFor(
  wait: { id: string; deadline: Date },
  kind: "timed_out" | "cancelled",
  options: { runId?: string } = {},
): WaitOutcome {
  return {
    kind,
    waitId: wait.id,
    workflowId: "wf-test",
    runId: options.runId ?? "00000000-0000-4000-8000-000000000001",
    deadline: wait.deadline.toISOString(),
    settledAt: new Date(wait.deadline.getTime() + 1).toISOString(),
  };
}
