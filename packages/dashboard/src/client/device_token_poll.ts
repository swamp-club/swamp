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
 * a sign-in can outlast this when serve waits on its datastore; the next poll
 * then joins the redemption still running, so giving up here loses nothing
 */
export const DEVICE_TOKEN_REQUEST_TIMEOUT_MS = 200_000;

/** gateway answers that carry no serve error, so the sign-in may still finish */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export type DeviceTokenOutcome =
  | { readonly kind: "authenticated" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "stopped" };

export interface PollDeviceTokenOptions {
  readonly url: string;
  readonly deviceCode: string;
  readonly intervalSec: number;
  readonly expiresInSec: number;
  readonly signal: AbortSignal;
  readonly fetchFn?: (input: string, init: RequestInit) => Promise<Response>;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly timeoutSignal?: (ms: number) => AbortSignal;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function serveError(
  resp: Response,
): Promise<Record<string, unknown> | undefined> {
  try {
    const data: unknown = await resp.json();
    return typeof data === "object" && data !== null
      ? data as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** one request at a time: the next is sent only after the last one answered */
export async function pollDeviceToken(
  options: PollDeviceTokenOptions,
): Promise<DeviceTokenOutcome> {
  const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const { signal } = options;
  const intervalMs = (options.intervalSec || 5) * 1000;
  const timeoutSignal = options.timeoutSignal ??
    ((ms: number) => AbortSignal.timeout(ms));
  // RFC 8628 requires expires_in; a provider that leaves it out gets 15 minutes
  const deadline = now() + (options.expiresInSec || 900) * 1000;

  while (!signal.aborted) {
    await sleep(intervalMs, signal);
    if (signal.aborted) break;
    const left = deadline - now();
    if (left <= 0) {
      return { kind: "failed", message: "Login expired. Please try again." };
    }
    let resp: Response;
    try {
      resp = await fetchFn(options.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: options.deviceCode }),
        signal: AbortSignal.any([
          signal,
          timeoutSignal(Math.min(DEVICE_TOKEN_REQUEST_TIMEOUT_MS, left)),
        ]),
      });
    } catch {
      continue;
    }

    if (resp.status === 202) {
      await resp.body?.cancel();
      continue;
    }
    if (resp.ok) {
      await resp.body?.cancel();
      return { kind: "authenticated" };
    }
    const data = await serveError(resp);
    if (data === undefined) {
      if (GATEWAY_STATUSES.has(resp.status)) continue;
      return {
        kind: "failed",
        message: "Unexpected response from server. Please try again.",
      };
    }
    if (resp.status === 410) {
      return { kind: "failed", message: "Login expired. Please try again." };
    }
    const error = text(data.error);
    if (resp.status === 403) {
      const reason = text(data.reason);
      return {
        kind: "failed",
        message: reason ? `${error}: ${reason}` : error ?? "Access denied",
      };
    }
    return {
      kind: "failed",
      message: error ?? "Login failed. Please try again.",
    };
  }
  return { kind: "stopped" };
}
