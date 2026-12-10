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

import { extractDashboardSessionId } from "./token_auth.ts";
import type { DashboardSessionCookie } from "./dashboard_session_cookie.ts";
import { DIRECT_DASHBOARD_CLIENT } from "../domain/access/client.ts";
import {
  type DeviceAuthDeps,
  handleDeviceAuth,
  MAX_AUTH_BODY_BYTES,
} from "./device_auth_handler.ts";
import { readBodyWithLimit } from "./webhook.ts";
import {
  DASHBOARD_SESSION_IDLE_MS,
  type DashboardSession,
  DashboardSessionCapacityError,
  type DashboardSessionIdentity,
  type DashboardSessionStore,
} from "./dashboard_session_store.ts";
import type { FailedAttemptGuard } from "./rate_limiter.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "dashboard-session"]);

const MAX_SOCKET_TOUCH_INTERVAL_MS = 15 * 60 * 1000;

export function normalizeDashboardOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves a dashboard session only for the exact origin that created it.
 * This prevents a same-site page on another port from using the ambient
 * cookie during a WebSocket upgrade.
 */
export async function resolveDashboardSessionForOrigin(
  sessionId: string,
  origin: string | null,
  sessions: DashboardSessionStore,
): Promise<DashboardSession | null> {
  const session = await sessions.get(sessionId);
  const normalizedOrigin = origin === null
    ? null
    : normalizeDashboardOrigin(origin);
  if (
    session === null || normalizedOrigin === null ||
    session.origin !== normalizedOrigin
  ) {
    return null;
  }
  await touchSession(session, sessions);
  return session;
}

/** sliding is best-effort; a failed write never refuses the request */
async function touchSession(
  session: DashboardSession,
  sessions: DashboardSessionStore,
): Promise<void> {
  try {
    await sessions.touch(session);
  } catch (error) {
    logger.warn("Could not extend dashboard session: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * an open dashboard socket is use: it slides the session while open, so an
 * idle window shorter than the socket's own lifetime never signs it out
 */
export function keepDashboardSessionAlive(
  socket: Pick<WebSocket, "addEventListener">,
  session: DashboardSession,
  sessions: DashboardSessionStore,
  every: (tick: () => void, ms: number) => () => void = unrefInterval,
): void {
  const idleMs = session.idleMs ?? DASHBOARD_SESSION_IDLE_MS;
  const stop = every(() => {
    touchSession(session, sessions).catch(() => {});
  }, Math.min(MAX_SOCKET_TOUCH_INTERVAL_MS, idleMs / 10));
  socket.addEventListener("close", () => stop());
}

function unrefInterval(tick: () => void, ms: number): () => void {
  const timer = setInterval(tick, ms);
  Deno.unrefTimer(timer);
  return () => clearInterval(timer);
}

export type UpgradeDashboardSession =
  | { kind: "session"; session: DashboardSession }
  | { kind: "unknown" }
  | { kind: "originMismatch" };

/** the caller reads the id and spends the IP burst before this looks anything up */
export async function resolveUpgradeDashboardSession(
  sessionId: string,
  origin: string | null,
  sessions: DashboardSessionStore,
): Promise<UpgradeDashboardSession> {
  const session = await resolveDashboardSessionForOrigin(
    sessionId,
    origin,
    sessions,
  );
  if (session !== null) return { kind: "session", session };
  return await sessions.get(sessionId) === null
    ? { kind: "unknown" }
    : { kind: "originMismatch" };
}

export type DashboardSessionAuthentication =
  | ({ ok: true } & DashboardSessionIdentity)
  | {
    ok: false;
    response: Response;
    invalidateSession?: boolean;
    /** refused by a rate limit, not a verdict on the credential */
    limited?: boolean;
  };

export interface DashboardSessionDeps {
  authenticateToken(token: string): Promise<DashboardSessionAuthentication>;
  authenticateSession(
    session: DashboardSession,
  ): Promise<DashboardSessionAuthentication>;
  sessions: DashboardSessionStore;
  cookie: DashboardSessionCookie;
  secure: boolean;
  /** Browser-origin requests must be same-origin before changing a session. */
  originAllowed?(req: Request): boolean;
  deviceAuthDeps?: DeviceAuthDeps;
  /** Counts the attempt toward the IP's guesses only when it is not ok. */
  limitGuesses<T extends { readonly ok: boolean }>(
    attempt: () => Promise<T>,
  ): Promise<FailedAttemptGuard<T>>;
}

function tooManyGuesses(retryAfterSeconds: number): Response {
  return new Response("Too Many Requests", {
    status: 429,
    headers: { "Retry-After": String(retryAfterSeconds) },
  });
}

export function dashboardSessionLimited(
  retryAfterSeconds: number,
): DashboardSessionAuthentication {
  return {
    ok: false,
    limited: true,
    response: tooManyGuesses(retryAfterSeconds),
  };
}

async function sessionCreatedResponse(
  result: DashboardSessionAuthentication,
  origin: string,
  req: Request,
  deps: DashboardSessionDeps,
): Promise<Response> {
  if (!result.ok) return result.response;
  let session: DashboardSession;
  try {
    session = await deps.sessions.create(result, origin);
  } catch (error) {
    if (error instanceof DashboardSessionCapacityError) {
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    }
    throw error;
  }
  const previousSessionId = extractDashboardSessionId(req, deps.cookie.name);
  if (previousSessionId !== null) await deps.sessions.delete(previousSessionId);
  return new Response(null, {
    status: 204,
    headers: {
      "set-cookie": deps.cookie.setHeader(
        session.id,
        deps.secure,
        session.expiresAt,
      ),
    },
  });
}

export async function handleDashboardSession(
  req: Request,
  deps: DashboardSessionDeps,
): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  if (
    path !== "/auth/dashboard/session" &&
    path !== "/auth/dashboard/device" &&
    path !== "/auth/dashboard/device/token"
  ) {
    return null;
  }
  const requiresOrigin = req.method !== "GET";
  const receivedOrigin = req.headers.get("origin");
  const origin = receivedOrigin === null
    ? null
    : normalizeDashboardOrigin(receivedOrigin);
  if (
    requiresOrigin &&
    (origin === null || (deps.originAllowed && !deps.originAllowed(req)))
  ) {
    return new Response("Forbidden", { status: 403 });
  }

  if (path !== "/auth/dashboard/session") {
    if (!deps.deviceAuthDeps) return null;
    return await handleDeviceAuth(req, deps.deviceAuthDeps, {
      startPath: "/auth/dashboard/device",
      tokenPath: "/auth/dashboard/device/token",
      client: DIRECT_DASHBOARD_CLIENT,
      onAuthenticated: async (token) =>
        sessionCreatedResponse(
          await deps.authenticateToken(token),
          origin!,
          req,
          deps,
        ),
    });
  }

  if (req.method === "DELETE") {
    const sessionId = extractDashboardSessionId(req, deps.cookie.name);
    if (sessionId !== null) {
      const guarded = await deps.limitGuesses(async () => {
        const known = await deps.sessions.get(sessionId) !== null;
        if (known) await deps.sessions.delete(sessionId);
        return { ok: known };
      });
      if (guarded.limited) return tooManyGuesses(guarded.retryAfterSeconds);
    }
    return new Response(null, {
      status: 204,
      headers: { "set-cookie": deps.cookie.expireHeader(deps.secure) },
    });
  }

  if (req.method === "GET") {
    const sessionId = extractDashboardSessionId(req, deps.cookie.name);
    if (sessionId === null) return new Response(null, { status: 401 });
    const guarded = await deps.limitGuesses(async () => {
      const session = await resolveDashboardSessionForOrigin(
        sessionId,
        req.headers.get("origin") ??
          req.headers.get("x-swamp-dashboard-origin"),
        deps.sessions,
      );
      // a known session from another origin presented a real cookie
      const known = session !== null ||
        await deps.sessions.get(sessionId) !== null;
      return { ok: known, session };
    });
    if (guarded.limited) return tooManyGuesses(guarded.retryAfterSeconds);
    const session = guarded.result.session;
    if (session === null) return new Response(null, { status: 401 });
    const result = await deps.authenticateSession(session);
    if (!result.ok) {
      if (result.invalidateSession) await deps.sessions.delete(session.id);
      return result.response;
    }
    return Response.json({ authenticated: true });
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const bytes = await readBodyWithLimit(req, MAX_AUTH_BODY_BYTES);
  if (bytes === null) {
    return new Response("Request body too large", { status: 413 });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes)) as Record<
      string,
      unknown
    >;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (typeof body.token !== "string" || body.token.length === 0) {
    return new Response("Invalid token", { status: 400 });
  }
  const token = body.token;
  const guarded = await deps.limitGuesses(async () => {
    const result = await deps.authenticateToken(token);
    return { ok: result.ok || result.limited === true, result };
  });
  if (guarded.limited) return tooManyGuesses(guarded.retryAfterSeconds);
  return await sessionCreatedResponse(
    guarded.result.result,
    origin!,
    req,
    deps,
  );
}
