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
        atMs: Date.parse(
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

  /** the next resolve reads the principal's tokens again */
  forget(principalId: string): void {
    this.#logins.delete(principalId);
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
      token.principalId !== principalId || token.oauthIdentity === undefined
    ) continue;
    const expiresMs = Date.parse(token.expiresAt);
    const live = token.state === "active" && expiresMs > nowMs;
    sources.push({
      kind: "login",
      live,
      atMs: live
        ? Date.parse(token.createdAt)
        : token.state === "revoked" && token.revokedAt !== undefined
        ? Date.parse(token.revokedAt)
        : expiresMs,
      memberships: { collectives: token.collectives, groups: token.groups },
    });
  }
  return sources;
}

/** every readable server-token record whose principal is this one */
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

/**
 * a token an admin minted for a member: no login stands behind it, so it
 * borrows; worker tokens hold no memberships
 */
export function isMintedForMember(
  token: { readonly principalId: string; readonly oauthIdentity?: unknown },
): boolean {
  return token.oauthIdentity === undefined &&
    token.principalId.startsWith("user:");
}

/** a session or stream authenticated by such a token, not a sign-in */
export function borrowsMemberships(auth: {
  readonly principalId: string;
  readonly oauthIdentity?: unknown;
  readonly delegation?: string;
}): boolean {
  return auth.delegation === undefined && isMintedForMember(auth);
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
  /** undefined when the principal holds only streams, which keep no list */
  readonly current: (
    principalId: string,
  ) =>
    | { collectives: readonly string[]; groups: readonly string[] }
    | undefined;
  readonly apply: (
    principalId: string,
    collectives: readonly string[],
    groups: readonly string[],
  ) => void;
  readonly intervalMs?: number;
}

/** carries a member's membership changes into sessions their minted tokens hold open */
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
          .warn`Could not read the memberships ${principalId} borrows; its minted sessions carry none until serve can: ${error}`;
        live = { collectives: [], groups: [] };
      }
      const key = membershipKey(live);
      const current = this.#deps.current(principalId);
      const previous = current === undefined
        ? this.#applied.get(principalId)
        : membershipKey(current);
      this.#applied.set(principalId, key);
      if (previous === undefined || previous === key) continue;
      this.#deps.apply(principalId, live.collectives, live.groups);
    }
    for (const principalId of [...this.#applied.keys()]) {
      if (!seen.has(principalId)) this.#applied.delete(principalId);
    }
  }
}

function membershipKey(
  set: { collectives: readonly string[]; groups: readonly string[] },
): string {
  return JSON.stringify([[...set.collectives].sort(), [...set.groups].sort()]);
}
