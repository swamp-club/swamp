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

import type { WhoamiResponse } from "../infrastructure/http/swamp_club_client.ts";
import type { AuthGateOutcome } from "./auth_gate.ts";

export interface CollectiveTokenScopeDeps {
  loadScopeCache(): Promise<string[] | undefined>;
  whoami(): Promise<WhoamiResponse>;
  readonly gate: AuthGateOutcome | undefined;
}

export interface ResolvedCollectiveTokenScopes {
  readonly scopes: string[] | undefined;
  /** only a live answer may be written to the scope cache */
  readonly fromLiveAnswer: boolean;
}

/**
 * offline, the signed proof the gate passed on vouches for the key's scopes
 * for as long as it vouches for the key itself
 */
export async function resolveCollectiveTokenScopes(
  deps: CollectiveTokenScopeDeps,
): Promise<ResolvedCollectiveTokenScopes> {
  const cached = await deps.loadScopeCache();
  if (cached) return { scopes: cached, fromLiveAnswer: false };

  const pass = deps.gate?.kind === "pass" ? deps.gate : undefined;
  const proofScopes = pass?.proofScopes;
  if (proofScopes && pass?.authMode === "offline") {
    return { scopes: [...proofScopes], fromLiveAnswer: false };
  }

  let response: WhoamiResponse;
  try {
    response = await deps.whoami();
  } catch (error) {
    if (proofScopes) return { scopes: [...proofScopes], fromLiveAnswer: false };
    throw error;
  }
  if (!response.authenticated) {
    return { scopes: undefined, fromLiveAnswer: false };
  }
  return { scopes: response.scopes, fromLiveAnswer: true };
}
