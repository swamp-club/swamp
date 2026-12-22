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

import type { PageAccount } from "../../domain/start/page_sessions.ts";
import {
  CLI_CLIENT_ID,
  createAuthLoginDeps,
  DeviceAuthPendingError,
} from "../auth/login.ts";
import { SwampClubClient } from "../../infrastructure/http/swamp_club_client.ts";
import { resolveApiKey } from "../../infrastructure/persistence/api_key_source.ts";
import { AuthRepository } from "../../infrastructure/persistence/auth_repository.ts";

const CALL_TIMEOUT_MS = 10_000;
const MAX_CODE_LIFETIME_S = 1800;

export interface BrowserSignInDeps {
  readonly startDeviceAuth: (signal: AbortSignal) => Promise<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
    interval: number;
  }>;
  /** throws DeviceAuthPendingError until the code is approved */
  readonly pollDeviceToken: (
    deviceCode: string,
    signal: AbortSignal,
  ) => Promise<{ accessToken: string }>;
  readonly sessionAccount: (
    sessionToken: string,
    signal: AbortSignal,
  ) => Promise<PageAccount | null>;
  readonly endSession: (
    sessionToken: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly machineAccount: (signal: AbortSignal) => Promise<PageAccount | null>;
  readonly now: () => number;
}

export interface PendingBrowserSignIn {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
}

export type BrowserSignInPoll =
  | { kind: "pending" }
  | { kind: "expired" }
  | { kind: "signed_in"; account: PageAccount }
  | { kind: "refused"; message: string };

export async function beginBrowserSignIn(
  deps: BrowserSignInDeps,
): Promise<PendingBrowserSignIn> {
  const grant = await deps.startDeviceAuth(
    AbortSignal.timeout(CALL_TIMEOUT_MS),
  );
  // swamp-club's own lifetime, kept finite and short: a code never waits
  // past half an hour, and start never schedules a timer past one
  if (!Number.isFinite(grant.expiresIn)) {
    throw new Error("swamp-club gave the sign-in code no lifetime.");
  }
  const lifetimeS = Math.min(Math.max(grant.expiresIn, 1), MAX_CODE_LIFETIME_S);
  const now = deps.now();
  const intervalMs = (grant.interval > 0 ? grant.interval : 5) * 1000;
  return {
    deviceCode: grant.deviceCode,
    userCode: grant.userCode,
    verificationUri: grant.verificationUri,
    ...(grant.verificationUriComplete
      ? { verificationUriComplete: grant.verificationUriComplete }
      : {}),
    expiresAt: now + lifetimeS * 1000,
    intervalMs,
    nextPollAt: now + intervalMs,
  };
}

/**
 * Asks swamp-club once whether the code was approved, never sooner than it
 * allows. An approved session only proves who the browser is: it is signed
 * out at once, so this start keeps no second swamp-club credential.
 */
export async function pollBrowserSignIn(
  deps: BrowserSignInDeps,
  pending: PendingBrowserSignIn,
): Promise<BrowserSignInPoll> {
  const now = deps.now();
  if (now >= pending.expiresAt) return { kind: "expired" };
  if (now < pending.nextPollAt) return { kind: "pending" };
  // claimed before asking, so a second poll meanwhile waits its turn
  pending.nextPollAt = now + pending.intervalMs;
  let sessionToken: string;
  try {
    sessionToken = (await deps.pollDeviceToken(
      pending.deviceCode,
      AbortSignal.timeout(CALL_TIMEOUT_MS),
    )).accessToken;
  } catch (error) {
    if (error instanceof DeviceAuthPendingError) {
      if (error.slowDown) pending.intervalMs += 5000;
      pending.nextPollAt = deps.now() + pending.intervalMs;
      return { kind: "pending" };
    }
    throw error;
  }
  // the code is used up from here, so a failure is a refusal to try again,
  // never a code still waiting
  let account: PageAccount | null;
  let machine: PageAccount | null;
  try {
    try {
      account = await deps.sessionAccount(
        sessionToken,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      );
    } finally {
      await deps.endSession(sessionToken, AbortSignal.timeout(CALL_TIMEOUT_MS))
        .catch(() => {
          // the session expires on swamp-club's side anyway
        });
    }
    machine = account === null
      ? null
      : await deps.machineAccount(AbortSignal.timeout(CALL_TIMEOUT_MS));
  } catch {
    return {
      kind: "refused",
      message:
        "You approved it, but swamp-club could not be reached to finish signing in. Try again.",
    };
  }
  if (account === null) {
    return {
      kind: "refused",
      message: "swamp-club did not say who signed in. Try again.",
    };
  }
  if (machine === null) {
    return {
      kind: "refused",
      message:
        "This machine is not signed in to swamp-club as a person, so there is no account to match. Run `swamp auth login` on it first.",
    };
  }
  // matched on the account id: a username can change hands
  if (account.id !== machine.id) {
    return {
      kind: "refused",
      message: `This page belongs to ${machine.username}. You signed in as ${
        account.username || "another account"
      }.`,
    };
  }
  return { kind: "signed_in", account: machine };
}

/**
 * The person a machine's key belongs to; a collective key belongs to no
 * person, so there is no account to match whatever its answer carries.
 */
export function machineAccountFrom(who: {
  authenticated: boolean;
  id?: string;
  username?: string;
  collectiveToken?: boolean;
}): PageAccount | null {
  if (!who.authenticated || who.collectiveToken === true || !who.id) {
    return null;
  }
  return { id: who.id, username: who.username ?? "" };
}

export function createBrowserSignInDeps(
  serverUrl: string,
): BrowserSignInDeps {
  const login = createAuthLoginDeps();
  const client = new SwampClubClient(serverUrl);
  return {
    startDeviceAuth: (signal) =>
      login.startDeviceAuth(serverUrl, CLI_CLIENT_ID, signal),
    pollDeviceToken: (deviceCode, signal) =>
      login.pollDeviceToken(serverUrl, deviceCode, CLI_CLIENT_ID, signal),
    sessionAccount: (token, signal) => client.sessionAccount(token, signal),
    endSession: (token, signal) => client.endSession(token, signal),
    machineAccount: async (signal) => {
      const apiKey = resolveApiKey() ??
        (await new AuthRepository().load())?.apiKey;
      if (!apiKey) return null;
      return machineAccountFrom(
        await client.whoami(apiKey, signal, { retry: false }),
      );
    },
    now: () => Date.now(),
  };
}
