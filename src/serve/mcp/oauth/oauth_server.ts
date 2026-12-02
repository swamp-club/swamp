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
import {
  accessTokenHeld,
  type CodeExchangeOutcome,
  delegationStanding,
  endDelegation,
  exchangeAuthorizationCode,
  isFinalPhase,
  issueAuthorizationCode,
  narrowDelegationCeiling,
  refreshDelegation,
  type RefreshRefusalReason,
  refuseDelegation,
  rotateOAuthRefresh,
  type RotateOutcome,
} from "../../../domain/access/delegation.ts";
import type { Ceiling } from "../../../domain/access/ceiling.ts";
import {
  delegatedSecretHash,
  delegatedSecretMatches,
  parseDelegatedSecret,
} from "../../../domain/access/delegated_token.ts";
import {
  type McpOAuthClientPolicy,
  mcpOAuthIntegrationId,
} from "../../../domain/access/mcp_oauth_client_policy.ts";
import { isLoopbackHost } from "../../../domain/serve/loopback.ts";
import type { DelegationRecord } from "../../../domain/models/access/delegation_model.ts";
import { getSwampLogger } from "../../../infrastructure/logging/logger.ts";
import { DELEGATION_OAUTH_CAPABILITY } from "../../delegation_capability_check.ts";
import { startDelegationLink } from "../../delegation_link_starter.ts";
import type { DelegationRouteDeps } from "../../delegation_routes.ts";
import {
  followerHttpForward,
  followerRefusal,
} from "../../follower_requests.ts";
import {
  checkIpBurst,
  failedAttemptKey,
  limitFailedAttempts,
  networkOf,
  PrincipalRateLimiter,
} from "../../rate_limiter.ts";
import { readBodyWithLimit } from "../../webhook.ts";
import type { ClientMetadataFetcher } from "./client_metadata_document.ts";
import { errorPage, refusalPage, waitPage } from "./consent_wait_page.ts";
import type { McpOAuthIntegrations } from "./mcp_oauth_integrations.ts";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  authorizationServerMetadata,
  type BaseUrlPolicy,
  forwardedServeBase,
  MCP_OAUTH_SCOPE,
  metadataResponse,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CONSENT_RETURN_PATH,
  OAUTH_ISSUER_HEADER,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  protectedResourceMetadata,
  type ServeBase,
  serveBaseOf,
} from "./oauth_metadata.ts";
import {
  clientSecretMatches,
  registeredClientId,
  resolveClient,
  type ResolvedClient,
} from "./oauth_clients.ts";
import { MCP_PATH } from "../../protocol.ts";

const logger = getSwampLogger(["serve", "mcp", "oauth"]);

const MAX_FORM_BYTES = 16 * 1024;
export const MAX_PENDING_SIGN_INS_PER_CLIENT = 200;
export const AUTHORIZE_STARTS_PER_MINUTE = 10;

export interface McpOAuthServerDeps {
  /** mcp on and auth mode oauth, read per request */
  readonly enabled: () => boolean;
  readonly policy: () => McpOAuthClientPolicy;
  readonly baseUrl: () => BaseUrlPolicy;
  readonly fetcher: ClientMetadataFetcher;
  readonly integrations: McpOAuthIntegrations;
  readonly links: DelegationRouteDeps;
  /** the leader's link service moving one sign-in on now */
  readonly advance?: (id: string) => Promise<DelegationRecord | null>;
  /** an app refused before any sign-in exists: what an operator needs to allow it */
  readonly onClientRefused?: (refusal: ClientRefusal) => void;
}

export interface ClientRefusal {
  readonly stage: "register" | "authorize";
  readonly reason: string;
  readonly clientId?: string;
  readonly redirectUris: readonly string[];
  readonly sourceIp: string;
}

// what a refusal echoes back is the caller's own text, so it is bounded
function bounded(value: string): string {
  return value.length > 512 ? `${value.slice(0, 512)}…` : value;
}

const RegisterBodySchema = z.object({
  redirect_uris: z.array(z.string().max(512)).min(1).max(20),
  client_name: z.string().max(200).optional(),
});

type Form = Record<string, string>;

function oauthError(
  status: number,
  error: string,
  description: string,
  reason?: string,
): Response {
  return Response.json(
    {
      error,
      error_description: description,
      ...(reason !== undefined ? { reason } : {}),
    },
    { status, headers: { "cache-control": "no-store", pragma: "no-cache" } },
  );
}

function notFound(): Response {
  return Response.json({ code: "not_found", message: "Not found" }, {
    status: 404,
  });
}

/** every redirect to the app names the issuer, errors included (RFC 9207) */
export function redirectWith(
  redirect: string,
  params: Record<string, string | undefined>,
  issuer: string,
): string {
  const url = new URL(redirect);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  url.searchParams.set("iss", issuer);
  return url.toString();
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store" },
  });
}

function basicCredentials(
  req: Request,
): { id: string; secret: string } | null {
  const header = req.headers.get("authorization");
  if (header === null || !/^basic /i.test(header)) return null;
  let decoded: string;
  try {
    decoded = atob(header.slice(6).trim());
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  try {
    // RFC 6749 2.3.1: each part is form-url-encoded before Basic encoding
    return {
      id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " ")),
      secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, " ")),
    };
  } catch {
    return null;
  }
}

async function readForm(req: Request): Promise<Form | null> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return null;
  }
  const bytes = await readBodyWithLimit(req, MAX_FORM_BYTES);
  if (bytes === null) return null;
  const params = new URLSearchParams(new TextDecoder().decode(bytes));
  const form: Form = {};
  for (const [key, value] of params) {
    // a repeated parameter is refused (RFC 6749 3.2)
    if (key in form) return null;
    form[key] = value;
  }
  return form;
}

function expiresIn(accessExpiresAt: string, nowMs: number): number {
  return Math.max(1, Math.round((Date.parse(accessExpiresAt) - nowMs) / 1000));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function isLocalRedirect(redirect: string): boolean {
  try {
    const url = new URL(redirect);
    return url.protocol === "http:" && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

const ENDED_MESSAGES: Record<string, string> = {
  abandoned:
    "This sign-in waited too long without its page open, so it was ended. Start again from the app.",
  replaced: "A newer sign-in replaced this one. Start again from the app.",
  code_reused:
    "This sign-in was ended because its code was used twice. Start again from the app.",
  refresh_reused:
    "This sign-in was ended because an old refresh token was used again. Start again from the app.",
  revoked: "This sign-in was revoked. Start again from the app.",
};

/** the leader alone decides anything that writes; a follower forwards it */
export class McpOAuthServer {
  readonly #deps: McpOAuthServerDeps;
  readonly #startLimiter = new PrincipalRateLimiter({
    burst: AUTHORIZE_STARTS_PER_MINUTE,
    perMinute: AUTHORIZE_STARTS_PER_MINUTE,
  });
  // each unknown document URL is an outbound fetch, so they are limited per address
  readonly #fetchLimiter = new PrincipalRateLimiter({
    burst: AUTHORIZE_STARTS_PER_MINUTE,
    perMinute: AUTHORIZE_STARTS_PER_MINUTE,
  });
  readonly #refusalLimiter = new PrincipalRateLimiter({
    burst: AUTHORIZE_STARTS_PER_MINUTE,
    perMinute: AUTHORIZE_STARTS_PER_MINUTE,
  });
  // each return-token check is a call to swamp-club on the serve's credential
  readonly #redeemLimiter = new PrincipalRateLimiter({
    burst: AUTHORIZE_STARTS_PER_MINUTE,
    perMinute: AUTHORIZE_STARTS_PER_MINUTE,
  });

  constructor(deps: McpOAuthServerDeps) {
    this.#deps = deps;
  }

  async handle(
    req: Request,
    sourceIp: string,
    context: { readonly fromTeamPeer?: boolean } = {},
  ): Promise<Response | null> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!isOAuthPath(path)) return null;
    if (!this.#deps.enabled()) return notFound();
    const base =
      (context.fromTeamPeer === true ? forwardedServeBase(req) : null) ??
        serveBaseOf(req, this.#deps.baseUrl());
    if (base === null) return notFound();
    if (
      path === PROTECTED_RESOURCE_METADATA_PATH ||
      path === `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`
    ) {
      return req.method === "GET"
        ? metadataResponse(protectedResourceMetadata(base))
        : oauthError(405, "invalid_request", "Use GET");
    }
    if (path === AUTHORIZATION_SERVER_METADATA_PATH) {
      return req.method === "GET"
        ? metadataResponse(authorizationServerMetadata(base))
        : oauthError(405, "invalid_request", "Use GET");
    }
    switch (path) {
      case OAUTH_REGISTER_PATH:
        return req.method === "POST"
          ? await this.#register(req, sourceIp)
          : oauthError(405, "invalid_request", "Use POST");
      case OAUTH_AUTHORIZE_PATH:
        return req.method === "GET"
          ? await this.#authorize(req, url, base, sourceIp)
          : oauthError(405, "invalid_request", "Use GET");
      case OAUTH_CONSENT_RETURN_PATH:
        return req.method === "GET"
          ? await this.#consentReturn(req, url, base, sourceIp)
          : oauthError(405, "invalid_request", "Use GET");
      case OAUTH_TOKEN_PATH:
        return req.method === "POST"
          ? await this.#token(req, base, sourceIp)
          : oauthError(405, "invalid_request", "Use POST");
      case OAUTH_REVOKE_PATH:
        return req.method === "POST"
          ? await this.#revoke(req, base, sourceIp)
          : oauthError(405, "invalid_request", "Use POST");
    }
    return notFound();
  }

  #forward(
    type: string,
    req: Request,
    base: ServeBase,
    sourceIp: string,
  ): Promise<Response> | undefined {
    // building the forwarded request takes the body, so only when it goes on
    if (followerRefusal(type, this.#deps.links.followerGate) === undefined) {
      return undefined;
    }
    const headers = new Headers(req.headers);
    headers.set(OAUTH_ISSUER_HEADER, base.issuer);
    // the leader limits per caller, so it must see the caller, not this node
    return followerHttpForward(
      type,
      new Request(req, { headers }),
      {
        followerGate: this.#deps.links.followerGate,
        leaderLink: this.#deps.links.leaderLink,
      },
      { clientIp: sourceIp, nameLeader: false },
    );
  }

  /** limited per address apart from starts, so refusals can't flood log and audit */
  #clientRefused(refusal: ClientRefusal): void {
    if (
      !this.#refusalLimiter.check(
        networkOf(refusal.sourceIp),
        this.#now(),
      ).allowed
    ) {
      return;
    }
    const clientId = bounded(refusal.clientId ?? "");
    const redirects = refusal.redirectUris.slice(0, 5).map(bounded);
    logger.warn(
      "MCP {stage} refused: {reason}; client_id {clientId}, redirect_uri {redirects}",
      { stage: refusal.stage, reason: refusal.reason, clientId, redirects },
    );
    this.#deps.onClientRefused?.({
      ...refusal,
      clientId,
      redirectUris: redirects,
    });
  }

  #now(): number {
    return this.#deps.links.now?.() ?? Date.now();
  }

  /** RFC 7591; nothing is stored, the allowlist entry is the registration */
  async #register(req: Request, sourceIp: string): Promise<Response> {
    const bytes = await readBodyWithLimit(req, MAX_FORM_BYTES);
    if (bytes === null) {
      return oauthError(
        413,
        "invalid_client_metadata",
        "The body is too large",
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return oauthError(400, "invalid_client_metadata", "The body is not JSON");
    }
    const parsed = RegisterBodySchema.safeParse(raw);
    if (!parsed.success) {
      return oauthError(
        400,
        "invalid_redirect_uri",
        "redirect_uris is required",
      );
    }
    const entry = this.#deps.policy().entryForRedirects(
      parsed.data.redirect_uris,
    );
    if (entry === undefined) {
      this.#clientRefused({
        stage: "register",
        reason: "redirects not on the allowlist",
        redirectUris: parsed.data.redirect_uris,
        sourceIp,
      });
      return oauthError(
        400,
        "invalid_redirect_uri",
        "These redirect URIs are not on this serve's MCP client allowlist; ask the operator to add the app under mcp-oauth.clients",
      );
    }
    const clientId = registeredClientId(entry);
    logger.info("MCP client registered for {entry}", { entry: entry.name });
    return Response.json({
      client_id: clientId,
      client_id_issued_at: Math.floor(this.#now() / 1000),
      client_name: parsed.data.client_name ?? entry.displayName,
      redirect_uris: parsed.data.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, { status: 201, headers: { "cache-control": "no-store" } });
  }

  async #authorize(
    req: Request,
    url: URL,
    base: ServeBase,
    sourceIp: string,
  ): Promise<Response> {
    const forwarded = this.#forward("oauth.authorize", req, base, sourceIp);
    if (forwarded !== undefined) return await forwarded;
    const q = url.searchParams;
    const policy = this.#deps.policy();
    if (
      (q.get("client_id") ?? "").startsWith("https://") &&
      !this.#fetchLimiter.check(networkOf(sourceIp), this.#now()).allowed
    ) {
      return errorPage(
        429,
        "Too many sign-ins",
        "Too many sign-ins have started from your address. Try again in a minute.",
      );
    }
    const resolved = await resolveClient(
      q.get("client_id") ?? "",
      policy,
      this.#deps.fetcher,
    );
    const clientId = q.get("client_id") ?? "";
    const redirect = q.get("redirect_uri") ?? "";
    const returnsTo = redirect === ""
      ? ""
      : ` It asked to return to ${hostOf(redirect)}.`;
    if (!resolved.ok) {
      this.#clientRefused({
        stage: "authorize",
        reason: resolved.reason,
        clientId,
        redirectUris: redirect === "" ? [] : [redirect],
        sourceIp,
      });
      return errorPage(
        400,
        "This app can't sign in here",
        `Sign-in refused: ${resolved.reason}.${returnsTo}`,
      );
    }
    const client = resolved.client;
    if (redirect === "" || !client.allowsRedirect(redirect)) {
      this.#clientRefused({
        stage: "authorize",
        reason: "redirect not listed for this client",
        clientId,
        redirectUris: redirect === "" ? [] : [redirect],
        sourceIp,
      });
      return errorPage(
        400,
        "This app can't sign in here",
        `Sign-in refused: the app asked to return to an address its registration does not list.${returnsTo}`,
      );
    }
    const state = q.get("state")?.slice(0, 1024) ?? undefined;
    const back = (error: string, description: string) =>
      redirectWith(
        redirect,
        { error, error_description: description, state },
        base.issuer,
      );
    if (q.get("response_type") !== "code") {
      return redirectResponse(
        back(
          "unsupported_response_type",
          "Only response_type=code is supported",
        ),
      );
    }
    const challenge = q.get("code_challenge") ?? "";
    if (
      q.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      return redirectResponse(
        back(
          "invalid_request",
          "PKCE with code_challenge_method=S256 is required",
        ),
      );
    }
    const resource = q.get("resource") ?? base.resource;
    if (resource !== base.resource) {
      return redirectResponse(
        back("invalid_target", `resource must be ${base.resource}`),
      );
    }
    const cancel = back("access_denied", "The person cancelled the sign-in");
    const limited = this.#startLimiter.check(
      networkOf(sourceIp),
      this.#now(),
    );
    if (!limited.allowed) {
      return refusalPage(
        429,
        "Too many sign-ins",
        `Too many sign-ins have started from your address. Try again in ${limited.retryAfterSeconds} seconds.`,
        back("temporarily_unavailable", "Too many sign-ins from this address"),
      );
    }
    const team = await this.#deps.links.capability(DELEGATION_OAUTH_CAPABILITY)
      .catch(() => null);
    if (team === null || !team.ok) {
      return refusalPage(
        503,
        "This serve isn't ready",
        "Every node of this serve must be upgraded before MCP clients can sign in. Try again later.",
        back("temporarily_unavailable", "The serve is being upgraded"),
      );
    }
    const ensured = await this.#deps.integrations.ensure(
      client.entry,
      policy.ceilingOf(client.entry),
    );
    if (!ensured.ok) {
      logger.warn("MCP sign-in for {entry} refused: {message}", {
        entry: client.entry.name,
        message: ensured.message,
      });
      return refusalPage(
        ensured.code === "integration_unknown" ? 503 : 403,
        "This app can't sign in here",
        ensured.message,
        back(
          ensured.code === "integration_unknown"
            ? "temporarily_unavailable"
            : "access_denied",
          ensured.message,
        ),
      );
    }
    // the allowlist's ceiling as it is now; one wider than the integration's
    // needs the operator to widen it, since serve only ever narrows it
    const ceiling = policy.ceilingOf(client.entry);
    if (!ceiling.isWithin(ensured.ceiling)) {
      const message =
        `The serve's allowlist gives ${client.entry.displayName} more than integration ${ensured.id} allows; the operator must narrow the entry's ceiling or widen the integration's`;
      logger.warn("MCP sign-in for {entry} refused: {message}", {
        entry: client.entry.name,
        message,
      });
      return refusalPage(
        403,
        "This app can't sign in here",
        message,
        back("access_denied", message),
      );
    }
    const id = crypto.randomUUID();
    const browser = signInBrowserSecret();
    const started = await startDelegationLink({
      id,
      integration: { id: ensured.id, requireEmailMatch: false },
      external: {
        platform: "mcp",
        teamId: ensured.id,
        // each sign-in is its own delegation: two devices never replace each other
        userId: crypto.randomUUID(),
        display: client.entry.displayName.slice(0, 80),
        workspace: hostOf(base.issuer).slice(0, 80),
      },
      ceiling,
      sourceIp,
      pendingCap: MAX_PENDING_SIGN_INS_PER_CLIENT,
      returnTo: `${base.issuer}${OAUTH_CONSENT_RETURN_PATH}`,
      oauth: {
        clientId: client.clientId,
        confidential: client.confidential,
        redirectUri: redirect,
        codeChallenge: challenge,
        resource,
        ...(state !== undefined ? { state } : {}),
        browserHash: await delegatedSecretHash(browser),
      },
    }, this.#deps.links);
    if (!started.ok) {
      logger.warn("MCP sign-in for {entry} refused: {code}", {
        entry: client.entry.name,
        code: started.failure.code,
      });
      return refusalPage(
        started.failure.status,
        "This sign-in could not start",
        started.failure.message,
        back(
          started.failure.status >= 500
            ? "temporarily_unavailable"
            : "access_denied",
          started.failure.message,
        ),
      );
    }
    const page = waitPage({
      appName: client.entry.displayName,
      redirectHost: hostOf(redirect),
      localOnly: isLocalRedirect(redirect),
      serveHost: hostOf(base.issuer),
      ceiling: ceiling.toDocument(),
      consentUrl: started.consentUrl,
      cancelUrl: cancel,
    });
    page.headers.append(
      "set-cookie",
      signInCookie(base, id, browser, started.expiresIn),
    );
    return page;
  }

  /**
   * the code leaves serve only here, by redirect, and only to a browser that
   * both started the sign-in (its cookie) and approved it (swamp-club's
   * one-time return token, redeemed server to server)
   */
  async #consentReturn(
    req: Request,
    url: URL,
    base: ServeBase,
    sourceIp: string,
  ): Promise<Response> {
    const forwarded = this.#forward(
      "oauth.consent.return",
      req,
      base,
      sourceIp,
    );
    if (forwarded !== undefined) return await forwarded;
    const q = url.searchParams;
    const requestId = q.get("link_request") ?? "";
    const found = requestId === ""
      ? undefined
      : this.#deps.links.directory.all().find((r) =>
        r.oauth !== undefined && r.club.requestId === requestId
      );
    const record = found === undefined
      ? null
      : await this.#deps.links.store.readOrNull(found.id);
    if (record?.oauth === undefined) {
      return errorPage(
        404,
        "This sign-in isn't known here",
        "Start again from the app.",
      );
    }
    const oauth = record.oauth;
    const id = record.id;
    const now = this.#now();
    const back = (error: string, description: string) =>
      redirectWith(
        oauth.redirectUri,
        { error, error_description: description, state: oauth.state },
        base.issuer,
      );
    // a back button, reload or history visit after the code went out arrives
    // without the cleared cookie, and must change nothing
    if (
      record.phase === "issued" || record.phase === "suspended" ||
      (record.phase === "consented" && oauth.codeHash !== undefined)
    ) {
      return errorPage(
        409,
        "This sign-in already finished",
        "You can return to the app.",
      );
    }
    const sameBrowser = await delegatedSecretMatches(
      cookieValue(req, signInCookieName(base, id)) ?? "",
      oauth.browserHash,
    );
    if (q.get("outcome") === "denied") {
      // only the browser that started may end it: a request id alone is no proof
      if (!sameBrowser) {
        return errorPage(
          200,
          "Sign-in denied",
          "Nothing was shared with the app. If you started this sign-in on another device, it ends there when its approval expires.",
        );
      }
      await this.#endSignIn(id, "denied", now, "oauth_return_refused");
      return redirectResponse(back("access_denied", "The sign-in was denied"));
    }
    if (!this.#redeemLimiter.check(networkOf(sourceIp), now).allowed) {
      return errorPage(
        429,
        "Too many attempts",
        "Wait a minute, then reload this page.",
      );
    }
    if (!sameBrowser) {
      // ended only when swamp-club confirms a real approval landed here, so
      // knowing a request id or a stale return URL can't end someone's sign-in
      const landed = await this.#approvalLanded(
        requestId,
        q.get("return_token") ?? "",
      );
      if (landed) {
        await this.#endSignIn(
          id,
          "approved_elsewhere",
          now,
          "oauth_approved_elsewhere",
        );
      }
      return errorPage(
        403,
        "This sign-in can't finish here",
        landed
          ? "You approved it on a different device or browser than the one that started the sign-in, so it was ended. Go back to the app on the device where you started, start the sign-in again, and approve it in that same browser."
          : "This browser didn't start this sign-in. Go back to the app on the device where you started it.",
      );
    }
    const client = this.#deps.links.client();
    let check;
    try {
      if (client === undefined) throw new Error("no swamp-club client");
      check = await client.redeemReturnToken(
        requestId,
        q.get("return_token") ?? "",
      );
    } catch (error) {
      logger.warn("MCP sign-in {id}: return token check failed: {error}", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return errorPage(
        503,
        "Almost there",
        "The serve couldn't confirm this approval with swamp-club. Reload this page in a few seconds.",
      );
    }
    // redemption is scoped to this serve's client, so a used answer naming a
    // person can only be this serve's own earlier call whose reply was lost
    const sub = check.valid
      ? check.sub
      : check.reason === "used" && check.sub !== undefined
      ? check.sub
      : undefined;
    if (sub === undefined) {
      const reason = check.valid ? "invalid" : check.reason;
      await this.#endSignIn(
        id,
        `return_${reason}`,
        now,
        "oauth_return_refused",
      );
      return refusalPage(
        403,
        "This sign-in can't finish",
        "swamp-club did not confirm this approval for this browser, so the sign-in was ended. Start again from the app.",
        back("access_denied", "The approval could not be confirmed"),
      );
    }
    const advanced = await this.#deps.advance?.(id) ?? record;
    if (advanced?.phase !== "consented" || advanced.person === undefined) {
      if (
        advanced === null || advanced.phase === "ended" ||
        advanced.phase === "refused"
      ) {
        const cause = advanced?.ended?.cause ?? advanced?.refusal?.reason ??
          "ended";
        return refusalPage(
          403,
          "This sign-in can't finish",
          ENDED_MESSAGES[cause] ??
            `This sign-in was ended (${cause}). Start again from the app.`,
          back("access_denied", `The sign-in was ended: ${cause}`),
        );
      }
      return errorPage(
        503,
        "Almost there",
        "swamp-club hasn't confirmed this approval to the serve yet. Reload this page in a few seconds.",
      );
    }
    if (advanced.person.sub !== sub) {
      await this.#endSignIn(
        id,
        "return_different_person",
        now,
        "oauth_return_refused",
      );
      return refusalPage(
        403,
        "This sign-in can't finish",
        "The person who approved isn't the person swamp-club linked, so the sign-in was ended. Start again from the app.",
        back("access_denied", "The approval could not be confirmed"),
      );
    }
    const issued = await this.#deps.links.store.transition(
      id,
      async (current) => {
        if (
          current?.phase !== "consented" || current.oauth === undefined ||
          current.oauth.codeHash !== undefined
        ) return { write: null, value: null };
        const out = await issueAuthorizationCode(current, now);
        return { write: out.record, value: out };
      },
    );
    if (issued === null) {
      return errorPage(
        409,
        "This sign-in already finished",
        "You can return to the app.",
      );
    }
    this.#deps.links.audit?.({
      action: "oauth_code_issued",
      record: issued.record,
      outcome: "code_issued",
    });
    const done = redirectResponse(
      redirectWith(
        oauth.redirectUri,
        { code: issued.code, state: oauth.state },
        base.issuer,
      ),
    );
    done.headers.append("set-cookie", clearedSignInCookie(base, id));
    return done;
  }

  async #approvalLanded(requestId: string, token: string): Promise<boolean> {
    if (token === "") return false;
    try {
      const check = await this.#deps.links.client()?.redeemReturnToken(
        requestId,
        token,
      );
      // only a fresh token: a used one may be a stale URL from history
      return check?.valid === true;
    } catch {
      return false;
    }
  }

  async #endSignIn(
    id: string,
    cause: string,
    now: number,
    action: "oauth_approved_elsewhere" | "oauth_return_refused",
  ): Promise<void> {
    const ended = await this.#deps.links.store.transition(
      id,
      (current) => {
        if (current === null || isFinalPhase(current.phase)) {
          return Promise.resolve({ write: null, value: null });
        }
        const record = current.phase === "awaiting_consent" ||
            current.phase === "reporting"
          ? refuseDelegation(current, cause, now)
          : endDelegation(current, cause, now);
        return Promise.resolve({ write: record, value: record });
      },
    );
    if (ended !== null) {
      this.#deps.links.audit?.({ action, record: ended, outcome: cause });
    }
  }

  async #clientOf(
    req: Request,
    form: Form,
  ): Promise<
    | { ok: true; client: ResolvedClient }
    | { ok: false; reason: string }
  > {
    const basic = basicCredentials(req);
    const clientId = basic?.id ?? form.client_id ?? "";
    // a sign-in's record already holds its client id, so naming the entry is
    // enough here and no document is fetched for a token or revoke call
    const resolved = await resolveClient(
      clientId,
      this.#deps.policy(),
      this.#deps.fetcher,
      { fetchDocument: false },
    );
    if (!resolved.ok) return resolved;
    if (
      !await clientSecretMatches(
        resolved.client,
        basic?.secret ?? form.client_secret,
      )
    ) return { ok: false, reason: "the client secret was refused" };
    return resolved;
  }

  async #token(
    req: Request,
    base: ServeBase,
    sourceIp: string,
  ): Promise<Response> {
    const forwarded = this.#forward("oauth.token", req, base, sourceIp);
    if (forwarded !== undefined) return await forwarded;
    const form = await readForm(req);
    if (form === null) {
      return oauthError(
        400,
        "invalid_request",
        "Send a form-urlencoded body under 16 KiB with each parameter once",
      );
    }
    const resource = form.resource ?? base.resource;
    if (resource !== base.resource) {
      return oauthError(
        400,
        "invalid_target",
        `resource must be ${base.resource}`,
      );
    }
    if (
      form.grant_type !== "authorization_code" &&
      form.grant_type !== "refresh_token"
    ) {
      return oauthError(
        400,
        "unsupported_grant_type",
        "Use authorization_code or refresh_token",
      );
    }
    const client = await this.#clientOf(req, form);
    if (!client.ok) {
      const spent = checkIpBurst(networkOf(sourceIp));
      if (!spent.allowed) {
        return oauthError(429, "slow_down", "Too many refused requests");
      }
      return oauthError(
        401,
        "invalid_client",
        `The client was refused: ${client.reason}`,
        form.grant_type === "refresh_token" ? "client_not_allowed" : undefined,
      );
    }
    const team = await this.#deps.links.capability(DELEGATION_OAUTH_CAPABILITY)
      .catch(() => null);
    if (team === null || !team.ok) {
      return oauthError(
        503,
        "temporarily_unavailable",
        "Every serve node must be upgraded first; retry later",
      );
    }
    return form.grant_type === "authorization_code"
      ? await this.#exchangeCode(form, client.client, resource, sourceIp)
      : await this.#refresh(form, client.client, sourceIp);
  }

  /**
   * a hint for which bucket a failure counts in, never a refusal: the store
   * still decides, since this copy may lag it or not have loaded at all
   */
  #holdsRecord(delegationId: string): boolean {
    const directory = this.#deps.links.directory;
    return directory.known === true &&
      directory.standingOf !== undefined &&
      directory.standingOf(delegationId).kind !== "unknown";
  }

  async #exchangeCode(
    form: Form,
    client: ResolvedClient,
    resource: string,
    sourceIp: string,
  ): Promise<Response> {
    const code = form.code ?? "";
    const parsed = parseDelegatedSecret(code);
    if (parsed === null || parsed.kind !== "code") {
      return oauthError(
        400,
        "invalid_grant",
        "The code is not valid",
        "invalid_code",
      );
    }
    const now = this.#now();
    const known = this.#holdsRecord(parsed.delegationId);
    // a known sign-in's failures count against it alone, so bad codes from a
    // shared address refuse no other member; any other id counts per address
    const guarded = await limitFailedAttempts(
      failedAttemptKey(
        known ? code : null,
        networkOf(sourceIp),
        known ? "mcp-oauth-code" : "mcp-oauth-code-unknown",
      ),
      async () => {
        const outcome = await this.#deps.links.store.transition<
          CodeExchangeOutcome
        >(parsed.delegationId, async (current) => {
          if (current === null) {
            return {
              write: null,
              value: { kind: "refused", reason: "invalid_code" },
            };
          }
          const out = await exchangeAuthorizationCode(current, {
            code,
            verifier: form.code_verifier ?? "",
            redirectUri: form.redirect_uri ?? "",
            clientId: client.clientId,
            resource,
          }, now);
          return out.kind === "refused"
            ? { write: null, value: out }
            : { write: out.record, value: out };
        });
        return { ok: outcome.kind !== "refused", outcome };
      },
    );
    if (guarded.limited) {
      return oauthError(429, "slow_down", "Too many refused codes");
    }
    const outcome = guarded.result.outcome;
    if (outcome.kind === "refused") {
      return oauthError(
        400,
        "invalid_grant",
        "The code was refused",
        outcome.reason,
      );
    }
    if (outcome.kind === "reused") {
      this.#deps.links.audit?.({
        action: "oauth_reused",
        record: outcome.record,
        outcome: "code_reused",
      });
      return oauthError(
        400,
        "invalid_grant",
        "This code was already used, so the sign-in it made was ended",
        "code_reused",
      );
    }
    this.#deps.links.audit?.({
      action: "oauth_tokens_issued",
      record: outcome.record,
      outcome: "issued",
    });
    return this.#tokens(
      outcome.tokens.access.value,
      outcome.tokens.accessExpiresAt,
      outcome.tokens.refresh.value,
      now,
    );
  }

  #tokens(
    access: string,
    accessExpiresAt: string,
    refresh: string | undefined,
    now: number,
  ): Response {
    return Response.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: expiresIn(accessExpiresAt, now),
      ...(refresh !== undefined ? { refresh_token: refresh } : {}),
      scope: MCP_OAUTH_SCOPE,
    }, { headers: { "cache-control": "no-store", pragma: "no-cache" } });
  }

  async #refresh(
    form: Form,
    client: ResolvedClient,
    sourceIp: string,
  ): Promise<Response> {
    const presented = form.refresh_token ?? "";
    const parsed = parseDelegatedSecret(presented);
    if (parsed === null || parsed.kind !== "refresh") {
      return oauthError(
        400,
        "invalid_grant",
        "The refresh token is not valid",
        "unknown",
      );
    }
    const id = parsed.delegationId;
    const now = this.#now();
    const links = this.#deps.links;
    // a refresh is held to the entry's ceiling and the integration's live one
    const entryCeiling = this.#deps.policy().ceilingOf(client.entry);
    const live = links.integrations.standingOf(
      mcpOAuthIntegrationId(client.entry.name),
    );
    // the integration's ceiling still caps every request when this overflows
    const limit = live.kind === "active"
      ? intersectOr(entryCeiling, live.ceiling, entryCeiling)
      : entryCeiling;
    const narrowed = async (record: DelegationRecord) => {
      try {
        return await narrowDelegationCeiling(record, limit);
      } catch (error) {
        logger.error(
          "MCP sign-in {id} can't be narrowed to its allowlist entry, so its refresh is refused: {error}",
          { id, error: error instanceof Error ? error.message : String(error) },
        );
        return null;
      }
    };
    type Out =
      | RotateOutcome
      | {
        kind: "refreshed";
        record: DelegationRecord;
        access: string;
        accessExpiresAt: string;
      }
      | { kind: "not_allowed" };
    const known = this.#holdsRecord(id);
    // per known sign-in, as for codes
    const guarded = await limitFailedAttempts(
      failedAttemptKey(
        known ? presented : null,
        networkOf(sourceIp),
        known ? "mcp-oauth-refresh" : "mcp-oauth-refresh-unknown",
      ),
      async () => {
        const outcome = await links.store.transition<Out>(
          id,
          async (current) => {
            const refused = (reason: RefreshRefusalReason) => ({
              write: null,
              value: { kind: "refused" as const, reason },
            });
            if (current?.oauth === undefined) return refused("unknown");
            // the allowlist may have changed since sign-in: a client no longer
            // as confidential as then must not keep the non-rotating path
            if (
              current.oauth.clientId !== client.clientId ||
              current.oauth.confidential !== client.confidential
            ) return refused("mismatch");
            // refused, not ended: listing the redirect again restores it
            if (
              !this.#deps.policy().admitsSignIn(
                current.integrationId,
                current.oauth,
              )
            ) return { write: null, value: { kind: "not_allowed" as const } };
            // a denial, not an end: it refreshes again once the person is admitted
            if (
              links.admission !== null && current.person !== undefined &&
              !links.admission.delegation(current.person).admitted
            ) return refused("not_admitted");
            const standing = delegationStanding(
              current,
              now,
              links.directory.supersededBy(id),
            );
            if (current.oauth.confidential) {
              const out = await refreshDelegation(
                current,
                presented,
                now,
                standing,
              );
              if (out.kind === "refused") return { write: null, value: out };
              const record = await narrowed(out.record);
              if (record === null) return refused("unreadable");
              return {
                write: record,
                value: {
                  kind: "refreshed" as const,
                  record,
                  access: out.access.value,
                  accessExpiresAt: out.accessExpiresAt,
                },
              };
            }
            const out = await rotateOAuthRefresh(
              current,
              presented,
              now,
              standing,
            );
            if (out.kind === "refused") return { write: null, value: out };
            if (out.kind === "reused") return { write: out.record, value: out };
            const record = await narrowed(out.record);
            if (record === null) return refused("unreadable");
            return { write: record, value: { ...out, record } };
          },
        );
        return {
          ok: !(outcome.kind === "refused" &&
            (outcome.reason === "mismatch" || outcome.reason === "unknown")),
          outcome,
        };
      },
    );
    if (guarded.limited) {
      return oauthError(429, "slow_down", "Too many refused refresh tokens");
    }
    const outcome = guarded.result.outcome;
    // a reload whose narrowing write failed heals here; refreshes run on the leader
    if (
      (outcome.kind === "rotated" || outcome.kind === "refreshed") &&
      live.kind === "active" && !live.ceiling.isWithin(entryCeiling)
    ) {
      await this.#deps.integrations.narrowTo(client.entry, entryCeiling);
    }
    switch (outcome.kind) {
      case "not_allowed":
        logger.warn(
          "MCP sign-in {id} for {entry} refused at refresh: the redirect or client it signed in with is no longer on the allowlist",
          { id, entry: client.entry.name },
        );
        return oauthError(
          401,
          "invalid_client",
          "The client was refused: the way this app signed in is no longer on the serve's MCP client allowlist; ask the operator to add it under mcp-oauth.clients",
          "client_not_allowed",
        );
      case "refused":
        return oauthError(
          400,
          "invalid_grant",
          `The refresh token was refused (${outcome.reason})`,
          outcome.reason,
        );
      case "reused":
        this.#deps.links.audit?.({
          action: "oauth_reused",
          record: outcome.record,
          outcome: "refresh_reused",
        });
        return oauthError(
          400,
          "invalid_grant",
          "An old refresh token was used again, so this sign-in was ended",
          "refresh_reused",
        );
      case "rotated":
        this.#deps.links.audit?.({
          action: "oauth_refreshed",
          record: outcome.record,
          outcome: "rotated",
        });
        return this.#tokens(
          outcome.tokens.access.value,
          outcome.tokens.accessExpiresAt,
          outcome.tokens.refresh.value,
          now,
        );
      case "refreshed":
        this.#deps.links.audit?.({
          action: "oauth_refreshed",
          record: outcome.record,
          outcome: "refreshed",
        });
        return this.#tokens(
          outcome.access,
          outcome.accessExpiresAt,
          undefined,
          now,
        );
    }
  }

  /** RFC 7009: always 200, so a caller learns nothing about the token */
  async #revoke(
    req: Request,
    base: ServeBase,
    sourceIp: string,
  ): Promise<Response> {
    const forwarded = this.#forward("oauth.revoke", req, base, sourceIp);
    if (forwarded !== undefined) return await forwarded;
    const ok = new Response(null, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
    const form = await readForm(req);
    if (form === null) {
      return oauthError(400, "invalid_request", "Send a form-urlencoded body");
    }
    const client = await this.#clientOf(req, form);
    if (!client.ok) {
      const spent = checkIpBurst(networkOf(sourceIp));
      if (!spent.allowed) {
        return oauthError(429, "slow_down", "Too many refused requests");
      }
      return oauthError(
        401,
        "invalid_client",
        `The client was refused: ${client.reason}`,
      );
    }
    const token = form.token ?? "";
    const parsed = parseDelegatedSecret(token);
    if (
      parsed === null || (parsed.kind !== "access" && parsed.kind !== "refresh")
    ) return ok;
    const now = this.#now();
    const ended = await this.#deps.links.store.transition(
      parsed.delegationId,
      async (current) => {
        if (
          current?.oauth === undefined ||
          current.oauth.clientId !== client.client.clientId ||
          current.phase === "ended"
        ) return { write: null, value: null };
        const held = parsed.kind === "access"
          ? await accessTokenHeld(current, token)
          : await delegatedSecretMatches(token, current.tokens?.refreshHash);
        if (!held) return { write: null, value: null };
        const record = endDelegation(current, "revoked", now);
        return { write: record, value: record };
      },
    );
    if (ended !== null) {
      this.#deps.links.audit?.({
        action: "oauth_revoked",
        record: ended,
        outcome: "revoked",
      });
    }
    return ok;
  }
}

const OAUTH_PATHS = new Set([
  PROTECTED_RESOURCE_METADATA_PATH,
  `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`,
  AUTHORIZATION_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CONSENT_RETURN_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
]);

export function isOAuthPath(path: string): boolean {
  return OAUTH_PATHS.has(path);
}

const SIGN_IN_COOKIE = "swamp-mcp-sign-in";

/** __Host- needs Secure, which a browser honours only over https */
function signInCookieName(base: ServeBase, id: string): string {
  const name = `${SIGN_IN_COOKIE}-${id}`;
  return base.issuer.startsWith("https://") ? `__Host-${name}` : name;
}

function signInCookie(
  base: ServeBase,
  id: string,
  value: string,
  lifeSeconds: number,
): string {
  const secure = base.issuer.startsWith("https://") ? "; Secure" : "";
  // Lax: swamp-club's redirect back is a top-level GET, which Lax still sends
  return `${
    signInCookieName(base, id)
  }=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${
    Math.max(60, Math.round(lifeSeconds) + 60)
  }${secure}`;
}

function clearedSignInCookie(base: ServeBase, id: string): string {
  const secure = base.issuer.startsWith("https://") ? "; Secure" : "";
  return `${
    signInCookieName(base, id)
  }=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function signInBrowserSecret(): string {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function intersectOr(a: Ceiling, b: Ceiling, fallback: Ceiling): Ceiling {
  try {
    return a.intersect(b);
  } catch {
    return fallback;
  }
}
