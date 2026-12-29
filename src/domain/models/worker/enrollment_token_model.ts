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

/**
 * one instance per token; plaintext lives only in a vault. The datastore has no
 * compare-and-swap, so the orchestrator, sole writer, serializes all token
 * transitions in memory to make them atomic.
 */

import { z } from "zod";
import { ModelType } from "../model_type.ts";
import {
  defineModel,
  type MethodContext,
  type MethodResult,
  type ModelDefinition,
} from "../model.ts";
import { generateOpaqueToken } from "../../remote/session_credential.ts";
import { timingSafeEqual } from "../../crypto/timing_safe_equal.ts";
import { isSecretNotFoundError } from "../../vaults/secret_not_found_error.ts";
import { boundedRecord } from "../../untrusted_parse.ts";

export const ENROLLMENT_TOKEN_MODEL_TYPE = ModelType.create(
  "swamp/enrollment-token",
);

export function isEnrollmentTokenType(modelType: ModelType): boolean {
  return modelType.normalized === ENROLLMENT_TOKEN_MODEL_TYPE.normalized;
}

export const TokenStateSchema = z.enum([
  "unused",
  "enrolled",
  "expired",
  "revoked",
]);

export type TokenState = z.infer<typeof TokenStateSchema>;

export const MaxEnrollmentsSchema = z.union([
  z.number().int().positive(),
  z.literal("unlimited"),
]);

export type MaxEnrollments = z.infer<typeof MaxEnrollmentsSchema>;

/** labels as an operator writes them at mint: `key=value`, so a key holds no '=' */
// a record schema skips an own __proto__ key without an error, binding nothing,
// so the raw object is checked before it is parsed
export const TokenLabelsSchema = z.custom<Record<string, unknown>>(
  (input) =>
    typeof input !== "object" || input === null ||
    !Object.hasOwn(input, "__proto__"),
  { message: "'__proto__' is a reserved label key", abort: true },
).pipe(boundedRecord(
  z.string().min(1).regex(/^[^=]+$/, "a label key cannot contain '='"),
  z.string().min(1),
));

/** what decides a worker's labels; a fleet token's name doubles as its automatic fleet label */
export interface TokenLabelSource {
  name: string;
  maxEnrollments: MaxEnrollments;
  labels?: Readonly<Record<string, string>>;
}

export type WorkerLabelRefusal =
  | { reason: "bound"; key: string; boundValue: string }
  | { reason: "reserved"; key: string; suppliedValue?: string };

function boundLabels(
  token: TokenLabelSource,
): Readonly<Record<string, string>> {
  return token.labels ?? {};
}

function automaticFleetLabel(token: TokenLabelSource): Record<string, string> {
  return token.maxEnrollments !== 1 &&
      !Object.hasOwn(boundLabels(token), "fleet")
    ? { fleet: token.name }
    : {};
}

export function tokenSuppliedLabels(
  token: TokenLabelSource,
): Record<string, string> {
  return { ...automaticFleetLabel(token), ...boundLabels(token) };
}

/** bound labels win over the worker's own, which win over the automatic fleet label */
export function effectiveWorkerLabels(
  token: TokenLabelSource,
  offered: Readonly<Record<string, string>>,
): Record<string, string> {
  return { ...automaticFleetLabel(token), ...offered, ...boundLabels(token) };
}

/**
 * a worker may not override a bound label, and may offer a reserved key only
 * with the value its token supplies, so only a token can grant a reserved label
 */
export function workerLabelRefusal(
  token: TokenLabelSource,
  offered: Readonly<Record<string, string>>,
  reservedKeys: readonly string[],
): WorkerLabelRefusal | undefined {
  const bound = boundLabels(token);
  const supplied = tokenSuppliedLabels(token);
  for (const [key, value] of Object.entries(offered)) {
    if (Object.hasOwn(bound, key)) {
      if (bound[key] !== value) {
        return { reason: "bound", key, boundValue: bound[key] };
      }
      continue;
    }
    if (!reservedKeys.includes(key)) continue;
    if (!Object.hasOwn(supplied, key)) return { reason: "reserved", key };
    if (supplied[key] !== value) {
      return { reason: "reserved", key, suppliedValue: supplied[key] };
    }
  }
  return undefined;
}

// each phrase precedes every quoted key and value, so a quote inside one cannot
// swallow the phrase when quoted spans are stripped for matching
export const LABEL_CONFLICT_PHRASE = "label conflicts with the token";
export const LABEL_RESERVED_PHRASE = "label is reserved by the orchestrator";

function labelRefusalMessage(
  tokenName: string,
  refusal: WorkerLabelRefusal,
): string {
  if (refusal.reason === "bound") {
    return `Enrollment token '${tokenName}': ${LABEL_CONFLICT_PHRASE}: it binds '${refusal.key}' to '${refusal.boundValue}'; drop that label or offer that value`;
  }
  return refusal.suppliedValue === undefined
    ? `Enrollment token '${tokenName}': ${LABEL_RESERVED_PHRASE}: only a token can supply '${refusal.key}'; drop that label, or enroll with a token minted with --label`
    : `Enrollment token '${tokenName}': ${LABEL_RESERVED_PHRASE}: this token supplies '${refusal.key}' as '${refusal.suppliedValue}'; drop that label or offer that value`;
}

const BindingSchema = z.object({
  machineId: z.string(),
  enrolledAt: z.string().datetime(),
  /** createdAt of the mint this machine last redeemed or saved from a rotation; absent means the current one */
  mint: z.string().datetime().optional(),
});

export type Binding = z.infer<typeof BindingSchema>;

/** the mint a rotation replaced, redeemable until its own expiresAt */
const PredecessorSchema = z.object({
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  secretKey: z.string(),
});

export type TokenPredecessor = z.infer<typeof PredecessorSchema>;

export const EnrollmentTokenSchema = z.object({
  name: z.string().describe("Token name; the worker's pool-addressable handle"),
  state: TokenStateSchema,
  createdAt: z.string().datetime(),
  /** Bounds both the enrollment window and the reconnection window. */
  expiresAt: z.string().datetime(),
  /** Vault reference to the token plaintext — never the secret itself. */
  vaultName: z.string(),
  secretKey: z.string(),
  maxEnrollments: MaxEnrollmentsSchema.default(1),
  /** labels every worker enrolled with this token carries; fixed for a mint */
  labels: z.record(z.string(), z.string()).optional(),
  bindings: z.array(BindingSchema).default([]),
  predecessor: PredecessorSchema.optional(),
  /** a default rotation extends by this, since expiresAt minus createdAt grows with each early run */
  lifetimeMs: z.number().int().positive().optional(),
  /** @deprecated Legacy field — kept so Zod parses old records. */
  boundMachineId: z.string().optional(),
  enrolledAt: z.string().datetime().optional(),
  revokedAt: z.string().datetime().optional(),
}).transform((token) => {
  const { boundMachineId, enrolledAt, ...rest } = token;
  if (boundMachineId && rest.bindings.length === 0) {
    return {
      ...rest,
      bindings: [{
        machineId: boundMachineId,
        enrolledAt: enrolledAt ?? rest.createdAt,
      }],
    };
  }
  return rest;
});

export type EnrollmentToken = z.output<typeof EnrollmentTokenSchema>;

export const TOKEN_DATA_NAME = "token-main";

/** the audited purpose of the secret read that decides an enrollment */
export const ENROLLMENT_TOKEN_REDEEM_PURPOSE = "model:enrollment-token-verify";

export const WORKER_TOKEN_SECRET_KEY_PREFIX = "worker-token-";

export function tokenSecretKey(tokenName: string): string {
  return `${WORKER_TOKEN_SECRET_KEY_PREFIX}${tokenName}`;
}

export const WORKER_ROTATED_TOKEN_SECRET_KEY_PREFIX = "worker-rotated-token-";

/**
 * a fresh key per rotation, so the live secret is never overwritten before the
 * record points elsewhere; its own prefix and no dot, which cloud vaults refuse
 */
export function rotatedTokenSecretKey(
  tokenName: string,
  createdAtMs: number,
): string {
  return `${WORKER_ROTATED_TOKEN_SECRET_KEY_PREFIX}${tokenName}-${createdAtMs}`;
}

export function parseStoredToken(
  name: string,
  raw: Record<string, unknown> | null,
): EnrollmentToken {
  if (raw === null) {
    throw new Error(
      `Enrollment token '${name}' does not exist — mint it first`,
    );
  }
  return EnrollmentTokenSchema.parse(raw);
}

async function readToken(context: MethodContext): Promise<EnrollmentToken> {
  return parseStoredToken(
    context.definition.name,
    await context.readResource!(TOKEN_DATA_NAME),
  );
}

function isExpired(token: EnrollmentToken, nowMs: number): boolean {
  return Date.parse(token.expiresAt) <= nowMs;
}

function sameInstant(a: string, b: string): boolean {
  return Date.parse(a) === Date.parse(b);
}

function livePredecessor(
  token: EnrollmentToken,
  nowMs: number,
): TokenPredecessor | undefined {
  const predecessor = token.predecessor;
  if (predecessor === undefined) return undefined;
  return Date.parse(predecessor.expiresAt) > nowMs ? predecessor : undefined;
}

/**
 * the only mint whose holders may be handed the current secret: a predecessor
 * comes from rotating a live, unrevoked mint, whereas any older mint may be one
 * a revoke and re-mint replaced
 */
export function deliverablePredecessor(
  token: EnrollmentToken,
  nowMs: number = Date.now(),
): TokenPredecessor | undefined {
  if (
    token.state === "revoked" || token.state === "expired" ||
    isExpired(token, nowMs)
  ) {
    return undefined;
  }
  return livePredecessor(token, nowMs);
}

/** why a token admits nobody, before any secret is read; null when it is open */
export function enrollmentTokenClosed(
  token: EnrollmentToken,
  nowMs: number,
): "revoked" | "expired" | null {
  if (token.state === "revoked") return "revoked";
  if (token.state === "expired" || isExpired(token, nowMs)) return "expired";
  return null;
}

/**
 * only a predecessor key a concurrent rotation deleted is no match: no match is
 * a permanent refusal, so any other read failure must stay retryable
 */
export async function presentedTokenMint(
  token: EnrollmentToken,
  presented: string,
  nowMs: number,
  readSecret: (secretKey: string) => Promise<string>,
): Promise<{ mint: string; current: boolean } | null> {
  const secret = await readSecret(token.secretKey);
  if (timingSafeEqual(secret, presented)) {
    return { mint: token.createdAt, current: true };
  }
  const predecessor = livePredecessor(token, nowMs);
  if (predecessor === undefined) return null;
  const previous = await readSecret(predecessor.secretKey).catch(
    (error: unknown) => {
      if (isSecretNotFoundError(error)) return null;
      throw error;
    },
  );
  if (previous === null || !timingSafeEqual(previous, presented)) return null;
  return { mint: predecessor.createdAt, current: false };
}

/** a machine already bound re-authenticates; a new one needs a free slot */
export function admitsMachine(
  token: EnrollmentToken,
  machineId: string,
): boolean {
  if (token.bindings.some((b) => b.machineId === machineId)) return true;
  return token.maxEnrollments === "unlimited" ||
    token.bindings.length < token.maxEnrollments;
}

export interface EnrollmentMint {
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** the mint a bound machine last redeemed, and the deadline that mint carries */
export function enrollmentMintFor(
  token: EnrollmentToken,
  machineId: string,
): EnrollmentMint {
  const binding = token.bindings.find((b) => b.machineId === machineId);
  const predecessor = token.predecessor;
  if (
    binding?.mint !== undefined && predecessor !== undefined &&
    sameInstant(binding.mint, predecessor.createdAt)
  ) {
    return {
      createdAt: predecessor.createdAt,
      expiresAt: predecessor.expiresAt,
    };
  }
  return { createdAt: token.createdAt, expiresAt: token.expiresAt };
}

async function deleteSecretBestEffort(
  context: MethodContext,
  vaultName: string,
  secretKey: string,
): Promise<void> {
  const vaultService = context.vaultService;
  try {
    if (vaultService?.supportsDelete(vaultName)) {
      await vaultService.delete(
        vaultName,
        secretKey,
        "model:enrollment-token-retire",
      );
    }
  } catch (error) {
    context.logger.warn(
      "Could not delete retired enrollment token secret {secretKey}: {error}",
      {
        secretKey,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

export type EnrollmentBindingCutoffCause =
  | "revoked"
  | "reminted"
  | "deleted"
  | "expired"
  | "retired";

export type EnrollmentBindingVerdict =
  | { readonly keep: true }
  | { readonly keep: false; readonly cause: EnrollmentBindingCutoffCause };

/**
 * whether a worker enrolled on this mint may stay connected. Minting after a
 * revoke reuses the name, so a newer createdAt is a different credential. Only
 * a rotation's predecessor expires here; the gateway times the current mint.
 */
export function enrollmentTokenBindingVerdict(
  token: EnrollmentToken | null,
  boundCreatedAt: string,
  nowMs: number = Date.now(),
): EnrollmentBindingVerdict {
  if (token === null) {
    return { keep: false, cause: "deleted" };
  }
  if (token.state === "revoked") {
    return { keep: false, cause: "revoked" };
  }
  if (
    token.predecessor !== undefined &&
    sameInstant(token.predecessor.createdAt, boundCreatedAt)
  ) {
    return Date.parse(token.predecessor.expiresAt) > nowMs
      ? { keep: true }
      : { keep: false, cause: "expired" };
  }
  // Only a newer mint is a re-mint; an older record is a stale read of the
  // mint the worker holds, never a reason to cut it off.
  if (Date.parse(token.createdAt) > Date.parse(boundCreatedAt)) {
    // a revoke and re-mint before the rotation also reads as retired here
    const retired = token.predecessor !== undefined &&
      Date.parse(token.predecessor.createdAt) > Date.parse(boundCreatedAt);
    return { keep: false, cause: retired ? "retired" : "reminted" };
  }
  return { keep: true };
}

const MintArgsSchema = z.object({
  durationMs: z.number().int().positive().describe(
    "Token lifetime in milliseconds",
  ),
  vaultName: z.string().min(1).describe(
    "Vault that stores the token plaintext",
  ),
  maxEnrollments: MaxEnrollmentsSchema.default(1),
  labels: TokenLabelsSchema.default({}).describe(
    "Labels every worker enrolled with this token carries; a worker offering another value for one is refused",
  ),
});

async function mint(
  args: z.infer<typeof MintArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  if (!context.vaultService) {
    throw new Error("Minting an enrollment token requires a vault service");
  }
  const existing = await context.readResource!(TOKEN_DATA_NAME);
  let previous: EnrollmentToken | undefined;
  if (existing !== null) {
    previous = EnrollmentTokenSchema.parse(existing);
    if (
      previous.state !== "revoked" && previous.state !== "expired" &&
      !isExpired(previous, Date.now())
    ) {
      throw new Error(
        `Enrollment token '${context.definition.name}' already exists — revoke it or wait for expiry before re-minting`,
      );
    }
  }

  const name = context.definition.name;
  const secretKey = tokenSecretKey(name);
  const plaintext = generateOpaqueToken();
  await context.vaultService.put(args.vaultName, secretKey, plaintext);

  const now = Date.now();
  const token = {
    name,
    state: "unused" as const,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + args.durationMs).toISOString(),
    lifetimeMs: args.durationMs,
    vaultName: args.vaultName,
    secretKey,
    maxEnrollments: args.maxEnrollments,
    labels: args.labels,
    bindings: [] as Binding[],
  };
  const handle = await context.writeResource!("token", TOKEN_DATA_NAME, token);
  // a rotated token's keys are per mint, so a re-mint leaves them behind
  if (previous !== undefined) {
    for (
      const retired of [previous.secretKey, previous.predecessor?.secretKey]
    ) {
      if (retired !== undefined && retired !== secretKey) {
        await deleteSecretBestEffort(context, previous.vaultName, retired);
      }
    }
  }
  return { dataHandles: [handle] };
}

const RedeemArgsSchema = z.object({
  presentedToken: z.string().min(1),
  machineId: z.string().min(1),
  offeredLabels: boundedRecord(z.string(), z.string()).default({}).describe(
    "Labels the enrolling worker offers",
  ),
  reservedLabelKeys: z.array(z.string().min(1)).default([]).describe(
    "Label keys the orchestrator lets only a token supply",
  ),
});

export type RedeemArgs = z.output<typeof RedeemArgsSchema>;

/**
 * null when a re-authentication changes nothing; every refusal throws, with
 * the text the gateway's codes match
 */
export async function redeemedToken(
  name: string,
  token: EnrollmentToken,
  args: RedeemArgs,
  now: Date,
  readSecret: (secretKey: string) => Promise<string>,
): Promise<EnrollmentToken | null> {
  const closed = enrollmentTokenClosed(token, now.getTime());
  if (closed === "revoked") {
    throw new Error(`Enrollment token '${name}' has been revoked`);
  }
  if (closed === "expired") {
    throw new Error(`Enrollment token '${name}' has expired`);
  }

  const opened = await presentedTokenMint(
    token,
    args.presentedToken,
    now.getTime(),
    readSecret,
  );
  if (opened === null) {
    throw new Error(`Enrollment token '${name}' does not match`);
  }
  const { mint, current: matchesCurrent } = opened;

  // after the secret matches, so bound labels and reserved keys reach only a
  // holder; before any binding write, so a refusal spends no enrollment
  const refusal = workerLabelRefusal(
    token,
    args.offeredLabels ?? {},
    args.reservedLabelKeys ?? [],
  );
  if (refusal !== undefined) {
    throw new Error(labelRefusalMessage(name, refusal));
  }

  const existingBinding = token.bindings.find(
    (b) => b.machineId === args.machineId,
  );
  if (existingBinding) {
    if (sameInstant(existingBinding.mint ?? token.createdAt, mint)) {
      return null;
    }
    return {
      ...token,
      bindings: token.bindings.map((b) =>
        b.machineId === args.machineId ? { ...b, mint } : b
      ),
    };
  }

  if (!admitsMachine(token, args.machineId)) {
    throw new Error(
      `Enrollment token '${name}': enrollment allowance exhausted`,
    );
  }

  return {
    ...token,
    state: "enrolled",
    bindings: [
      ...token.bindings,
      {
        machineId: args.machineId,
        enrolledAt: now.toISOString(),
        ...(matchesCurrent ? {} : { mint }),
      },
    ],
  };
}

async function redeem(
  args: z.infer<typeof RedeemArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const vaultService = context.vaultService;
  if (!vaultService) {
    throw new Error("Redeeming an enrollment token requires a vault service");
  }
  const token = await readToken(context);
  const next = await redeemedToken(
    context.definition.name,
    token,
    args,
    new Date(),
    (secretKey) =>
      vaultService.get(
        token.vaultName,
        secretKey,
        ENROLLMENT_TOKEN_REDEEM_PURPOSE,
      ),
  );
  if (next === null) return { dataHandles: [] };
  const handle = await context.writeResource!("token", TOKEN_DATA_NAME, next);
  return { dataHandles: [handle] };
}

const PruneBindingsArgsSchema = z.object({
  machineIds: z.array(z.string().min(1)).min(1).describe(
    "Machine IDs whose bindings should be removed",
  ),
});

async function pruneBindings(
  args: z.infer<typeof PruneBindingsArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const token = await readToken(context);
  if (token.state === "unused") {
    throw new Error(
      `Enrollment token '${context.definition.name}' is unused — nothing to prune`,
    );
  }
  const idSet = new Set(args.machineIds);
  const remaining = token.bindings.filter((b) => !idSet.has(b.machineId));
  if (remaining.length === token.bindings.length) {
    return { dataHandles: [] };
  }
  const updated: EnrollmentToken = { ...token, bindings: remaining };
  const handle = await context.writeResource!(
    "token",
    TOKEN_DATA_NAME,
    updated,
  );
  return { dataHandles: [handle] };
}

const RebindArgsSchema = z.object({
  machineIds: z.array(z.string().min(1)).min(1).describe(
    "Machine IDs that saved this mint from a rotation",
  ),
  mint: z.string().datetime().describe(
    "createdAt of the mint the machines now hold",
  ),
});

/**
 * moves bindings forward to a mint the machines saved from a rotation over
 * their own connection; a mint no longer current or predecessor is a no-op
 */
async function rebind(
  args: z.infer<typeof RebindArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const token = await readToken(context);
  if (
    token.state === "revoked" || token.state === "expired" ||
    isExpired(token, Date.now())
  ) {
    return { dataHandles: [] };
  }
  const isLive = sameInstant(args.mint, token.createdAt) ||
    (token.predecessor !== undefined &&
      sameInstant(args.mint, token.predecessor.createdAt));
  if (!isLive) return { dataHandles: [] };
  const mintMs = Date.parse(args.mint);
  const idSet = new Set(args.machineIds);
  let moved = false;
  const bindings = token.bindings.map((b) => {
    if (
      !idSet.has(b.machineId) ||
      Date.parse(b.mint ?? token.createdAt) >= mintMs
    ) {
      return b;
    }
    moved = true;
    return { ...b, mint: args.mint };
  });
  if (!moved) return { dataHandles: [] };
  const handle = await context.writeResource!(
    "token",
    TOKEN_DATA_NAME,
    { ...token, bindings },
  );
  return { dataHandles: [handle] };
}

const EmptyArgsSchema = z.object({});

// serve's 30 s token check plus its 10 s delivery timeout
export const ROTATION_HEADROOM_MS = 40_000;

/** enough of the old secret's remaining time to absorb a late run, too little to compound */
export function rotationCarryOverCapMs(lifetimeMs: number): number {
  return Math.min(
    lifetimeMs,
    Math.max(ROTATION_HEADROOM_MS, Math.floor(lifetimeMs / 10)),
  );
}

const RotateArgsSchema = z.object({
  durationMs: z.number().int().positive().optional().describe(
    "Successor lifetime in milliseconds from now; omitted, the token's lifetime plus the old secret's remaining time, up to a tenth of the lifetime (at least 40 s)",
  ),
});

/**
 * replaces the secret in place: the name, bindings and allowance stay, so the
 * worker keeps its identity; the old mint stays redeemable until its own
 * deadline, clamped to the successor's
 */
async function rotate(
  args: z.infer<typeof RotateArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  if (!context.vaultService) {
    throw new Error("Rotating an enrollment token requires a vault service");
  }
  const token = await readToken(context);
  const name = context.definition.name;
  const now = Date.now();
  if (
    token.state === "revoked" || token.state === "expired" ||
    isExpired(token, now)
  ) {
    throw new Error(
      `Enrollment token '${name}' has ${
        token.state === "revoked" ? "been revoked" : "expired"
      } and cannot be rotated — mint a new one with: swamp worker token create ${name} --duration <duration>`,
    );
  }

  const previousCreatedAtMs = Date.parse(token.createdAt);
  // the cut-off verdict orders mints by createdAt, so the successor must be
  // strictly newer even when two rotations land in one millisecond
  const createdAtMs = Math.max(now, previousCreatedAtMs + 1);
  const lifetimeMs = args.durationMs ?? token.lifetimeMs ??
    Date.parse(token.expiresAt) - previousCreatedAtMs;
  const remainingMs = Date.parse(token.expiresAt) - now;
  // the carried-over margin keeps a schedule one lifetime apart from drifting
  // into an expired token; its cap keeps early rotations from compounding
  const expiresAtMs = args.durationMs !== undefined
    ? createdAtMs + args.durationMs
    : createdAtMs + lifetimeMs +
      Math.min(Math.max(0, remainingMs), rotationCarryOverCapMs(lifetimeMs));

  const secretKey = rotatedTokenSecretKey(name, createdAtMs);
  await context.vaultService.put(
    token.vaultName,
    secretKey,
    generateOpaqueToken(),
  );

  const dropped = token.predecessor;
  const rotated: EnrollmentToken = {
    ...token,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    lifetimeMs,
    secretKey,
    bindings: token.bindings.map((b) => ({
      ...b,
      mint: b.mint ?? token.createdAt,
    })),
    predecessor: {
      createdAt: token.createdAt,
      expiresAt: new Date(
        Math.min(Date.parse(token.expiresAt), expiresAtMs),
      ).toISOString(),
      secretKey: token.secretKey,
    },
  };
  let handle;
  try {
    handle = await context.writeResource!("token", TOKEN_DATA_NAME, rotated);
  } catch (error) {
    await deleteSecretBestEffort(context, token.vaultName, secretKey);
    throw error;
  }
  if (dropped !== undefined && dropped.secretKey !== secretKey) {
    await deleteSecretBestEffort(context, token.vaultName, dropped.secretKey);
  }
  if (remainingMs < ROTATION_HEADROOM_MS) {
    context.logger.warn(
      "Enrollment token {name} was rotated {seconds}s before its old secret expires; a worker that has not received the new token by then is cut off",
      { name, seconds: Math.max(0, Math.round(remainingMs / 1000)) },
    );
  }
  return { dataHandles: [handle] };
}

const ExpireArgsSchema = z.object({
  mint: z.string().datetime().optional().describe(
    "createdAt of the mint that lapsed; omit for the current mint",
  ),
});

async function revoke(
  _args: z.infer<typeof EmptyArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const token = await readToken(context);
  if (token.state === "revoked") {
    return { dataHandles: [] };
  }
  const revoked: EnrollmentToken = {
    ...token,
    state: "revoked",
    revokedAt: new Date().toISOString(),
  };
  const handle = await context.writeResource!(
    "token",
    TOKEN_DATA_NAME,
    revoked,
  );
  return { dataHandles: [handle] };
}

async function expire(
  args: z.infer<typeof ExpireArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const token = await readToken(context);
  if (args.mint !== undefined && !sameInstant(args.mint, token.createdAt)) {
    const predecessor = token.predecessor;
    if (
      predecessor === undefined ||
      !sameInstant(args.mint, predecessor.createdAt)
    ) {
      return { dataHandles: [] };
    }
    const { predecessor: _lapsed, ...current } = token;
    const handle = await context.writeResource!(
      "token",
      TOKEN_DATA_NAME,
      current,
    );
    await deleteSecretBestEffort(
      context,
      token.vaultName,
      predecessor.secretKey,
    );
    return { dataHandles: [handle] };
  }
  if (token.state === "expired" || token.state === "revoked") {
    return { dataHandles: [] };
  }
  const expired: EnrollmentToken = { ...token, state: "expired" };
  const handle = await context.writeResource!(
    "token",
    TOKEN_DATA_NAME,
    expired,
  );
  return { dataHandles: [handle] };
}

export const enrollmentTokenModel: ModelDefinition = defineModel({
  type: ENROLLMENT_TOKEN_MODEL_TYPE,
  version: "2026.11.12.1",
  upgrades: [{
    toVersion: "2026.11.12.1",
    description:
      "Adds token rotation; a token definition has no global arguments to migrate",
    upgradeAttributes: (attributes) => attributes,
  }],
  resources: {
    "token": {
      description:
        "Enrollment token lifecycle (unused → enrolled → expired; revocable)",
      schema: EnrollmentTokenSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    mint: {
      description:
        "Mint a token: write the plaintext to a vault and record the lifecycle aggregate",
      kind: "create",
      arguments: MintArgsSchema,
      execute: mint,
    },
    redeem: {
      description:
        "Redeem at enrollment (appends a binding) or re-authenticate a bound machine",
      kind: "action",
      arguments: RedeemArgsSchema,
      execute: redeem,
    },
    revoke: {
      description: "Invalidate the token before its lifetime expires",
      kind: "action",
      arguments: EmptyArgsSchema,
      execute: revoke,
    },
    rotate: {
      description:
        "Replace the token's secret and lifetime in place, keeping the old secret redeemable until its own expiry",
      kind: "action",
      arguments: RotateArgsSchema,
      execute: rotate,
    },
    expire: {
      description:
        "Record that a mint's lifetime has elapsed (the predecessor's clears it)",
      kind: "action",
      arguments: ExpireArgsSchema,
      execute: expire,
    },
    rebind: {
      description:
        "Move bindings forward to a mint the machines saved from a rotation",
      kind: "action",
      arguments: RebindArgsSchema,
      execute: rebind,
    },
    prune_bindings: {
      description:
        "Remove bindings for specified machine IDs (stale fleet members)",
      kind: "action",
      arguments: PruneBindingsArgsSchema,
      execute: pruneBindings,
    },
  },
});
