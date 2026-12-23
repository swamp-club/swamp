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

import { UserError } from "../domain/errors.ts";
import { MAX_GRANT_LIFETIME_MS } from "../domain/serve/pending_grant.ts";
import {
  DeviceGrantPollError,
  type DeviceGrantResponse,
  type OAuthTokenResponse,
  pollForToken,
  startDeviceGrant,
} from "./oauth_client.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_INTERVAL_MS = 5_000;
const SLOW_DOWN_MS = 5_000;
// for a provider that sends no usable lifetime, which RFC 8628 requires
const DEFAULT_LIFETIME_MS = 300_000;

export interface DeviceGrantPrompt {
  readonly url: string;
  readonly userCode: string;
  readonly expiresAt: Date;
}

export interface DeviceGrantOptions {
  readonly providerUrl: string;
  readonly clientId: string;
  /** starts the message of every failure */
  readonly failure: string;
  /** the code of the error an expiry throws; none by default */
  readonly expiredCode?: string;
  /** asks the person; a throw ends the grant */
  readonly onPending: (prompt: DeviceGrantPrompt) => void;
  /** called once after onPending returned, however the wait ended */
  readonly onEnded?: () => void;
  readonly start?: typeof startDeviceGrant;
  readonly poll?: typeof pollForToken;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** asks a person to approve a device code, and waits for as long as the code lives */
export async function runDeviceGrant(
  options: DeviceGrantOptions,
): Promise<OAuthTokenResponse> {
  const { providerUrl, clientId, failure } = options;
  const start = options.start ?? startDeviceGrant;
  const now = options.now ?? Date.now;
  const grant = await start(
    providerUrl,
    clientId,
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  );
  const deadline = now() + lifetimeMs(grant);
  options.onPending({
    url: grant.verificationUriComplete || grant.verificationUri,
    userCode: grant.userCode,
    expiresAt: new Date(deadline),
  });
  try {
    const token = await waitForToken(grant, deadline, options);
    if (token !== null) return token;
  } finally {
    options.onEnded?.();
  }
  throw new UserError(
    `${failure}: device grant timed out`,
    options.expiredCode,
  );
}

/** null once the code has expired */
async function waitForToken(
  grant: DeviceGrantResponse,
  deadline: number,
  options: DeviceGrantOptions,
): Promise<OAuthTokenResponse | null> {
  const poll = options.poll ?? pollForToken;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let intervalMs = grant.interval > 0
    ? grant.interval * 1000
    : DEFAULT_INTERVAL_MS;
  while (now() < deadline) {
    try {
      return await poll(
        options.providerUrl,
        options.clientId,
        "",
        grant.deviceCode,
        // a poll that outlived the code would have the host stop this serve as a failed start
        AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, deadline - now())),
      );
    } catch (error) {
      if (error instanceof DeviceGrantPollError && !isPassing(error)) {
        if (error.code === "expired_token") return null;
        if (
          error.code !== "authorization_pending" && error.code !== "slow_down"
        ) {
          throw new UserError(`${options.failure}: ${error.message}`);
        }
        if (error.code === "slow_down") intervalMs += SLOW_DOWN_MS;
      } else {
        // the provider did not answer this once; the code is still good (RFC 8628, 3.5)
        intervalMs += SLOW_DOWN_MS;
      }
    }
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
  return null;
}

function isPassing(error: DeviceGrantPollError): boolean {
  const { status } = error;
  return status !== undefined && (status >= 500 || status === 429);
}

function lifetimeMs(grant: DeviceGrantResponse): number {
  const ms = grant.expiresIn * 1000;
  return ms > 0 ? Math.min(ms, MAX_GRANT_LIFETIME_MS) : DEFAULT_LIFETIME_MS;
}
