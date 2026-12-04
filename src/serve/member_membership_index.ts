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
  type MemberMemberships,
  type MembershipSource,
  resolveMemberMemberships,
} from "../domain/access/member_memberships.ts";
import type { DataRecord } from "../domain/data/data_record.ts";
import type { DelegationRecord } from "../domain/models/access/delegation_model.ts";
import {
  isLoginIssued,
  SERVER_TOKEN_MODEL_TYPE,
  type ServerToken,
  ServerTokenSchema,
} from "../domain/models/access/server_token_model.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "member-memberships"]);

export const MEMBER_MEMBERSHIP_CACHE_MS = 30_000;

export interface MemberMembershipIndexDeps {
  /** every server-token record whose principal is this one, in any state */
  readonly readTokens: (principalId: string) => Promise<readonly ServerToken[]>;
  readonly links: () => readonly DelegationRecord[];
  readonly isStanding: (record: DelegationRecord) => boolean;
  readonly now?: () => number;
  readonly cacheMs?: number;
}

interface LoginEntry {
  readonly sources: readonly MembershipSource[];
  /** -Infinity once forgotten: still answers decisions until the next read */
  readonly readAtMs: number;
}

/**
 * what a member's own sign-ins on this serve say they hold, for the tokens an
 * admin minted for them; links are read live, logins at most cacheMs old
 */
export class MemberMembershipIndex {
  readonly #deps: MemberMembershipIndexDeps;
  readonly #logins = new Map<string, LoginEntry>();

  constructor(deps: MemberMembershipIndexDeps) {
    this.#deps = deps;
  }

  async resolve(principalId: string): Promise<MemberMemberships> {
    if (!principalId.startsWith("user:")) return {};
    const entry = this.#logins.get(principalId);
    if (
      entry === undefined ||
      this.#now() - entry.readAtMs >= this.#cacheMs()
    ) {
      const tokens = await this.#deps.readTokens(principalId);
      this.#logins.set(principalId, {
        sources: loginSources(principalId, tokens, this.#now()),
        readAtMs: this.#now(),
      });
    }
    return this.cached(principalId) ?? {};
  }

  /** undefined until resolve has run for the principal */
  cached(principalId: string): MemberMemberships | undefined {
    const entry = this.#logins.get(principalId);
    if (entry === undefined) return undefined;
    const sub = principalId.slice("user:".length);
    const links: MembershipSource[] = [];
    for (const record of this.#deps.links()) {
      if (record.person?.sub !== sub) continue;
      const live = this.#deps.isStanding(record);
      links.push({
        kind: "link",
        live,
        atMs: timeOf(
          live
            ? record.updatedAt
            : record.ended?.at ?? record.refusal?.at ?? record.updatedAt,
        ),
        memberships: {
          collectives: record.person.collectives,
          groups: record.person.groups,
        },
      });
    }
    return resolveMemberMemberships([...links, ...entry.sources]);
  }

  forget(principalId: string): void {
    const entry = this.#logins.get(principalId);
    if (entry !== undefined) {
      this.#logins.set(principalId, { ...entry, readAtMs: -Infinity });
    }
  }

  has(principalId: string): boolean {
    return this.#logins.has(principalId);
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #cacheMs(): number {
    return this.#deps.cacheMs ?? MEMBER_MEMBERSHIP_CACHE_MS;
  }
}

/** only tokens an OAuth login issued speak for the member's memberships */
function loginSources(
  principalId: string,
  tokens: readonly ServerToken[],
  nowMs: number,
): MembershipSource[] {
  const sources: MembershipSource[] = [];
  for (const token of tokens) {
    if (
      token.principalId !== principalId || !isLoginIssued(token)
    ) continue;
    const expiresMs = timeOf(token.expiresAt);
    const live = token.state === "active" && expiresMs > nowMs;
    sources.push({
      kind: "login",
      live,
      atMs: live
        ? timeOf(token.createdAt)
        : token.state === "revoked" && token.revokedAt !== undefined
        ? timeOf(token.revokedAt)
        : expiresMs,
      memberships: { collectives: token.collectives, groups: token.groups },
    });
  }
  return sources;
}

// a record that fails the schema is skipped, not an error
export async function serverTokensOfPrincipal(
  repoContext: RepositoryContext,
  principalId: string,
): Promise<ServerToken[]> {
  const records = await repoContext.dataQueryService.query(
    `modelType == ${
      JSON.stringify(SERVER_TOKEN_MODEL_TYPE.normalized)
    } && name == "token-main" && attributes.principalId == ${
      JSON.stringify(principalId)
    }`,
    { loadAttributes: true },
  ) as DataRecord[];
  return records.flatMap((record) => {
    const parsed = ServerTokenSchema.safeParse(record.attributes);
    return parsed.success ? [parsed.data] : [];
  });
}

/** worker tokens hold no memberships, so only a user token borrows */
export function isMintedForMember(token: {
  readonly name: string;
  readonly principalId: string;
  readonly oauthIdentity?: unknown;
}): boolean {
  return !isLoginIssued(token) && token.principalId.startsWith("user:");
}

/** a delegated session names its person, whose link carries the lists */
export function borrowsMemberships(auth: {
  readonly tokenName: string;
  readonly principalId: string;
  readonly oauthIdentity?: unknown;
  readonly delegation?: string;
}): boolean {
  return auth.delegation === undefined &&
    isMintedForMember({ ...auth, name: auth.tokenName });
}

const indexes = processRuntimeSlot(() =>
  new WeakMap<RepositoryContext, MemberMembershipIndex>()
);

// one serve per repository context; authentication finds the index here so
// every existing call site borrows memberships without new wiring
export function registerMemberMembershipIndex(
  repoContext: RepositoryContext,
  index: MemberMembershipIndex,
): void {
  indexes().set(repoContext, index);
}

export function memberMembershipIndexFor(
  repoContext: RepositoryContext,
): MemberMembershipIndex | undefined {
  return indexes().get(repoContext);
}

export interface MintedSessionRefreshDeps {
  readonly index: MemberMembershipIndex;
  readonly principals: () => Iterable<string>;
  /** empty when the principal holds only streams, which keep no list */
  readonly current: (
    principalId: string,
  ) => readonly { collectives: readonly string[]; groups: readonly string[] }[];
  readonly apply: (
    principalId: string,
    collectives: readonly string[],
    groups: readonly string[],
  ) => void;
  readonly intervalMs?: number;
}

export class MintedSessionRefresh {
  readonly #deps: MintedSessionRefreshDeps;
  /** what a streams-only principal was last given */
  readonly #applied = new Map<string, string>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pending: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(deps: MintedSessionRefreshDeps) {
    this.#deps = deps;
  }

  start(): void {
    if (this.#disposed) return;
    this.#timer = setTimeout(() => {
      this.#pending = this.runOnce()
        .catch((error) => {
          logger.warn`Refreshing minted sessions' memberships failed: ${error}`;
        })
        .finally(() => this.start());
    }, this.#deps.intervalMs ?? MEMBER_MEMBERSHIP_CACHE_MS);
    Deno.unrefTimer(this.#timer);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    await this.#pending;
  }

  async runOnce(): Promise<void> {
    const seen = new Set<string>();
    for (const principalId of this.#deps.principals()) {
      if (this.#disposed) return;
      seen.add(principalId);
      let live: { collectives: readonly string[]; groups: readonly string[] };
      try {
        live = (await this.#deps.index.resolve(principalId)).live ??
          { collectives: [], groups: [] };
      } catch (error) {
        // as at authentication: serve cannot tell, so the sessions carry none
        logger
          .warn`Could not read the sign-ins of ${principalId}; sessions of tokens minted for them carry no collectives or groups until serve can: ${error}`;
        live = { collectives: [], groups: [] };
      }
      const key = membershipKey(live);
      const current = this.#deps.current(principalId).map(membershipKey);
      const previous = this.#applied.get(principalId);
      this.#applied.set(principalId, key);
      const changed = current.length > 0
        ? current.some((held) => held !== key)
        : previous !== undefined && previous !== key;
      if (changed) this.#deps.apply(principalId, live.collectives, live.groups);
    }
    for (const principalId of [...this.#applied.keys()]) {
      if (!seen.has(principalId)) this.#applied.delete(principalId);
    }
  }
}

/** an unreadable time sorts first, so source order never decides */
function timeOf(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function membershipKey(
  set: { collectives: readonly string[]; groups: readonly string[] },
): string {
  return JSON.stringify([[...set.collectives].sort(), [...set.groups].sort()]);
}
