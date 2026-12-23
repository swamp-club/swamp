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

import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  decodeWaitOutcome,
  decodeWaitRegistration,
  encodeWaitRecord,
  type StoredWaitRecord,
  WAIT_OUTCOME_PREFIX,
  WAIT_RECORD_MAX_BYTES,
  WAIT_REGISTRATION_PREFIX,
  waitIdFromKey,
  type WaitOutcome,
  waitOutcomeKey,
  type WaitRegistration,
  waitRegistrationKey,
} from "../../domain/workflows/signal_wait_records.ts";
import type { SignalWaitStore } from "../../domain/workflows/signal_wait_store.ts";
import {
  decodeWaitKeyRecord,
  encodeWaitKeyRecord,
  type HighestKeyRecord,
  WAIT_KEY_RECORD_PREFIX,
  type WaitKeyAddress,
  waitKeyAddressFromKey,
  waitKeyAddressOf,
  waitKeyPrefix,
  type WaitKeyRecord,
  waitKeyRecordKey,
  waitKeyWorkflowPrefix,
} from "../../domain/workflows/wait_key_claim.ts";
import {
  decodePendingRecord,
  encodePendingRecord,
  type HighestPendingRecord,
  PENDING_SIGNAL_PREFIX,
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
} from "../../domain/workflows/pending_signal.ts";
import {
  type ScopedWaitKey,
  scopedWaitKey,
  scopedWaitKeyPath,
} from "../../domain/workflows/wait_scope.ts";
import {
  countOpenItems,
  decodeSignalStartRecord,
  encodeSignalStartRecord,
  type HighestSignalStartRecord,
  isReadHead,
  SIGNAL_START_PREFIX,
  type SignalStartAddress,
  signalStartAddressFromKey,
  signalStartAddressOf,
  signalStartPrefix,
  type SignalStartRecord,
  signalStartRecordKey,
  signalStartWorkflowPrefix,
} from "../../domain/workflows/signal_start_claim.ts";
import {
  decodeSignalStartPayload,
  encodeSignalStartPayload,
  SIGNAL_START_PAYLOAD_PREFIX,
  type SignalStartPayload,
  type SignalStartPayloadAddress,
  signalStartPayloadAddressFromKey,
  signalStartPayloadAddressOf,
  signalStartPayloadKey,
  signalStartPayloadWorkflowPrefix,
} from "../../domain/workflows/signal_start_payload.ts";

export type AtomicControlPlaneStore =
  & ControlPlaneStore
  & Required<Pick<ControlPlaneStore, "putIfAbsent">>;

export function isAtomicControlPlaneStore(
  store: ControlPlaneStore,
): store is AtomicControlPlaneStore {
  return typeof store.putIfAbsent === "function";
}

/**
 * How often the highest record of a key is looked for when the one a
 * listing names is gone by the time it is read.
 */
const HIGHEST_KEY_RECORD_READS = 4;

export class ControlPlaneSignalWaitStore implements SignalWaitStore {
  readonly #store: AtomicControlPlaneStore;
  pendingTaken?: PendingSignalTakenListener;

  constructor(store: AtomicControlPlaneStore) {
    this.#store = store;
  }

  async register(registration: WaitRegistration): Promise<void> {
    const bytes = encodeWaitRecord(registration);
    if (bytes.byteLength > WAIT_RECORD_MAX_BYTES) {
      throw new Error(
        `Signal wait registration is ${bytes.byteLength} bytes, over the ${WAIT_RECORD_MAX_BYTES} byte limit`,
      );
    }
    await this.#store.putIfAbsent(
      waitRegistrationKey(registration.waitId),
      bytes,
    );
  }

  async findRegistration(
    waitId: string,
  ): Promise<StoredWaitRecord<WaitRegistration>> {
    return decodeWaitRegistration(
      await this.#store.get(waitRegistrationKey(waitId)),
      waitId,
    );
  }

  async listRegistrations(): Promise<WaitRegistration[]> {
    const found: WaitRegistration[] = [];
    for (const waitId of await this.#waitIds(WAIT_REGISTRATION_PREFIX)) {
      const stored = await this.findRegistration(waitId);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  async findOutcome(waitId: string): Promise<StoredWaitRecord<WaitOutcome>> {
    return decodeWaitOutcome(
      await this.#store.get(waitOutcomeKey(waitId)),
      waitId,
    );
  }

  async listOutcomes(): Promise<WaitOutcome[]> {
    const found: WaitOutcome[] = [];
    for (const waitId of await this.#waitIds(WAIT_OUTCOME_PREFIX)) {
      const stored = await this.findOutcome(waitId);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  async settle(outcome: WaitOutcome): Promise<StoredWaitRecord<WaitOutcome>> {
    await this.#store.putIfAbsent(
      waitOutcomeKey(outcome.waitId),
      encodeWaitRecord(outcome),
    );
    // Read back whatever holds the key. The create's own answer is not
    // trusted: a retried create whose first reply was lost reports the key
    // as taken to the writer that took it.
    return await this.findOutcome(outcome.waitId);
  }

  async removeRegistration(waitId: string): Promise<void> {
    await this.#store.delete(waitRegistrationKey(waitId));
  }

  async removeOutcome(waitId: string): Promise<void> {
    await this.#store.delete(waitOutcomeKey(waitId));
  }

  async highestKeyRecord(at: ScopedWaitKey): Promise<HighestKeyRecord> {
    // The highest generation is read from the key names, so one record is
    // fetched however many runs have claimed the key.
    let generation = 0;
    for (let attempt = 0; attempt < HIGHEST_KEY_RECORD_READS; attempt++) {
      generation = 0;
      for (const storeKey of await this.#store.list(waitKeyPrefix(at))) {
        const found = waitKeyAddressFromKey(storeKey);
        // the prefix of an unscoped key also lists the key's scoped records
        if (
          found !== undefined && found.scopeHash === at.scopeHash &&
          found.generation > generation
        ) {
          generation = found.generation;
        }
      }
      if (generation === 0) return { kind: "none" };
      const stored = await this.#findKeyRecord({
        workflowId: at.workflowId,
        key: at.key,
        scopeHash: at.scopeHash,
        generation,
      });
      if (stored.kind === "found") return stored;
      if (stored.kind === "unreadable") {
        return { kind: "unreadable", generation };
      }
      // Listed and gone again: superseded and removed in between. The
      // next listing shows what superseded it.
    }
    // A listing that keeps naming a record that is not there says nothing
    // true about the key's holder.
    return { kind: "unreadable", generation };
  }

  async createKeyRecord(
    record: WaitKeyRecord,
  ): Promise<StoredWaitRecord<WaitKeyRecord>> {
    const at = waitKeyAddressOf(record);
    await this.#store.putIfAbsent(
      waitKeyRecordKey(at),
      encodeWaitKeyRecord(record),
    );
    // Read back, as `settle` does: the create's own answer is not trusted.
    return await this.#findKeyRecord(at);
  }

  async findKeyRecord(
    at: WaitKeyAddress,
  ): Promise<StoredWaitRecord<WaitKeyRecord>> {
    return await this.#findKeyRecord(at);
  }

  async listKeyRecords(): Promise<WaitKeyRecord[]> {
    const found: WaitKeyRecord[] = [];
    for (const storeKey of await this.#store.list(WAIT_KEY_RECORD_PREFIX)) {
      const at = waitKeyAddressFromKey(storeKey);
      if (at === undefined) continue;
      const stored = await this.#findKeyRecord(at);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  async listKeyScopes(workflowId: string, key: string): Promise<Set<string>> {
    const scopes = new Set<string>();
    const prefix = waitKeyPrefix(scopedWaitKey({ workflowId, key }));
    for (const storeKey of await this.#store.list(prefix)) {
      const hash = waitKeyAddressFromKey(storeKey)?.scopeHash;
      if (hash !== undefined) scopes.add(hash);
    }
    return scopes;
  }

  async removeKeyRecord(at: WaitKeyAddress): Promise<void> {
    await this.#store.delete(waitKeyRecordKey(at));
  }

  async removeKeyRecordsOfWorkflow(workflowId: string): Promise<void> {
    const prefix = waitKeyWorkflowPrefix(workflowId);
    for (const storeKey of await this.#store.list(prefix)) {
      await this.#store.delete(storeKey);
    }
  }

  async highestSignalStartRecord(
    at: ScopedWaitKey,
  ): Promise<HighestSignalStartRecord> {
    let generation = 0;
    for (let attempt = 0; attempt < HIGHEST_KEY_RECORD_READS; attempt++) {
      generation = 0;
      for (const storeKey of await this.#store.list(signalStartPrefix(at))) {
        const found = signalStartAddressFromKey(storeKey);
        // the prefix of an unscoped key also lists the key's scoped records
        if (
          found !== undefined && found.scopeHash === at.scopeHash &&
          found.generation > generation
        ) generation = found.generation;
      }
      if (generation === 0) return { kind: "none" };
      const stored = await this.findSignalStartRecord({ ...at, generation });
      if (stored.kind === "found") return stored;
      if (stored.kind === "unreadable") {
        return { kind: "unreadable", generation };
      }
    }
    return { kind: "unreadable", generation };
  }

  async createSignalStartRecord(
    record: SignalStartRecord,
  ): Promise<StoredWaitRecord<SignalStartRecord>> {
    const at = signalStartAddressOf(record);
    await this.#store.putIfAbsent(
      signalStartRecordKey(at),
      encodeSignalStartRecord(record),
    );
    // Read back, as `settle` does: the create's own answer is not trusted.
    return await this.findSignalStartRecord(at);
  }

  async findSignalStartRecord(
    at: SignalStartAddress,
  ): Promise<StoredWaitRecord<SignalStartRecord>> {
    return decodeSignalStartRecord(
      await this.#store.get(signalStartRecordKey(at)),
      at,
    );
  }

  async listSignalStartHeads(
    workflowId?: string,
    endedOf?: ReadonlySet<string>,
  ): Promise<SignalStartRecord[]> {
    const heads = new Map<string, SignalStartAddress>();
    const prefix = workflowId === undefined
      ? SIGNAL_START_PREFIX
      : signalStartWorkflowPrefix(workflowId);
    for (const storeKey of await this.#store.list(prefix)) {
      const at = signalStartAddressFromKey(storeKey);
      if (at === undefined) continue;
      const item = scopedWaitKeyPath(at);
      const head = heads.get(item);
      if (!head || head.generation < at.generation) heads.set(item, at);
    }
    const found: SignalStartRecord[] = [];
    for (const at of heads.values()) {
      if (!isReadHead(at, endedOf)) continue;
      const stored = await this.findSignalStartRecord(at);
      if (stored.kind === "found") found.push(stored.record);
    }
    return found;
  }

  async listSignalStartGenerations(at: ScopedWaitKey): Promise<number[]> {
    const generations: number[] = [];
    for (const storeKey of await this.#store.list(signalStartPrefix(at))) {
      const found = signalStartAddressFromKey(storeKey);
      if (found !== undefined && found.scopeHash === at.scopeHash) {
        generations.push(found.generation);
      }
    }
    return generations;
  }

  async removeSignalStartRecord(at: SignalStartAddress): Promise<void> {
    await this.#store.delete(signalStartRecordKey(at));
  }

  async countOpenSignalStarts(workflowId: string): Promise<number> {
    return countOpenItems(
      await this.#store.list(signalStartWorkflowPrefix(workflowId)),
    );
  }

  async removeSignalStartRecordsOfWorkflow(workflowId: string): Promise<void> {
    for (
      const prefix of [
        signalStartPayloadWorkflowPrefix(workflowId),
        signalStartWorkflowPrefix(workflowId),
      ]
    ) {
      for (const storeKey of await this.#store.list(prefix)) {
        await this.#store.delete(storeKey);
      }
    }
  }

  async saveSignalStartPayload(record: SignalStartPayload): Promise<void> {
    await this.#store.put(
      signalStartPayloadKey(signalStartPayloadAddressOf(record)),
      encodeSignalStartPayload(record),
    );
  }

  async findSignalStartPayload(
    at: SignalStartPayloadAddress,
  ): Promise<StoredWaitRecord<SignalStartPayload>> {
    return decodeSignalStartPayload(
      await this.#store.get(signalStartPayloadKey(at)),
      at,
    );
  }

  async listSignalStartPayloads(): Promise<SignalStartPayloadAddress[]> {
    const found: SignalStartPayloadAddress[] = [];
    for (const key of await this.#store.list(SIGNAL_START_PAYLOAD_PREFIX)) {
      const at = signalStartPayloadAddressFromKey(key);
      if (at !== undefined) found.push(at);
    }
    return found;
  }

  async removeSignalStartPayload(
    at: SignalStartPayloadAddress,
  ): Promise<void> {
    await this.#store.delete(signalStartPayloadKey(at));
  }

  async highestPendingRecord(at: PendingSlot): Promise<HighestPendingRecord> {
    // As for a key's highest record: read from the names, so one record is
    // fetched however many signals the slot has held.
    let number = 0;
    for (let attempt = 0; attempt < HIGHEST_KEY_RECORD_READS; attempt++) {
      number = 0;
      for (const storeKey of await this.#store.list(pendingSlotPrefix(at))) {
        const found = pendingAddressFromKey(storeKey);
        if (
          found !== undefined && found.scopeHash === at.scopeHash &&
          found.number > number
        ) {
          number = found.number;
        }
      }
      if (number === 0) return { kind: "none" };
      const stored = await this.findPendingRecord({ ...at, number });
      if (stored.kind === "found") return stored;
      if (stored.kind === "unreadable") return { kind: "unreadable", number };
      // Listed and gone again: lapsed and removed in between.
    }
    return { kind: "unreadable", number };
  }

  async createPendingRecord(
    record: PendingRecord,
  ): Promise<StoredWaitRecord<PendingRecord>> {
    const at = pendingAddressOf(record);
    await this.#store.putIfAbsent(
      pendingRecordKey(at),
      encodePendingRecord(record),
    );
    // Read back, as `settle` does: the create's own answer is not trusted.
    return await this.findPendingRecord(at);
  }

  async findPendingRecord(
    at: PendingAddress,
  ): Promise<StoredWaitRecord<PendingRecord>> {
    return decodePendingRecord(
      await this.#store.get(pendingRecordKey(at)),
      at,
    );
  }

  async listPendingAddresses(item?: ScopedWaitKey): Promise<PendingAddress[]> {
    const found: PendingAddress[] = [];
    const prefix = item === undefined
      ? PENDING_SIGNAL_PREFIX
      : pendingKeyPrefix(item);
    for (const storeKey of await this.#store.list(prefix)) {
      const at = pendingAddressFromKey(storeKey);
      // the prefix of an unscoped key also lists the key's scoped records
      if (at !== undefined && (!item || at.scopeHash === item.scopeHash)) {
        found.push(at);
      }
    }
    return found;
  }

  async listPendingScopes(
    workflowId: string,
    key: string,
  ): Promise<Set<string>> {
    const scopes = new Set<string>();
    const prefix = pendingKeyPrefix(scopedWaitKey({ workflowId, key }));
    for (const storeKey of await this.#store.list(prefix)) {
      const hash = pendingAddressFromKey(storeKey)?.scopeHash;
      if (hash !== undefined) scopes.add(hash);
    }
    return scopes;
  }

  async removePendingRecord(at: PendingAddress): Promise<void> {
    await this.#store.delete(pendingRecordKey(at));
  }

  async removePendingRecordsOfWorkflow(workflowId: string): Promise<void> {
    for (
      const storeKey of await this.#store.list(
        pendingWorkflowPrefix(workflowId),
      )
    ) {
      await this.#store.delete(storeKey);
    }
  }

  async #findKeyRecord(
    at: WaitKeyAddress,
  ): Promise<StoredWaitRecord<WaitKeyRecord>> {
    return decodeWaitKeyRecord(
      await this.#store.get(waitKeyRecordKey(at)),
      at,
    );
  }

  async #waitIds(prefix: string): Promise<string[]> {
    const ids: string[] = [];
    for (const key of await this.#store.list(prefix)) {
      const waitId = waitIdFromKey(key);
      if (waitId !== undefined) ids.push(waitId);
    }
    return ids;
  }
}
