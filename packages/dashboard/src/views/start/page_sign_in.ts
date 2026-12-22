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

import { START_PING_TOKEN_HEADER } from "./helpers.ts";

export interface PageSignInStatus {
  readonly required: boolean;
  readonly signedIn: boolean;
  readonly username?: string;
}

export interface PageSignInCode {
  readonly pendingId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly intervalMs: number;
  readonly expiresAt: number;
}

export type PageSignInPoll =
  | { kind: "pending" }
  | { kind: "expired" }
  | { kind: "signed_in"; username: string }
  | { kind: "refused"; message: string };

/**
 * whether this page must sign in before it connects; any answer but a clear
 * "required" connects as before, so a server without the route still works
 */
export async function pageSignInStatus(
  fetchFn: typeof fetch,
  token: string,
): Promise<PageSignInStatus> {
  try {
    // a POST, so the browser sends the Origin start reads behind a proxy
    const response = await fetchFn("/start/auth/status", {
      method: "POST",
      headers: { [START_PING_TOKEN_HEADER]: token },
      cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { required: false, signedIn: false };
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) {
      return { required: false, signedIn: false };
    }
    const b = body as Record<string, unknown>;
    return {
      required: b.required === true,
      signedIn: b.signedIn === true,
      ...(typeof b.username === "string" ? { username: b.username } : {}),
    };
  } catch {
    return { required: false, signedIn: false };
  }
}

export async function beginPageSignIn(
  fetchFn: typeof fetch,
  token: string,
): Promise<PageSignInCode> {
  const response = await fetchFn("/start/auth/begin", {
    method: "POST",
    headers: { [START_PING_TOKEN_HEADER]: token },
    cache: "no-store",
  });
  const body = await response.json() as Partial<PageSignInCode> & {
    error?: string;
  };
  if (!response.ok || typeof body.pendingId !== "string") {
    throw new Error(body.error ?? "swamp-club could not start a sign-in.");
  }
  return body as PageSignInCode;
}

export async function pollPageSignIn(
  fetchFn: typeof fetch,
  token: string,
  pendingId: string,
): Promise<PageSignInPoll> {
  const response = await fetchFn("/start/auth/poll", {
    method: "POST",
    headers: {
      [START_PING_TOKEN_HEADER]: token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ pendingId }),
    cache: "no-store",
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: "refused", message: "The sign-in stopped. Try again." };
  }
  return await response.json() as PageSignInPoll;
}
