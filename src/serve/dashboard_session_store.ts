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
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { generateOpaqueToken } from "../domain/remote/session_credential.ts";

const SESSION_KEY_PREFIX = "dashboard-sessions/";
const TOKEN_INDEX_PREFIX = `${SESSION_KEY_PREFIX}by-token/`;
const SLOT_KEY_PREFIX = `${SESSION_KEY_PREFIX}slots/`;
const SEEN_KEY_PREFIX = `${SESSION_KEY_PREFIX}seen/`;
const SESSION_ID_PATTERN = /^[a-f0-9]{64}$/;
const MAX_SLOT_PROBES = 64;

export const DASHBOARD_SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
export const DASHBOARD_SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_DASHBOARD_SESSIONS = 10_000;
export const MAX_DASHBOARD_SESSIONS_PER_TOKEN = 100;

const DashboardSessionSchema = z.object({
  id: z.string().regex(SESSION_ID_PATTERN),
  tokenName: z.string().min(1),
  tokenCreatedAt: z.string().datetime(),
  origin: z.string().url(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  // fixed at creation so every replica agrees whatever its own setting
  idleMs: z.number().int().positive().optional(),
});

const DashboardSessionTokenIndexSchema = z.object({
  slot: z.number().int().nonnegative(),
});

const DashboardSessionSlotSchema = z.object({
  id: z.string().regex(SESSION_ID_PATTERN),
  expiresAt: z.string().datetime(),
});

const DashboardSessionSeenSchema = z.object({
  lastSeenAt: z.string().datetime(),
});

/**
 * holds a server-token reference and mint identity, never the bearer secret;
 * the server-token aggregate stays the authority for principal, policy
 * snapshot, expiry and revocation. `expiresAt` is the absolute end and the
 * record is never rewritten, so deleting it ends the session for good.
 */
export type DashboardSession = z.infer<typeof DashboardSessionSchema>;

export interface DashboardSessionIdentity {
  readonly tokenName: string;
  readonly tokenCreatedAt: string;
}

export interface DashboardSessionStore {
  create(
    identity: DashboardSessionIdentity,
    origin: string,
  ): Promise<DashboardSession>;
  get(id: string): Promise<DashboardSession | null>;
  /** slides the idle end forward; never past `expiresAt` */
  touch(session: DashboardSession): Promise<void>;
  delete(id: string): Promise<void>;
}

export class DashboardSessionCapacityError extends Error {
  constructor() {
    super("Dashboard session capacity is temporarily exhausted");
    this.name = "DashboardSessionCapacityError";
  }
}

export interface ControlPlaneDashboardSessionStoreOptions {
  readonly now?: () => number;
  /** read at each create, so a reloaded setting applies to new sessions */
  readonly idleMs?: number | (() => number);
  readonly maxMs?: number;
  readonly capacity?: number;
  readonly maxSessionsPerToken?: number;
}

/**
 * backends are scoped by datastore namespace, so every serve replica for a
 * namespace resolves the same opaque cookie id
 */
export class ControlPlaneDashboardSessionStore
  implements DashboardSessionStore {
  readonly #store: ControlPlaneStore;
  readonly #now: () => number;
  readonly #idleMs: () => number;
  readonly #maxMs: number;
  readonly #capacity: number;
  readonly #maxSessionsPerToken: number;

  constructor(
    store: ControlPlaneStore,
    options?: ControlPlaneDashboardSessionStoreOptions,
  ) {
    this.#store = store;
    this.#now = options?.now ?? Date.now;
    const idleMs = options?.idleMs ?? DASHBOARD_SESSION_IDLE_MS;
    this.#idleMs = typeof idleMs === "function" ? idleMs : () => idleMs;
    this.#maxMs = options?.maxMs ?? DASHBOARD_SESSION_MAX_MS;
    this.#capacity = options?.capacity ?? MAX_DASHBOARD_SESSIONS;
    this.#maxSessionsPerToken = options?.maxSessionsPerToken ??
      MAX_DASHBOARD_SESSIONS_PER_TOKEN;
  }

  async create(
    identity: DashboardSessionIdentity,
    origin: string,
  ): Promise<DashboardSession> {
    const now = this.#now();
    const session: DashboardSession = {
      id: generateOpaqueToken(),
      tokenName: identity.tokenName,
      tokenCreatedAt: identity.tokenCreatedAt,
      origin,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.#maxMs).toISOString(),
      idleMs: this.#idleMs(),
    };
    await this.#evictOverflowForToken(identity.tokenName);
    const slot = await this.#reserveSlot(session, this.#idleEnd(session, now));
    if (slot === null) throw new DashboardSessionCapacityError();
    const data = new TextEncoder().encode(JSON.stringify(session));
    try {
      await this.#store.put(this.#key(session.id), data);
      await this.#store.put(
        this.#tokenIndexKey(session.tokenName, session.id),
        new TextEncoder().encode(JSON.stringify({ slot })),
      );
    } catch (error) {
      await this.#store.delete(this.#slotKey(slot));
      await this.#store.delete(this.#key(session.id));
      await this.#store.delete(
        this.#tokenIndexKey(session.tokenName, session.id),
      );
      throw error;
    }
    return session;
  }

  async get(id: string): Promise<DashboardSession | null> {
    if (!SESSION_ID_PATTERN.test(id)) return null;
    const key = this.#key(id);
    const raw = await this.#store.get(key);
    if (raw === null) return null;
    let session: DashboardSession;
    try {
      session = DashboardSessionSchema.parse(
        JSON.parse(new TextDecoder().decode(raw)),
      );
    } catch {
      await this.#store.delete(key);
      return null;
    }
    const now = this.#now();
    if (
      Date.parse(session.expiresAt) <= now ||
      this.#idleEnd(session, await this.#lastSeen(session.id)) <= now
    ) {
      await this.#deleteSession(session, false);
      return null;
    }
    return session;
  }

  async touch(session: DashboardSession): Promise<void> {
    const now = this.#now();
    const target = this.#idleEnd(session, now);
    const current = this.#idleEnd(session, await this.#lastSeen(session.id));
    const idleMs = session.idleMs ?? DASHBOARD_SESSION_IDLE_MS;
    if (target - current < Math.min(MAX_TOUCH_INTERVAL_MS, idleMs / 10)) {
      return;
    }
    const slot = await this.#ownedSlot(session);
    if (slot === null) return;
    // slot before seen key: a lost second write leaves the slot outliving the
    // idle end, so slot reclaim can never remove a live session
    await this.#store.put(
      this.#slotKey(slot),
      new TextEncoder().encode(JSON.stringify({
        id: session.id,
        expiresAt: new Date(target).toISOString(),
      })),
    );
    await this.#store.put(
      this.#seenKey(session.id),
      new TextEncoder().encode(
        JSON.stringify({ lastSeenAt: new Date(now).toISOString() }),
      ),
    );
    // a delete that raced this touch leaves keys that grant nothing; drop them
    if (await this.#store.get(this.#key(session.id)) === null) {
      await this.#store.delete(this.#seenKey(session.id));
    }
  }

  async delete(id: string): Promise<void> {
    if (!SESSION_ID_PATTERN.test(id)) return;
    const raw = await this.#store.get(this.#key(id));
    if (raw === null) return;
    try {
      const session = DashboardSessionSchema.parse(
        JSON.parse(new TextDecoder().decode(raw)),
      );
      await this.#deleteSession(
        session,
        Date.parse(session.expiresAt) > this.#now(),
      );
    } catch {
      await this.#store.delete(this.#key(id));
    }
  }

  async #evictOverflowForToken(tokenName: string): Promise<void> {
    const keys = await this.#store.list(this.#tokenIndexPrefix(tokenName));
    const sessions: DashboardSession[] = [];
    const prefix = this.#tokenIndexPrefix(tokenName);
    for (const key of keys) {
      const id = key.slice(prefix.length);
      const session = await this.get(id);
      if (session === null || session.tokenName !== tokenName) {
        await this.#store.delete(key);
      } else {
        sessions.push(session);
      }
    }
    sessions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const overflow = sessions.length - this.#maxSessionsPerToken + 1;
    for (const session of sessions.slice(0, Math.max(0, overflow))) {
      await this.#deleteSession(session);
    }
  }

  #key(id: string): string {
    return `${SESSION_KEY_PREFIX}${id}`;
  }

  #seenKey(id: string): string {
    return `${SEEN_KEY_PREFIX}${id}`;
  }

  /** a missing or malformed seen key counts from creation, which only shortens */
  async #lastSeen(id: string): Promise<number | null> {
    const raw = await this.#store.get(this.#seenKey(id));
    if (raw === null) return null;
    try {
      const seen = DashboardSessionSeenSchema.parse(
        JSON.parse(new TextDecoder().decode(raw)),
      );
      const at = Date.parse(seen.lastSeenAt);
      return Number.isNaN(at) ? null : at;
    } catch {
      return null;
    }
  }

  #idleEnd(session: DashboardSession, lastSeen: number | null): number {
    const from = lastSeen ?? Date.parse(session.createdAt);
    const idleMs = session.idleMs ?? DASHBOARD_SESSION_IDLE_MS;
    return Math.min(from + idleMs, Date.parse(session.expiresAt));
  }

  async #ownedSlot(session: DashboardSession): Promise<number | null> {
    const index = await this.#store.get(
      this.#tokenIndexKey(session.tokenName, session.id),
    );
    if (index === null) return null;
    try {
      const { slot } = DashboardSessionTokenIndexSchema.parse(
        JSON.parse(new TextDecoder().decode(index)),
      );
      const slotData = await this.#store.get(this.#slotKey(slot));
      if (slotData === null) return null;
      const slotRecord = DashboardSessionSlotSchema.parse(
        JSON.parse(new TextDecoder().decode(slotData)),
      );
      return slotRecord.id === session.id ? slot : null;
    } catch {
      return null;
    }
  }

  async #reserveSlot(
    session: DashboardSession,
    idleEnd: number,
  ): Promise<number | null> {
    const encoded = new TextEncoder().encode(JSON.stringify({
      id: session.id,
      expiresAt: new Date(idleEnd).toISOString(),
    }));
    const start = Number.parseInt(session.id.slice(0, 8), 16) % this.#capacity;
    const probeCount = Math.min(this.#capacity, MAX_SLOT_PROBES);
    for (let offset = 0; offset < probeCount; offset++) {
      const slot = (start + offset) % this.#capacity;
      const key = this.#slotKey(slot);
      if (this.#store.putIfAbsent) {
        if (await this.#store.putIfAbsent(key, encoded)) return slot;
        const existing = await this.#store.get(key);
        if (existing === null || !this.#isExpiredSlot(existing)) continue;
        await this.#reclaimExpiredSlot(slot, existing);
        if (await this.#store.putIfAbsent(key, encoded)) return slot;
      } else {
        const existing = await this.#store.get(key);
        if (existing === null) {
          await this.#store.put(key, encoded);
          return slot;
        }
        if (!this.#isExpiredSlot(existing)) continue;
        await this.#reclaimExpiredSlot(slot, existing);
        await this.#store.put(key, encoded);
        return slot;
      }
    }
    return null;
  }

  #isExpiredSlot(data: Uint8Array): boolean {
    try {
      const slot = DashboardSessionSlotSchema.parse(
        JSON.parse(new TextDecoder().decode(data)),
      );
      return Date.parse(slot.expiresAt) <= this.#now();
    } catch {
      return true;
    }
  }

  async #reclaimExpiredSlot(slot: number, data: Uint8Array): Promise<void> {
    let expiredSlot: z.infer<typeof DashboardSessionSlotSchema>;
    try {
      expiredSlot = DashboardSessionSlotSchema.parse(
        JSON.parse(new TextDecoder().decode(data)),
      );
    } catch {
      // A malformed expired slot is safe to replace; its record cannot be
      // attributed to a token index for targeted cleanup.
      await this.#deleteSlotIfUnchanged(slot, data);
      return;
    }
    await this.#store.delete(this.#seenKey(expiredSlot.id));
    const rawSession = await this.#store.get(this.#key(expiredSlot.id));
    if (rawSession !== null) {
      let session: DashboardSession;
      try {
        session = DashboardSessionSchema.parse(
          JSON.parse(new TextDecoder().decode(rawSession)),
        );
      } catch {
        await this.#store.delete(this.#key(expiredSlot.id));
        await this.#deleteSlotIfUnchanged(slot, data);
        return;
      }
      if (session.id === expiredSlot.id) {
        await this.#deleteSession(session, false);
      }
    }
    await this.#deleteSlotIfUnchanged(slot, data);
  }

  async #deleteSlotIfUnchanged(
    slot: number,
    expected: Uint8Array,
  ): Promise<void> {
    const key = this.#slotKey(slot);
    const current = await this.#store.get(key);
    if (current !== null && equalBytes(current, expected)) {
      await this.#store.delete(key);
    }
  }

  async #deleteSession(
    session: DashboardSession,
    releaseSlot = true,
  ): Promise<void> {
    await this.#store.delete(this.#key(session.id));
    await this.#store.delete(this.#seenKey(session.id));
    const indexKey = this.#tokenIndexKey(session.tokenName, session.id);
    const index = await this.#store.get(indexKey);
    await this.#store.delete(indexKey);
    if (index === null || !releaseSlot) return;
    try {
      const { slot } = DashboardSessionTokenIndexSchema.parse(
        JSON.parse(new TextDecoder().decode(index)),
      );
      const slotData = await this.#store.get(this.#slotKey(slot));
      if (slotData === null) return;
      const slotRecord = DashboardSessionSlotSchema.parse(
        JSON.parse(new TextDecoder().decode(slotData)),
      );
      if (slotRecord.id === session.id) {
        await this.#store.delete(this.#slotKey(slot));
      }
    } catch {
      // A malformed index can only retain a slot until its backing session TTL.
    }
  }

  #slotKey(slot: number): string {
    return `${SLOT_KEY_PREFIX}${slot}`;
  }

  #tokenIndexPrefix(tokenName: string): string {
    return `${TOKEN_INDEX_PREFIX}${this.#encodeTokenName(tokenName)}/`;
  }

  #tokenIndexKey(tokenName: string, id: string): string {
    return `${this.#tokenIndexPrefix(tokenName)}${id}`;
  }

  #encodeTokenName(tokenName: string): string {
    return Array.from(
      new TextEncoder().encode(tokenName),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
  }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}
