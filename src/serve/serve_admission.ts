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

import { TEAM_PEER_HEADER } from "./peer_auth.ts";

export type AdmissionPhase = "starting" | "open" | "draining";

export interface AdmissionRefusal {
  readonly code: "not_ready" | "draining";
  readonly message: string;
  readonly retryAfterSeconds: number;
}

export const NOT_READY_RETRY_AFTER_SECONDS = 2;
export const DRAINING_RETRY_AFTER_SECONDS = 5;

const NOT_READY: AdmissionRefusal = {
  code: "not_ready",
  message: "Serve is still starting; try again shortly",
  retryAfterSeconds: NOT_READY_RETRY_AFTER_SECONDS,
};

const DRAINING: AdmissionRefusal = {
  code: "draining",
  message: "Serve is shutting down; try again once it is back",
  retryAfterSeconds: DRAINING_RETRY_AFTER_SECONDS,
};

export class ServeAdmission {
  #phase: AdmissionPhase = "starting";
  #authorizationHeld = false;
  #opened = false;

  get phase(): AdmissionPhase {
    return this.#phase;
  }

  // a node that began draining before startup finished never opens
  open(): void {
    if (this.#phase === "starting") {
      this.#phase = "open";
      this.#opened = true;
    }
  }

  /** this node's copy cannot check a credential until it has opened */
  holdAuthorization(): void {
    this.#authorizationHeld = true;
  }

  // a node that began draining before it opened never caught up, so stays held
  authorizes(): boolean {
    return !this.#authorizationHeld || this.#opened;
  }

  beginDraining(): void {
    this.#phase = "draining";
  }

  refusal(): AdmissionRefusal | undefined {
    if (this.#phase === "open") return undefined;
    return this.#phase === "starting" ? NOT_READY : DRAINING;
  }
}

export interface UnauthorizableRequestOptions {
  /** the node passes this request to its leader without checking it here */
  readonly forwardsToLeader: boolean;
}

/**
 * the not_ready answer to a request that needs a credential checked, decided
 * from its shape alone: no credential is read, so the answer is the same for a
 * valid token and an invalid one
 */
export function refusedUnauthorizable(
  req: Request,
  options: UnauthorizableRequestOptions,
): Response | undefined {
  if (!needsCredentialCheck(req, options)) return undefined;
  return notReadyResponse();
}

/** the not_ready reply to a credential this node cannot check yet */
export function notReadyResponse(): Response {
  return Response.json(
    { code: NOT_READY.code, message: NOT_READY.message },
    {
      status: 503,
      headers: { "retry-after": String(NOT_READY.retryAfterSeconds) },
    },
  );
}

function needsCredentialCheck(
  req: Request,
  options: UnauthorizableRequestOptions,
): boolean {
  const upgrade = (req.headers.get("upgrade") ?? "").toLowerCase() ===
    "websocket";
  if (upgrade) return true;
  if (options.forwardsToLeader) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return true;
  if (
    req.headers.has("authorization") ||
    req.headers.has("sec-websocket-protocol") ||
    req.headers.has(TEAM_PEER_HEADER)
  ) {
    return true;
  }
  const url = new URL(req.url);
  if (url.searchParams.has("token")) return true;
  const path = url.pathname;
  if (path.startsWith("/api/")) return true;
  return path.startsWith("/auth/") && path !== "/auth/info";
}
