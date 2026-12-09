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

import type { OAuthUserInfo } from "./oauth_client.ts";

export type DeviceTokenRedemption =
  | {
    readonly kind: "granted";
    readonly token: string;
    readonly principalId: string;
    readonly userInfo: OAuthUserInfo;
  }
  | {
    readonly kind: "not_admitted";
    readonly reason: string;
    readonly sub: string;
  };

export interface RedeemedDeviceToken {
  readonly redemption: DeviceTokenRedemption;
  /** another request ran the redemption; this one joined or replayed it */
  readonly shared: boolean;
}

export interface DeviceTokenRedemptions {
  /**
   * runs `run` once per route and device code: a request arriving while it
   * runs joins it, and one arriving soon after a grant gets the same grant
   */
  redeem(
    route: string,
    deviceCode: string,
    run: () => Promise<DeviceTokenRedemption>,
  ): Promise<RedeemedDeviceToken>;
}

/** long enough for the poll after one that timed out, and no longer */
export const DEVICE_TOKEN_REPLAY_MS = 30_000;
export const MAX_REMEMBERED_DEVICE_TOKENS = 1_000;

export interface DeviceTokenRedemptionsOptions {
  readonly replayMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  )
    .join("");
}

/**
 * a grant is remembered by route and a hash of the code, never the code, and is
 * replayed only to the route that minted it; only grants are remembered
 */
export function createDeviceTokenRedemptions(
  options: DeviceTokenRedemptionsOptions = {},
): DeviceTokenRedemptions {
  const replayMs = options.replayMs ?? DEVICE_TOKEN_REPLAY_MS;
  const maxEntries = options.maxEntries ?? MAX_REMEMBERED_DEVICE_TOKENS;
  const now = options.now ?? Date.now;
  // keyed by the code itself only while its redemption runs, so a second
  // request finds the first without awaiting anything
  const inFlight = new Map<string, Promise<RedeemedDeviceToken>>();
  // live server tokens; insertion order is grant order, so the first is oldest
  const granted = new Map<
    string,
    { readonly redemption: DeviceTokenRedemption; readonly until: number }
  >();

  const prune = (at: number) => {
    for (const [key, entry] of granted) {
      if (entry.until <= at) granted.delete(key);
    }
  };

  const redeemOnce = async (
    route: string,
    deviceCode: string,
    run: () => Promise<DeviceTokenRedemption>,
  ): Promise<RedeemedDeviceToken> => {
    const key = JSON.stringify([route, await sha256Hex(deviceCode)]);
    prune(now());
    const kept = granted.get(key);
    if (kept !== undefined) {
      return { redemption: kept.redemption, shared: true };
    }
    const redemption = await run();
    if (redemption.kind === "granted") {
      granted.set(key, { redemption, until: now() + replayMs });
      while (granted.size > maxEntries) {
        granted.delete(granted.keys().next().value!);
      }
    }
    return { redemption, shared: false };
  };

  return {
    redeem(route, deviceCode, run) {
      const flightKey = JSON.stringify([route, deviceCode]);
      const running = inFlight.get(flightKey);
      if (running !== undefined) {
        return running.then(({ redemption }) => ({ redemption, shared: true }));
      }
      const started = redeemOnce(route, deviceCode, run);
      inFlight.set(flightKey, started);
      const settle = () => {
        inFlight.delete(flightKey);
      };
      // handled here and by the caller, so a rejection is never unhandled
      started.then(settle, settle);
      return started;
    },
  };
}
