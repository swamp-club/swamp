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

import {
  type LocalSignInDates,
  tokenNeedsRenewal,
} from "../../domain/serve/local_serve.ts";

/** by the wall clock, since a daily timer stands still while a laptop sleeps */
export const SIGN_IN_CHECK_MS = 60 * 60 * 1000;

export interface SignInRenewalDeps {
  /** read from its file each time, so a check costs nothing until a renewal is due */
  readonly signIn: () => Promise<LocalSignInDates | null>;
  readonly renew: () => Promise<void>;
  readonly now: () => Date;
  readonly warn: (error: unknown) => void;
}

export async function renewSignInIfDue(deps: SignInRenewalDeps): Promise<void> {
  try {
    const signIn = await deps.signIn();
    if (signIn !== null && tokenNeedsRenewal(signIn, deps.now())) {
      await deps.renew();
    }
  } catch (error) {
    // the serves run on without it, and the next check tries again
    deps.warn(error);
  }
}

/** the returned function stops the checks and waits for one that is running */
export function startSignInRenewal(
  deps: SignInRenewalDeps,
  everyMs: number = SIGN_IN_CHECK_MS,
): () => Promise<void> {
  let running: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    running = running.then(() => renewSignInIfDue(deps));
  }, everyMs);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
