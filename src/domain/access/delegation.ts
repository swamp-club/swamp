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

import { MAX_RETIRED_REFRESH_HASHES } from "../models/access/delegation_model.ts";
import type {
  DelegationRecord,
  ExternalIdentity,
  HoldCause,
  LinkedPerson,
  RetiredLink,
} from "../models/access/delegation_model.ts";
import { Ceiling } from "./ceiling.ts";
import { issueDelegatedSecret, type IssuedSecret } from "./delegated_token.ts";
import { delegatedSecretMatches } from "./delegated_token.ts";

export const DELEGATION_MAX_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
export const DELEGATED_ACCESS_LIFE_MS = 60 * 60 * 1000;
/** a consented link the app never redeems is ended, so swamp-club stops showing it */
export const DELEGATION_REDEEM_WINDOW_MS = 60 * 60 * 1000;

export class DelegationTransitionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DelegationTransitionError";
  }
}

function iso(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

/** ids from chat platforms differ in case and stray whitespace between calls */
export function canonicalExternalKey(
  integrationId: string,
  external: Pick<ExternalIdentity, "platform" | "teamId" | "userId">,
): string {
  return JSON.stringify([
    integrationId,
    external.platform.trim().toLowerCase(),
    external.teamId.trim().toLowerCase(),
    external.userId.trim().toLowerCase(),
  ]);
}

export interface StartDelegationInput {
  readonly id: string;
  readonly integrationId: string;
  readonly external: ExternalIdentity;
  readonly ceiling: Ceiling;
  readonly ceilingDigest: string;
  readonly redeemHash: string;
  readonly requestId: string;
  readonly digest: string;
  readonly consentExpiresAt: string;
  readonly pollIntervalSeconds: number;
}

export function startDelegation(
  input: StartDelegationInput,
  nowMs: number,
): DelegationRecord {
  return {
    id: input.id,
    integrationId: input.integrationId,
    external: {
      ...input.external,
      platform: input.external.platform.trim().toLowerCase(),
      teamId: input.external.teamId.trim(),
      userId: input.external.userId.trim(),
    },
    ceiling: input.ceiling.toDocument(),
    ceilingDigest: input.ceilingDigest,
    phase: "awaiting_consent",
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
    redeemHash: input.redeemHash,
    club: {
      requestId: input.requestId,
      digest: input.digest,
      consentExpiresAt: input.consentExpiresAt,
      pollIntervalSeconds: input.pollIntervalSeconds,
      endState: "none",
      endAttempts: 0,
    },
  };
}

function requirePhase(
  record: DelegationRecord,
  phases: readonly DelegationRecord["phase"][],
  action: string,
): void {
  if (!phases.includes(record.phase)) {
    throw new DelegationTransitionError(
      "wrong_phase",
      `Delegation ${record.id} is ${record.phase}, so it can't ${action}`,
    );
  }
}

/** the person is written here because swamp-club stops returning it once reported */
export function recordApproval(
  record: DelegationRecord,
  person: LinkedPerson,
  nowMs: number,
): DelegationRecord {
  requirePhase(record, ["awaiting_consent"], "record an approval");
  return { ...record, phase: "reporting", person, updatedAt: iso(nowMs) };
}

/** the life is fixed from consent and never extended */
export function recordReported(
  record: DelegationRecord,
  linkId: string,
  nowMs: number,
): DelegationRecord {
  requirePhase(record, ["reporting"], "be recorded");
  return {
    ...record,
    phase: "consented",
    club: { ...record.club, linkId },
    consentedAt: iso(nowMs),
    expiresAt: iso(nowMs + DELEGATION_MAX_LIFE_MS),
    updatedAt: iso(nowMs),
  };
}

export function refuseDelegation(
  record: DelegationRecord,
  reason: string,
  nowMs: number,
): DelegationRecord {
  requirePhase(record, ["awaiting_consent", "reporting"], "be refused");
  return {
    ...record,
    phase: "refused",
    refusal: { reason: reason.slice(0, 500), at: iso(nowMs) },
    updatedAt: iso(nowMs),
  };
}

export interface IssuedTokens {
  readonly access: IssuedSecret;
  readonly refresh: IssuedSecret;
  readonly accessExpiresAt: string;
}

async function newTokens(id: string, nowMs: number): Promise<IssuedTokens> {
  return {
    access: await issueDelegatedSecret("access", id),
    refresh: await issueDelegatedSecret("refresh", id),
    accessExpiresAt: iso(
      nowMs + DELEGATED_ACCESS_LIFE_MS,
    ),
  };
}

function cappedExpiry(record: DelegationRecord, accessExpiresAt: string) {
  return record.expiresAt !== undefined && record.expiresAt < accessExpiresAt
    ? record.expiresAt
    : accessExpiresAt;
}

/** once: the phase moves past consented in the same write that stores the hashes */
export async function issueDelegationTokens(
  record: DelegationRecord,
  nowMs: number,
): Promise<{ record: DelegationRecord; tokens: IssuedTokens }> {
  requirePhase(record, ["consented"], "issue tokens");
  const tokens = await newTokens(record.id, nowMs);
  const accessExpiresAt = cappedExpiry(record, tokens.accessExpiresAt);
  return {
    tokens: { ...tokens, accessExpiresAt },
    record: {
      ...record,
      phase: "issued",
      tokens: {
        accessHash: tokens.access.hash,
        accessExpiresAt,
        refreshHash: tokens.refresh.hash,
        generation: 1,
      },
      updatedAt: iso(nowMs),
    },
  };
}

export type RefreshOutcome =
  | {
    readonly kind: "refreshed";
    readonly record: DelegationRecord;
    readonly access: IssuedSecret;
    readonly accessExpiresAt: string;
  }
  | { readonly kind: "refused"; readonly reason: RefreshRefusalReason };

export const REFRESH_REFUSAL_REASONS = [
  "mismatch",
  "unknown",
  "not_issued",
  "not_admitted",
  "ended",
  "expired",
  "superseded",
  "unreadable",
  "suspended",
  "links_unavailable",
] as const satisfies readonly (
  | "mismatch"
  | "not_admitted"
  | Exclude<DelegationStanding["kind"], "standing">
)[];

export type RefreshRefusalReason = typeof REFRESH_REFUSAL_REASONS[number];

/**
 * the refresh token is kept for the delegation's life and needs the
 * integration's credential, so a racing or repeated refresh is harmless and a
 * wrong one is refused without ending anything
 */
export async function refreshDelegation(
  record: DelegationRecord,
  presentedRefresh: string,
  nowMs: number,
  standing: DelegationStanding,
): Promise<RefreshOutcome> {
  if (
    (record.phase !== "issued" && record.phase !== "suspended") ||
    record.tokens === undefined
  ) {
    return { kind: "refused", reason: "not_issued" };
  }
  if (
    !await delegatedSecretMatches(presentedRefresh, record.tokens.refreshHash)
  ) {
    return { kind: "refused", reason: "mismatch" };
  }
  if (standing.kind !== "standing") {
    return { kind: "refused", reason: standing.kind };
  }
  const next = await withNewAccess(record, record.tokens, nowMs);
  return {
    kind: "refreshed",
    access: next.access,
    accessExpiresAt: next.accessExpiresAt,
    record: {
      ...record,
      tokens: { ...next.tokens, refreshHash: record.tokens.refreshHash },
      updatedAt: iso(nowMs),
    },
  };
}

/** the two access tokens before the new one keep working until each expires */
async function withNewAccess(
  record: DelegationRecord,
  current: NonNullable<DelegationRecord["tokens"]>,
  nowMs: number,
): Promise<{
  access: IssuedSecret;
  accessExpiresAt: string;
  tokens: Omit<NonNullable<DelegationRecord["tokens"]>, "refreshHash">;
}> {
  const access = await issueDelegatedSecret("access", record.id);
  const accessExpiresAt = cappedExpiry(
    record,
    iso(nowMs + DELEGATED_ACCESS_LIFE_MS),
  );
  const older = current.previousAccessHash !== undefined &&
      current.previousAccessExpiresAt !== undefined &&
      Date.parse(current.previousAccessExpiresAt) > nowMs
    ? [{
      hash: current.previousAccessHash,
      expiresAt: current.previousAccessExpiresAt,
    }]
    : undefined;
  return {
    access,
    accessExpiresAt,
    tokens: {
      accessHash: access.hash,
      accessExpiresAt,
      previousAccessHash: current.accessHash,
      previousAccessExpiresAt: current.accessExpiresAt,
      ...(older !== undefined ? { olderAccess: older } : {}),
      generation: current.generation + 1,
    },
  };
}

export const OAUTH_CODE_LIFE_MS = 60_000;

/** issued once per sign-in: if its redirect is lost, the app starts again */
export async function issueAuthorizationCode(
  record: DelegationRecord,
  nowMs: number,
): Promise<{ record: DelegationRecord; code: string }> {
  requirePhase(record, ["consented"], "issue an authorization code");
  if (record.oauth === undefined) {
    throw new DelegationTransitionError(
      "wrong_phase",
      `Delegation ${record.id} is not an MCP sign-in`,
    );
  }
  const code = await issueDelegatedSecret("code", record.id);
  return {
    code: code.value,
    record: {
      ...record,
      oauth: {
        ...record.oauth,
        codeHash: code.hash,
        codeExpiresAt: iso(nowMs + OAUTH_CODE_LIFE_MS),
      },
      updatedAt: iso(nowMs),
    },
  };
}

export const CODE_REFUSAL_REASONS = [
  "invalid_code",
  "expired_code",
  "pkce_mismatch",
  "redirect_mismatch",
  "client_mismatch",
  "resource_mismatch",
] as const;

export type CodeRefusalReason = typeof CODE_REFUSAL_REASONS[number];

export interface CodeExchange {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly resource: string;
}

export type CodeExchangeOutcome =
  | {
    readonly kind: "issued";
    readonly record: DelegationRecord;
    readonly tokens: IssuedTokens;
  }
  | { readonly kind: "reused"; readonly record: DelegationRecord }
  | { readonly kind: "refused"; readonly reason: CodeRefusalReason };

const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export async function pkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  let binary = "";
  for (const byte of new Uint8Array(digest)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

/**
 * once: a spent code presented again ends what it issued (RFC 6749 4.1.2), and
 * a code is checked before anything else is compared
 */
export async function exchangeAuthorizationCode(
  record: DelegationRecord,
  exchange: CodeExchange,
  nowMs: number,
): Promise<CodeExchangeOutcome> {
  const oauth = record.oauth;
  if (
    oauth === undefined ||
    !await delegatedSecretMatches(exchange.code, oauth.codeHash)
  ) {
    return { kind: "refused", reason: "invalid_code" };
  }
  if (record.phase === "issued" || record.phase === "suspended") {
    return {
      kind: "reused",
      record: endDelegation(record, "code_reused", nowMs),
    };
  }
  if (record.phase !== "consented") {
    return { kind: "refused", reason: "invalid_code" };
  }
  if (
    oauth.codeExpiresAt === undefined ||
    Date.parse(oauth.codeExpiresAt) <= nowMs
  ) {
    return { kind: "refused", reason: "expired_code" };
  }
  if (exchange.clientId !== oauth.clientId) {
    return { kind: "refused", reason: "client_mismatch" };
  }
  if (exchange.redirectUri !== oauth.redirectUri) {
    return { kind: "refused", reason: "redirect_mismatch" };
  }
  if (exchange.resource !== oauth.resource) {
    return { kind: "refused", reason: "resource_mismatch" };
  }
  if (
    !PKCE_VERIFIER.test(exchange.verifier) ||
    await pkceS256Challenge(exchange.verifier) !== oauth.codeChallenge
  ) {
    return { kind: "refused", reason: "pkce_mismatch" };
  }
  const issued = await issueDelegationTokens(record, nowMs);
  return { kind: "issued", record: issued.record, tokens: issued.tokens };
}

/**
 * narrows a sign-in to what a ceiling also allows, for good: a later widening
 * of its integration never widens it again
 */
export async function narrowDelegationCeiling(
  record: DelegationRecord,
  ceiling: Ceiling,
): Promise<DelegationRecord> {
  const current = Ceiling.parse(record.ceiling);
  // by what they allow, not their bytes: an intersection can carry redundant
  // entries, and taking the inner one whole never overflows
  if (current.isWithin(ceiling)) return record;
  const narrowed = ceiling.isWithin(current)
    ? ceiling
    : current.intersect(ceiling);
  return {
    ...record,
    ceiling: narrowed.toDocument(),
    ceilingDigest: await narrowed.digest(),
  };
}

export type RotateOutcome =
  | {
    readonly kind: "rotated";
    readonly record: DelegationRecord;
    readonly tokens: IssuedTokens;
  }
  | { readonly kind: "reused"; readonly record: DelegationRecord }
  | { readonly kind: "refused"; readonly reason: RefreshRefusalReason };

/**
 * a public client holds no secret, so its refresh token rotates (OAuth 2.1
 * 4.3.1) and any earlier one, presented again, ends the delegation
 */
export async function rotateOAuthRefresh(
  record: DelegationRecord,
  presentedRefresh: string,
  nowMs: number,
  standing: DelegationStanding,
): Promise<RotateOutcome> {
  if (isFinalPhase(record.phase)) return { kind: "refused", reason: "ended" };
  if (
    (record.phase !== "issued" && record.phase !== "suspended") ||
    record.tokens === undefined || record.oauth === undefined
  ) {
    return { kind: "refused", reason: "not_issued" };
  }
  const retired = record.oauth.retiredRefreshHashes ?? [];
  let reused = false;
  for (const hash of retired) {
    if (await delegatedSecretMatches(presentedRefresh, hash)) reused = true;
  }
  if (reused) {
    return {
      kind: "reused",
      record: endDelegation(record, "refresh_reused", nowMs),
    };
  }
  if (
    !await delegatedSecretMatches(presentedRefresh, record.tokens.refreshHash)
  ) {
    return { kind: "refused", reason: "mismatch" };
  }
  if (standing.kind !== "standing") {
    return { kind: "refused", reason: standing.kind };
  }
  const next = await withNewAccess(record, record.tokens, nowMs);
  const refresh = await issueDelegatedSecret("refresh", record.id);
  return {
    kind: "rotated",
    tokens: {
      access: next.access,
      refresh,
      accessExpiresAt: next.accessExpiresAt,
    },
    record: {
      ...record,
      tokens: { ...next.tokens, refreshHash: refresh.hash },
      oauth: {
        ...record.oauth,
        // past the bound the oldest is forgotten, and presenting it is a mismatch
        retiredRefreshHashes: [record.tokens.refreshHash, ...retired].slice(
          0,
          MAX_RETIRED_REFRESH_HASHES,
        ),
      },
      updatedAt: iso(nowMs),
    },
  };
}

/**
 * causes swamp-club already knows, or can't be told, need no end call back to
 * it
 */
export const CLUB_ORIGINATED_CAUSES = [
  "club_ended",
  "disowned",
  "plan_lapsed",
  "club_client_refused",
  "club_unknown",
] as const;
const CLUB_ORIGINATED: ReadonlySet<string> = new Set(CLUB_ORIGINATED_CAUSES);

export function isFinalPhase(phase: DelegationRecord["phase"]): boolean {
  return phase === "ended" || phase === "refused";
}

export function endDelegation(
  record: DelegationRecord,
  cause: string,
  nowMs: number,
): DelegationRecord {
  if (isFinalPhase(record.phase)) return record;
  const tellClub = record.club.linkId !== undefined &&
    !CLUB_ORIGINATED.has(cause);
  const { hold: _hold, pendingRedeem: _redeem, ...rest } = record;
  return {
    ...rest,
    phase: "ended",
    ended: { cause, at: iso(nowMs) },
    tokens: undefined,
    club: {
      ...record.club,
      endState: tellClub ? "pending" : record.club.endState,
      ...(tellClub ? { nextEndAttemptAt: iso(nowMs) } : {}),
    },
    updatedAt: iso(nowMs),
  };
}

export function recordClubEnd(
  record: DelegationRecord,
  outcome: { ok: true } | { ok: false; error: string; retryAtMs: number },
  nowMs: number,
): DelegationRecord {
  if (record.club.endState !== "pending") return record;
  if (outcome.ok) {
    const { nextEndAttemptAt: _a, lastEndError: _e, ...club } = record.club;
    return {
      ...record,
      club: { ...club, endState: "done", endAttempts: club.endAttempts + 1 },
      updatedAt: iso(nowMs),
    };
  }
  return {
    ...record,
    club: {
      ...record.club,
      endAttempts: record.club.endAttempts + 1,
      lastEndError: outcome.error.slice(0, 500),
      nextEndAttemptAt: iso(outcome.retryAtMs),
    },
    updatedAt: iso(nowMs),
  };
}

export type DelegationStanding =
  | { readonly kind: "standing"; readonly ceiling: Ceiling }
  | {
    readonly kind:
      | "unknown"
      | "not_issued"
      | "ended"
      | "expired"
      | "superseded"
      | "unreadable"
      | "suspended"
      | "links_unavailable";
  };

/**
 * the one rule for whether a delegation may act: issued, inside its life, not
 * superseded by a newer consent for the same person, with a ceiling this build
 * reads
 */
export function delegationStanding(
  record: DelegationRecord | undefined,
  nowMs: number,
  supersededBy: string | undefined,
): DelegationStanding {
  if (record === undefined) return { kind: "unknown" };
  if (isFinalPhase(record.phase)) return { kind: "ended" };
  if (record.phase === "suspended") {
    return record.hold?.causes.includes("person_suspended") === false
      ? { kind: "links_unavailable" }
      : { kind: "suspended" };
  }
  if (record.phase !== "issued" || record.tokens === undefined) {
    return { kind: "not_issued" };
  }
  if (record.expiresAt === undefined || Date.parse(record.expiresAt) <= nowMs) {
    return { kind: "expired" };
  }
  if (supersededBy !== undefined) return { kind: "superseded" };
  try {
    return { kind: "standing", ceiling: Ceiling.parse(record.ceiling) };
  } catch {
    return { kind: "unreadable" };
  }
}

/** unchanged records come back as the same object, so a caller can skip the write */
export function holdDelegation(
  record: DelegationRecord,
  cause: HoldCause,
  nowMs: number,
): DelegationRecord {
  if (record.phase === "issued") {
    return {
      ...record,
      phase: "suspended",
      hold: { causes: [cause], since: iso(nowMs) },
      updatedAt: iso(nowMs),
    };
  }
  if (record.phase !== "suspended" || record.hold === undefined) return record;
  if (record.hold.causes.includes(cause)) return record;
  return {
    ...record,
    hold: { ...record.hold, causes: [...record.hold.causes, cause] },
    updatedAt: iso(nowMs),
  };
}

export function releaseHold(
  record: DelegationRecord,
  cause: HoldCause,
  nowMs: number,
): DelegationRecord {
  if (record.phase !== "suspended" || record.hold === undefined) return record;
  if (!record.hold.causes.includes(cause)) return record;
  const causes = record.hold.causes.filter((c) => c !== cause);
  if (causes.length > 0) {
    return {
      ...record,
      hold: { ...record.hold, causes },
      updatedAt: iso(nowMs),
    };
  }
  const { hold: _hold, ...rest } = record;
  return { ...rest, phase: "issued", updatedAt: iso(nowMs) };
}

function samePerson(a: LinkedPerson, b: LinkedPerson): boolean {
  return a.sub === b.sub && a.email === b.email && a.username === b.username &&
    JSON.stringify(a.collectives) === JSON.stringify(b.collectives) &&
    JSON.stringify(a.groups) === JSON.stringify(b.groups);
}

/** swamp-club's link row names one person for life, so another sub is ignored */
export function applyClubIdentity(
  record: DelegationRecord,
  person: LinkedPerson,
  nowMs: number,
): DelegationRecord {
  if (record.phase !== "issued" && record.phase !== "suspended") return record;
  if (record.person === undefined || record.person.sub !== person.sub) {
    return record;
  }
  if (samePerson(record.person, person)) return record;
  return { ...record, person, updatedAt: iso(nowMs) };
}

/** whether a newly reported consent folds into this delegation rather than superseding it */
export function canFold(
  target: DelegationRecord,
  pending: DelegationRecord,
  person: LinkedPerson,
): boolean {
  return (target.phase === "issued" || target.phase === "suspended") &&
    target.id !== pending.id &&
    target.person?.sub === person.sub &&
    target.integrationId === pending.integrationId &&
    canonicalExternalKey(target.integrationId, target.external) ===
      canonicalExternalKey(pending.integrationId, pending.external);
}

/**
 * a fresh consent replaces the consented ceiling, wider or narrower, and
 * restarts the life; the replaced link is ended on swamp-club. Tokens change
 * only when the app redeems the new link
 */
export function foldConsent(
  target: DelegationRecord,
  pending: DelegationRecord,
  linkId: string,
  person: LinkedPerson,
  nowMs: number,
): DelegationRecord {
  if (!canFold(target, pending, person)) {
    throw new DelegationTransitionError(
      "not_foldable",
      `Delegation ${pending.id} can't be folded into ${target.id}`,
    );
  }
  if (target.club.linkId === linkId) return target;
  const previous = target.club.linkId;
  const retired: RetiredLink[] = [
    ...(target.club.retiredLinks ?? []),
    ...(previous !== undefined
      ? [{
        linkId: previous,
        endState: "pending" as const,
        endAttempts: 0,
        nextEndAttemptAt: iso(nowMs),
      }]
      : []),
  ].slice(-20);
  return {
    ...target,
    ceiling: pending.ceiling,
    ceilingDigest: pending.ceilingDigest,
    person,
    club: {
      ...target.club,
      requestId: pending.club.requestId,
      digest: pending.club.digest,
      linkId,
      retiredLinks: retired,
    },
    expiresAt: iso(nowMs + DELEGATION_MAX_LIFE_MS),
    pendingRedeem: {
      pendingId: pending.id,
      hash: pending.redeemHash,
      expiresAt: iso(nowMs + DELEGATION_REDEEM_WINDOW_MS),
    },
    updatedAt: iso(nowMs),
  };
}

/** the pending record of a folded relink; it never consents, so it never supersedes */
export function absorbPending(
  pending: DelegationRecord,
  targetId: string,
  nowMs: number,
): DelegationRecord {
  requirePhase(pending, ["reporting"], "be folded");
  return {
    ...pending,
    phase: "ended",
    ended: { cause: "relinked", at: iso(nowMs) },
    mergedInto: targetId,
    updatedAt: iso(nowMs),
  };
}

/** once per folded relink: fresh tokens replace every earlier one */
export async function redeemFolded(
  target: DelegationRecord,
  pendingId: string,
  nowMs: number,
): Promise<{ record: DelegationRecord; tokens: IssuedTokens }> {
  requirePhase(target, ["issued"], "issue tokens for a relink");
  if (target.pendingRedeem?.pendingId !== pendingId) {
    throw new DelegationTransitionError(
      "not_pending",
      `Delegation ${target.id} has no relink ${pendingId} to redeem`,
    );
  }
  if (Date.parse(target.pendingRedeem.expiresAt) <= nowMs) {
    throw new DelegationTransitionError(
      "redeem_expired",
      `The relink ${pendingId} was not redeemed in time`,
    );
  }
  const tokens = await newTokens(target.id, nowMs);
  const accessExpiresAt = cappedExpiry(target, tokens.accessExpiresAt);
  const { pendingRedeem: _redeem, ...rest } = target;
  return {
    tokens: { ...tokens, accessExpiresAt },
    record: {
      ...rest,
      tokens: {
        accessHash: tokens.access.hash,
        accessExpiresAt,
        refreshHash: tokens.refresh.hash,
        generation: (target.tokens?.generation ?? 0) + 1,
      },
      updatedAt: iso(nowMs),
    },
  };
}

/** a folded relink the app never redeems lapses like any unredeemed link; its tokens stay as they were */
export function dropExpiredRedeem(
  record: DelegationRecord,
  nowMs: number,
): DelegationRecord {
  if (
    record.pendingRedeem === undefined ||
    Date.parse(record.pendingRedeem.expiresAt) > nowMs
  ) return record;
  const { pendingRedeem: _redeem, ...rest } = record;
  return { ...rest, updatedAt: iso(nowMs) };
}

export function recordRetiredLinkEnd(
  record: DelegationRecord,
  linkId: string,
  outcome: { ok: true } | { ok: false; error: string; retryAtMs: number },
  nowMs: number,
): DelegationRecord {
  const links = record.club.retiredLinks ?? [];
  const index = links.findIndex((link) =>
    link.linkId === linkId && link.endState === "pending"
  );
  if (index < 0) return record;
  const link = links[index];
  const next: RetiredLink = outcome.ok
    ? { linkId, endState: "done", endAttempts: link.endAttempts + 1 }
    : {
      ...link,
      endAttempts: link.endAttempts + 1,
      lastEndError: outcome.error.slice(0, 500),
      nextEndAttemptAt: iso(outcome.retryAtMs),
    };
  return {
    ...record,
    club: {
      ...record.club,
      retiredLinks: links.map((l, i) => i === index ? next : l),
    },
    updatedAt: iso(nowMs),
  };
}

/** the newest access token first, the legacy fields before olderAccess */
function accessSlots(
  tokens: NonNullable<DelegationRecord["tokens"]>,
): { hash: string; expiresAt: string }[] {
  const slots = [{
    hash: tokens.accessHash,
    expiresAt: tokens.accessExpiresAt,
  }];
  if (
    tokens.previousAccessHash !== undefined &&
    tokens.previousAccessExpiresAt !== undefined
  ) {
    slots.push({
      hash: tokens.previousAccessHash,
      expiresAt: tokens.previousAccessExpiresAt,
    });
  }
  return [...slots, ...(tokens.olderAccess ?? [])];
}

/** the current access token, or one of the two before it until each expires */
export async function accessTokenMatches(
  record: DelegationRecord,
  presented: string,
  nowMs: number,
): Promise<boolean> {
  if (record.tokens === undefined) return false;
  for (const slot of accessSlots(record.tokens)) {
    if (
      Date.parse(slot.expiresAt) > nowMs &&
      await delegatedSecretMatches(presented, slot.hash)
    ) return true;
  }
  return false;
}

/** any access token the record still holds, expired or not, for ending a link */
export async function accessTokenHeld(
  record: DelegationRecord,
  presented: string,
): Promise<boolean> {
  return await accessTokenExpiry(record, presented) !== undefined;
}

/** the expiry of whichever access token matched, for closing its socket */
export async function accessTokenExpiry(
  record: DelegationRecord,
  presented: string,
): Promise<string | undefined> {
  if (record.tokens === undefined) return undefined;
  for (const slot of accessSlots(record.tokens)) {
    if (await delegatedSecretMatches(presented, slot.hash)) {
      return slot.expiresAt;
    }
  }
  return undefined;
}

/**
 * the newest consent per person supersedes every older one whatever its own
 * phase, so ending or removing the newest never brings an older one back
 */
export function supersessionOf(
  records: readonly DelegationRecord[],
): Map<string, string> {
  const newest = new Map<string, DelegationRecord>();
  for (const record of records) {
    if (record.consentedAt === undefined || record.mergedInto !== undefined) {
      continue;
    }
    const key = canonicalExternalKey(record.integrationId, record.external);
    const seen = newest.get(key);
    if (
      seen === undefined || record.consentedAt > seen.consentedAt! ||
      (record.consentedAt === seen.consentedAt! && record.id > seen.id)
    ) newest.set(key, record);
  }
  const superseded = new Map<string, string>();
  for (const record of records) {
    if (record.consentedAt === undefined || record.mergedInto !== undefined) {
      continue;
    }
    const winner = newest.get(
      canonicalExternalKey(record.integrationId, record.external),
    )!;
    if (winner.id !== record.id) superseded.set(record.id, winner.id);
  }
  return superseded;
}
