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

const APP_RUN_TAG = "swamp.app";

/**
 * serve authenticated the user who started exactly this run, with a sign-in of
 * their own. Only an instance counts, so data shaped like one is never taken
 * for it.
 */
export class InitiatorCheck {
  readonly #client: string;

  constructor(client: string) {
    this.#client = client;
  }

  /** what a method sees; a copy of it is no longer an instance */
  static forMethod(
    check: unknown,
  ): { readonly client: string } | undefined {
    return typeof check === "object" && check !== null && #client in check
      ? Object.freeze({ client: check.#client })
      : undefined;
  }
}

/** an app starts runs in its viewer's session, with or without a click */
export function isAppStartedRun(
  runtimeTags: Readonly<Record<string, string>> | undefined,
): boolean {
  return runtimeTags !== undefined && Object.hasOwn(runtimeTags, APP_RUN_TAG);
}
