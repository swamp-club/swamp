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

import { isCollectiveApiKey } from "../infrastructure/persistence/api_key_source.ts";
import type { RegisterInstanceRequest } from "./oauth_client.ts";

export interface ClubRegistrationDeps {
  readonly providerUrl: string;
  readonly oauthClientId: string;
  readonly apiKey: string;
  allowedCollectives(): readonly string[];
  lookupKeyCollective(
    providerUrl: string,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<string>;
  build(
    oauthClientId: string,
    collectiveSlugs: string[],
  ): RegisterInstanceRequest;
}

// swamp-club lets a collective key register only under its own collective,
// and a personal key only under collectives its user belongs to
export class ClubRegistration {
  readonly #deps: ClubRegistrationDeps;
  #keyCollective: string | undefined;

  constructor(deps: ClubRegistrationDeps) {
    this.#deps = deps;
  }

  get oauthClientId(): string {
    return this.#deps.oauthClientId;
  }

  get apiKey(): string {
    return this.#deps.apiKey;
  }

  get dependsOnAllowedCollectives(): boolean {
    return !isCollectiveApiKey(this.#deps.apiKey);
  }

  /** undefined when this serve registers now */
  skipReason(): string | undefined {
    if (
      this.dependsOnAllowedCollectives &&
      this.#deps.allowedCollectives().length === 0
    ) {
      return "the API key is a personal key, which registers under --allowed-collectives, and that is empty; set it, or use a collective API key";
    }
    return undefined;
  }

  async request(signal: AbortSignal): Promise<RegisterInstanceRequest> {
    const reason = this.skipReason();
    if (reason !== undefined) throw new Error(`Not registering: ${reason}`);
    if (this.dependsOnAllowedCollectives) {
      return this.#deps.build(this.#deps.oauthClientId, [
        ...this.#deps.allowedCollectives(),
      ]);
    }
    // a failed lookup is not kept, so the next registration asks again
    this.#keyCollective ??= await this.#deps.lookupKeyCollective(
      this.#deps.providerUrl,
      this.#deps.apiKey,
      signal,
    );
    return this.#deps.build(this.#deps.oauthClientId, [this.#keyCollective]);
  }
}

export type ClubRegistrationSetup =
  | { readonly registration: ClubRegistration }
  | { readonly skipReason: string };

export function setUpClubRegistration(
  input:
    & Omit<ClubRegistrationDeps, "oauthClientId" | "apiKey">
    & {
      readonly oauthClientId: string | undefined;
      readonly apiKey: string | null | undefined;
    },
): ClubRegistrationSetup {
  const { oauthClientId, apiKey } = input;
  if (!oauthClientId) return { skipReason: "no OAuth client id is set" };
  if (!apiKey) {
    return {
      skipReason:
        "no swamp-club API key is set (--club-api-key-file, SWAMP_API_KEY_FILE or SWAMP_API_KEY)",
    };
  }
  return {
    registration: new ClubRegistration({ ...input, oauthClientId, apiKey }),
  };
}
