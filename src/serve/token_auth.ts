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

import type { DelegationLookup } from "../domain/access/delegation_directory.ts";
import {
  authenticateDelegatedToken,
  delegationLookupFor,
  isDelegatedSecret,
  type OAuthClientAllowed,
} from "./delegated_token_auth.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { withSpan } from "../infrastructure/tracing/tracer.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  type ServerToken,
  ServerTokenSchema,
  ServerTokenSecretMismatchError,
  validateServerToken,
  verifyServerTokenSecret,
} from "../domain/models/access/server_token_model.ts";
import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import { VaultService } from "../domain/vaults/vault_service.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type {
  ActorIdentity,
  AuditEvent,
} from "../domain/serve_audit/audit_event.ts";
import { buildAuditEvent } from "../domain/serve_audit/audit_event_builder.ts";
import { resolveActorIdentity } from "../domain/serve_audit/actor_identity.ts";
import { parsePrincipal, type Principal } from "../domain/access/principal.ts";
import type { TokenAdmissionChecker } from "./token_admission.ts";
import {
  isMintedForMember,
  type MemberMembershipIndex,
  memberMembershipIndexFor,
} from "./member_membership_index.ts";
import { parseClient } from "../domain/access/client.ts";
import { assertAuthenticatablePrincipal } from "../domain/access/service_principal.ts";
import {
  displayPrincipal,
  usernameFromLogin,
  type UsernamesResolved,
} from "./known_usernames.ts";

const logger = getSwampLogger(["serve", "token-auth"]);

// one body whatever the reason, so a refusal never tells a caller whether a
// token name exists; the reason goes to serve's log
export const TOKEN_REFUSED_MESSAGE = "Unauthorized: invalid token";

export function tokenRefusedResponse(): Response {
  return new Response(TOKEN_REFUSED_MESSAGE, { status: 401 });
}

export function tokenRefusedFailure(): Response {
  return Response.json(
    { code: "unauthorized", message: TOKEN_REFUSED_MESSAGE },
    { status: 401 },
  );
}

const TOKEN_DATA_NAME = "token-main";

export interface ServerTokenAuthDeps {
  readonly readToken: (name: string) => Promise<ServerToken>;
  readonly readSecret: (
    vaultName: string,
    secretKey: string,
  ) => Promise<string>;
  readonly now?: () => number;
  /** the directory delegated tokens are checked against, when not registered */
  readonly delegations?: DelegationLookup;
  /** where a minted token borrows its member's memberships, when not registered */
  readonly memberships?: MemberMembershipIndex;
}

/**
 * a token minted for a member carries what the member's own sign-ins on this
 * serve say now, and nothing when there is none or serve cannot tell
 */
async function membershipsOf(
  token: Pick<
    ServerToken,
    "name" | "oauthIdentity" | "principalId" | "collectives" | "groups"
  >,
  index: MemberMembershipIndex | undefined,
): Promise<{ collectives: readonly string[]; groups: readonly string[] }> {
  const own = { collectives: token.collectives, groups: token.groups };
  if (index === undefined) return own;
  if (!isMintedForMember(token)) {
    // a login token in use may be newer than the logins the index read
    if (index.has(token.principalId)) {
      index.forget(token.principalId);
      await index.resolve(token.principalId).catch(() => undefined);
    }
    return own;
  }
  try {
    const live = (await index.resolve(token.principalId)).live;
    return { collectives: live?.collectives ?? [], groups: live?.groups ?? [] };
  } catch (error) {
    logger.warn(
      "Could not read the sign-ins token {name} takes its collectives and groups from; it carries none until serve can: {error}",
      {
        name: token.name,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return { collectives: [], groups: [] };
  }
}

export interface TokenAuthAuditContext {
  readonly emitter?: Pick<AuditEmitter, "emit">;
  readonly instanceId?: string;
  readonly sourceIp?: string;
  readonly requestId?: string;
  readonly ingress?: string;
  /** the resource an MCP sign-in's token is bound to; only /mcp passes one */
  readonly audience?: string;
  /** whether an MCP sign-in's app is still on this node's allowlist */
  readonly oauthClientAllowed?: OAuthClientAllowed;
  readonly resolvedUserNames?: Readonly<Record<string, string>>;
  readonly onUsernamesResolved?: UsernamesResolved;
}

/**
 * a distinct type, so a caller can tell a deleted token from a datastore
 * failure whose message happens to say does not exist
 */
export class ServerTokenNotFoundError extends Error {
  constructor(name: string) {
    super(`Server token '${name}' does not exist — mint it first`);
    this.name = "ServerTokenNotFoundError";
  }
}

/**
 * upgrade authentication and open-session revalidation both read here, so they
 * always agree on a token's state
 */
export async function readServerTokenRecord(
  repoContext: RepositoryContext,
  name: string,
): Promise<ServerToken> {
  const definition = await repoContext.definitionRepo.findByName(
    SERVER_TOKEN_MODEL_TYPE,
    name,
  );
  if (definition === null) {
    throw new ServerTokenNotFoundError(name);
  }
  const content = await repoContext.unifiedDataRepo.getContent(
    SERVER_TOKEN_MODEL_TYPE,
    definition.id,
    TOKEN_DATA_NAME,
  );
  if (content === null) {
    throw new ServerTokenNotFoundError(name);
  }
  return ServerTokenSchema.parse(
    JSON.parse(new TextDecoder().decode(content)),
  );
}

export async function createServerTokenAuthDeps(
  repoDir: string,
  repoContext: RepositoryContext,
): Promise<ServerTokenAuthDeps> {
  const vaultService = await VaultService.fromRepository(repoDir);
  return {
    readToken: (name) => readServerTokenRecord(repoContext, name),
    readSecret: (vaultName, secretKey) =>
      vaultService.get(
        vaultName,
        secretKey,
        "model:server-token-verify",
      ),
  };
}

// when a record's vault secret last matched its fingerprint; no secret is
// kept. The record is read every request, so revocation and expiry act at once
const vaultMatches = new Map<string, number>();
const MAX_VAULT_MATCHES = 1024;
// bounds how long a vault secret edited by hand, outside a re-mint, still
// verifies its old value
const VAULT_MATCH_TTL_MS = 60_000;

function vaultMatchedRecently(key: string, nowMs: number): boolean {
  const atMs = vaultMatches.get(key);
  if (atMs === undefined) return false;
  if (nowMs - atMs >= VAULT_MATCH_TTL_MS) {
    vaultMatches.delete(key);
    return false;
  }
  return true;
}

function vaultMatchKey(
  repoDir: string,
  token: ServerToken,
): string | undefined {
  if (token.secretFingerprint === undefined) return undefined;
  return JSON.stringify([
    repoDir,
    token.name,
    token.vaultName,
    token.secretKey,
    token.secretFingerprint,
  ]);
}

function rememberVaultMatch(key: string, nowMs: number): void {
  vaultMatches.delete(key);
  vaultMatches.set(key, nowMs);
  if (vaultMatches.size > MAX_VAULT_MATCHES) {
    const oldest = vaultMatches.keys().next().value;
    if (oldest !== undefined) vaultMatches.delete(oldest);
  }
}

/** what a refusal log says about the node, so a refusal can be traced to it */
export interface TokenRefusalNodeState {
  readonly uptimeSeconds: number;
  readonly ready: boolean;
  readonly role: string;
  readonly catchUp?: unknown;
}

let nodeState: (() => TokenRefusalNodeState) | undefined;

/**
 * replaces this cache's copy of a token record with the datastore's when that
 * one pairs with the secret; true when it did
 */
export type ServerTokenRecordRefresh = (
  name: string,
  secret: string,
) => Promise<boolean>;

const tokenRecordRefresh = processRuntimeSlot(() => ({
  refresh: undefined as ServerTokenRecordRefresh | undefined,
}));

export function setServerTokenRecordRefresh(
  refresh: ServerTokenRecordRefresh | undefined,
): void {
  tokenRecordRefresh().refresh = refresh;
}

export function setTokenRefusalNodeState(
  state: (() => TokenRefusalNodeState) | undefined,
): void {
  nodeState = state;
}

function describeNode(): TokenRefusalNodeState | null {
  try {
    return nodeState?.() ?? null;
  } catch {
    return null;
  }
}

export function splitServerToken(
  presented: string,
): { name: string; secret: string } | null {
  const dot = presented.indexOf(".");
  if (dot <= 0 || dot === presented.length - 1) {
    return null;
  }
  return { name: presented.slice(0, dot), secret: presented.slice(dot + 1) };
}

export type WebSocketTokenTransport =
  | "bearer"
  | "subprotocol"
  | "query";

export interface ExtractedWebSocketToken {
  token: string;
  transport: WebSocketTokenTransport;
}

const BEARER_PREFIX_LEN = "Bearer ".length;
const SUBPROTOCOL_PREFIX = "bearer.";

/**
 * Reads the one dashboard session credential from a request cookie header.
 * Duplicate and malformed cookies are rejected instead of selecting an
 * attacker-controlled value by position.
 */
export function extractDashboardSessionId(
  req: Request,
  cookieName: string,
): string | null {
  const cookie = req.headers.get("cookie");
  if (cookie === null) return null;

  let sessionId: string | null = null;
  for (const entry of cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const name = entry.slice(0, separator).trim();
    if (name !== cookieName) continue;
    if (sessionId !== null) return null;

    try {
      const candidate = decodeURIComponent(entry.slice(separator + 1));
      if (candidate.length === 0) return null;
      sessionId = candidate;
    } catch {
      return null;
    }
  }
  return sessionId;
}

export function extractWebSocketToken(
  req: Request,
): ExtractedWebSocketToken | null {
  const authHeader = req.headers.get("authorization");
  if (
    authHeader !== null &&
    authHeader.slice(0, BEARER_PREFIX_LEN).toLowerCase() === "bearer "
  ) {
    const token = authHeader.slice(BEARER_PREFIX_LEN);
    if (token.length > 0) {
      return { token, transport: "bearer" };
    }
  }

  const protocols = req.headers.get("sec-websocket-protocol");
  if (protocols !== null) {
    for (const entry of protocols.split(",")) {
      const trimmed = entry.trim();
      if (trimmed.startsWith(SUBPROTOCOL_PREFIX)) {
        const token = trimmed.slice(SUBPROTOCOL_PREFIX.length);
        if (token.length > 0) {
          return { token, transport: "subprotocol" };
        }
      }
    }
  }

  const url = new URL(req.url);
  const tokenParam = url.searchParams.get("token");
  if (tokenParam !== null && tokenParam.length > 0) {
    return { token: tokenParam, transport: "query" };
  }

  return null;
}

export type TokenAuthRejectionReason =
  | "expired"
  | "revoked"
  | "secret-mismatch"
  | "mispaired-secret"
  | "invalid-principal"
  | "invalid-client"
  | "not-admitted"
  | "no-definition"
  | "invalid-format"
  | "vault-error"
  | "unknown";

export type ServerTokenAuthResult =
  | {
    ok: true;
    principalId: string;
    collectives: readonly string[];
    groups: readonly string[];
    tokenName: string;
    /**
     * The token record's `createdAt`. Rotation rewrites it, so it identifies
     * which mint of the name a session was opened with.
     */
    tokenCreatedAt: string;
    /**
     * who the OAuth provider said the user was at login; absent on tokens
     * minted any other way
     */
    oauthIdentity?: ActorIdentity;
    /** how serve issued the token; absent when the token records none */
    client?: string;
    delegation?: string;
    /** a delegated access token's expiry: a session it opened closes then */
    sessionExpiresAt?: string;
    /** the server token record's expiry; absent on a delegated token */
    tokenExpiresAt?: string;
  }
  | { ok: false; error: string; reason: TokenAuthRejectionReason };

export interface DashboardSessionTokenBinding {
  readonly tokenName: string;
  readonly tokenCreatedAt: string;
}

export function classifyRedeemError(message: string): TokenAuthRejectionReason {
  if (message.includes("has expired")) return "expired";
  if (message.includes("has been revoked")) return "revoked";
  if (message.includes("come from different mints")) return "mispaired-secret";
  if (message.includes("does not match")) return "secret-mismatch";
  if (message.includes("does not exist")) return "no-definition";
  if (message.includes("Invalid token format")) return "invalid-format";
  if (
    message.includes("not found") || message.includes("Vault") ||
    message.includes("vault")
  ) {
    return "vault-error";
  }
  return "unknown";
}

export function shouldInvalidateDashboardSession(
  reason: TokenAuthRejectionReason,
): boolean {
  return reason === "expired" || reason === "revoked" ||
    reason === "invalid-principal" || reason === "invalid-client" ||
    reason === "no-definition";
}

/**
 * authentication is read-only; explicit model redeem calls keep their
 * lastUsedAt update
 */
const MAX_TOKEN_LENGTH = 512;

export async function authenticateServerToken(
  presented: string,
  repoDir: string,
  repoContext: RepositoryContext,
  admission: TokenAdmissionChecker | null,
  auditContext?: TokenAuthAuditContext,
  authDeps?: ServerTokenAuthDeps,
): Promise<ServerTokenAuthResult> {
  if (presented.length > MAX_TOKEN_LENGTH) {
    logger.warn(
      "Token authentication refused (invalid-format): {length} characters, over the {max} limit",
      { length: presented.length, max: MAX_TOKEN_LENGTH },
    );
    return {
      ok: false,
      error: "Token exceeds maximum length",
      reason: "invalid-format",
    };
  }

  if (isDelegatedSecret(presented)) {
    const delegated = await authenticateDelegatedToken(
      presented,
      authDeps?.delegations ?? delegationLookupFor(repoContext),
      authDeps?.now?.() ?? Date.now(),
      auditContext?.audience,
      auditContext?.oauthClientAllowed,
    );
    if (!delegated.ok) return delegated;
    if (admission !== null) {
      const result = admission.delegation({
        sub: delegated.principalId.slice("user:".length),
        collectives: delegated.collectives,
      });
      if (!result.admitted) {
        return refuseNotAdmitted(
          auditContext,
          delegated.tokenName,
          delegated.principalId,
          delegated.client,
          result.reason,
        );
      }
    }
    const { accessExpiresAt, ...rest } = delegated;
    return { ...rest, sessionExpiresAt: accessExpiresAt };
  }

  const split = splitServerToken(presented);
  if (split === null) {
    logger.warn(
      "Token authentication refused (invalid-format): {length} characters, not <name>.<secret>",
      { length: presented.length },
    );
    return {
      ok: false,
      error: "Invalid token format: expected <name>.<secret>",
      reason: "invalid-format",
    };
  }

  try {
    const deps = authDeps ??
      await withSpan(
        "swamp.serve.token_auth.deps",
        {},
        () => createServerTokenAuthDeps(repoDir, repoContext),
      );
    let token = await withSpan(
      "swamp.serve.token_auth.read_token",
      {},
      () => deps.readToken(split.name),
    );
    const nowMs = deps.now?.() ?? Date.now();
    validateServerToken(token, split.name, presented, nowMs);
    let matchKey = vaultMatchKey(repoDir, token);
    if (matchKey !== undefined && vaultMatchedRecently(matchKey, nowMs)) {
      // the vault's secret matched this fingerprint: the presented one must too,
      // and a miss is refused as the vault comparison refuses it
      try {
        await verifyServerTokenSecret(token, split.secret);
      } catch (error) {
        if (!(error instanceof ServerTokenSecretMismatchError)) throw error;
        throw new Error(`Server token '${split.name}' does not match`);
      }
    } else {
      const secret = await withSpan(
        "swamp.serve.token_auth.read_secret",
        {},
        () => deps.readSecret(token.vaultName, token.secretKey),
      );
      validateServerToken(token, split.name, presented, nowMs, secret);
      // the presented secret is the vault's; it must also be the one this
      // record was minted with, or the credential would authenticate as another
      // mint's principal
      try {
        await verifyServerTokenSecret(token, secret);
      } catch (error) {
        const refresh = tokenRecordRefresh().refresh;
        if (!(error instanceof ServerTokenSecretMismatchError) || !refresh) {
          throw error;
        }
        // a peer writing the same version can leave this cache another mint's record
        if (!await refresh(split.name, secret).catch(() => false)) throw error;
        token = await deps.readToken(split.name);
        validateServerToken(token, split.name, presented, nowMs, secret);
        await verifyServerTokenSecret(token, secret);
        matchKey = vaultMatchKey(repoDir, token);
      }
      if (matchKey !== undefined) rememberVaultMatch(matchKey, nowMs);
    }

    // every caller parses the principal after authentication, so a stored
    // principal that does not parse (hand-edited, or minted before validation)
    // is a rejection, not a crash. A service principal never authenticates
    let principal: Principal;
    try {
      principal = parsePrincipal(token.principalId);
      assertAuthenticatablePrincipal(principal);
    } catch (error) {
      logger.warn(
        "Token authentication rejected for {name} (invalid-principal): {error}",
        {
          name: split.name,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return {
        ok: false,
        error: "Authentication failed",
        reason: "invalid-principal",
      };
    }

    if (!hasValidClient(token)) {
      return {
        ok: false,
        error: "Authentication failed",
        reason: "invalid-client",
      };
    }

    const refused = await admissionRefusal(
      admission,
      auditContext,
      split.name,
      token,
    );
    if (refused) return refused;

    const memberships = await membershipsOf(
      token,
      deps.memberships ?? memberMembershipIndexFor(repoContext),
    );
    rememberTokenUsername(auditContext, token);
    emitTokenUseAuditEvent(auditContext, split.name, principal, token);
    logger.info("Authenticated token {name} as {principal}", {
      name: split.name,
      principal: token.principalId,
    });
    return {
      ok: true,
      principalId: token.principalId,
      collectives: memberships.collectives,
      groups: memberships.groups,
      tokenName: split.name,
      tokenCreatedAt: token.createdAt,
      tokenExpiresAt: token.expiresAt,
      ...(token.oauthIdentity ? { oauthIdentity: token.oauthIdentity } : {}),
      ...(token.client !== undefined ? { client: token.client } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = classifyRedeemError(message);
    logger.warn(
      "Token authentication failed for {name} ({reason}): {error}; node: {node}",
      { name: split.name, reason, error: message, node: describeNode() },
    );
    return { ok: false, error: "Authentication failed", reason };
  }
}

/**
 * Authenticates an opaque dashboard-session reference without reading or
 * reconstructing a server-token bearer secret. The referenced mint must still
 * be active, unexpired, and identical to the one that created the session.
 */
export async function authenticateDashboardSession(
  binding: DashboardSessionTokenBinding,
  repoContext: RepositoryContext,
  admission: TokenAdmissionChecker | null,
  auditContext?: TokenAuthAuditContext,
): Promise<ServerTokenAuthResult> {
  try {
    const token = await readServerTokenRecord(repoContext, binding.tokenName);
    validateServerToken(
      token,
      binding.tokenName,
      `${binding.tokenName}.dashboard-session`,
      Date.now(),
    );
    if (token.createdAt !== binding.tokenCreatedAt) {
      return {
        ok: false,
        error: "Dashboard session references a rotated token",
        reason: "revoked",
      };
    }
    let principal: Principal;
    try {
      principal = parsePrincipal(token.principalId);
      assertAuthenticatablePrincipal(principal);
    } catch (error) {
      logger.warn(
        "Dashboard session authentication rejected for {name} (invalid-principal): {error}",
        {
          name: binding.tokenName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return {
        ok: false,
        error: "Authentication failed",
        reason: "invalid-principal",
      };
    }
    if (!hasValidClient(token)) {
      return {
        ok: false,
        error: "Authentication failed",
        reason: "invalid-client",
      };
    }
    const refused = await admissionRefusal(
      admission,
      auditContext,
      binding.tokenName,
      token,
    );
    if (refused) return refused;
    const memberships = await membershipsOf(
      token,
      memberMembershipIndexFor(repoContext),
    );
    rememberTokenUsername(auditContext, token);
    emitTokenUseAuditEvent(auditContext, binding.tokenName, principal, token);
    return {
      ok: true,
      principalId: token.principalId,
      collectives: memberships.collectives,
      groups: memberships.groups,
      tokenName: binding.tokenName,
      tokenCreatedAt: token.createdAt,
      tokenExpiresAt: token.expiresAt,
      ...(token.oauthIdentity ? { oauthIdentity: token.oauthIdentity } : {}),
      ...(token.client !== undefined ? { client: token.client } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = classifyRedeemError(message);
    logger.warn(
      "Dashboard session authentication failed for {name} ({reason}): {error}",
      { name: binding.tokenName, reason, error: message },
    );
    return { ok: false, error: "Authentication failed", reason };
  }
}

function hasValidClient(token: ServerToken): boolean {
  if (token.client === undefined) return true;
  try {
    parseClient(token.client);
    return true;
  } catch (error) {
    logger.warn(
      "Token authentication rejected for {name} (invalid-client): {error}",
      {
        name: token.name,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return false;
  }
}

/**
 * a token minted by a login on another replica, or before this serve started,
 * then names its user everywhere this serve names a caller
 */
function rememberTokenUsername(
  auditContext: TokenAuthAuditContext | undefined,
  token: ServerToken,
): void {
  const learned = usernameFromLogin(token.principalId, token.oauthIdentity);
  if (Object.keys(learned).length > 0) {
    auditContext?.onUsernamesResolved?.(learned);
  }
}

function emitTokenUseAuditEvent(
  auditContext: TokenAuthAuditContext | undefined,
  tokenName: string,
  principal: Principal,
  token: ServerToken,
): void {
  if (!auditContext?.emitter) return;
  try {
    const event: AuditEvent = buildAuditEvent({
      instanceId: auditContext.instanceId ?? "unknown",
      category: "auth",
      stage: "response",
      outcome: "success",
      action: "auth.token.used",
      resourceKind: "server-token",
      resourceName: tokenName,
      principalKind: principal.kind,
      principalId: principal.id,
      initiatedBy: displayPrincipal(principal, auditContext.resolvedUserNames),
      actor: resolveActorIdentity(
        principal,
        auditContext.resolvedUserNames,
        token.oauthIdentity,
      ),
      client: token.client,
      sourceIp: auditContext.sourceIp ?? "unknown",
      requestId: auditContext.requestId ?? crypto.randomUUID(),
      detail: auditContext.ingress,
    });
    auditContext.emitter.emit(event);
  } catch (error) {
    logger.warn("Failed to emit server-token auth audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function admissionRefusal(
  admission: TokenAdmissionChecker | null,
  auditContext: TokenAuthAuditContext | undefined,
  tokenName: string,
  token: ServerToken,
): Promise<ServerTokenAuthResult | undefined> {
  if (admission === null) return undefined;
  const result = await admission.serverToken(token);
  if (result.admitted) return undefined;
  if (result.unavailable) {
    // nobody was denied on the lists, so this is a transient refusal, not an audited denial
    logger.warn(
      "Token authentication refused for {name} (vault-error): {reason}",
      { name: tokenName, reason: result.reason },
    );
    return { ok: false, error: "Authentication failed", reason: "vault-error" };
  }
  return refuseNotAdmitted(
    auditContext,
    tokenName,
    token.principalId,
    token.client,
    result.reason,
  );
}

/** a denial, not a revocation: re-admitting the person makes it work again */
function refuseNotAdmitted(
  auditContext: TokenAuthAuditContext | undefined,
  tokenName: string,
  principalId: string,
  client: string | undefined,
  reason: string,
): ServerTokenAuthResult {
  logger.warn(
    "Token authentication refused for {name} (not-admitted): {reason}",
    { name: tokenName, reason },
  );
  if (auditContext?.emitter) {
    try {
      const principal = parsePrincipal(principalId);
      auditContext.emitter.emit(buildAuditEvent({
        instanceId: auditContext.instanceId ?? "unknown",
        category: "auth",
        stage: "response",
        outcome: "denied",
        action: "auth.token.not_admitted",
        resourceKind: "server-token",
        resourceName: tokenName,
        principalKind: principal.kind,
        principalId: principal.id,
        initiatedBy: displayPrincipal(
          principal,
          auditContext.resolvedUserNames,
        ),
        client,
        sourceIp: auditContext.sourceIp ?? "unknown",
        requestId: auditContext.requestId ?? crypto.randomUUID(),
        detail: reason,
      }));
    } catch (error) {
      logger.warn("Failed to emit token admission audit event: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { ok: false, error: "Authentication failed", reason: "not-admitted" };
}
