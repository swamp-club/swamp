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

import type { ServerToken } from "../models/access/server_token_model.ts";

/**
 * whether login reaches a token record: its definition is the one the name
 * resolves to (current), another one is (shadowed), or it has none (orphaned)
 */
export type ServerTokenResolution = "current" | "shadowed" | "orphaned";

export interface ServerTokenHolder {
  readonly definitionId: string;
  readonly token: ServerToken;
  readonly resolution: ServerTokenResolution;
}

export type ServerTokenChoice =
  | { readonly kind: "chosen"; readonly holder: ServerTokenHolder }
  | {
    readonly kind: "ambiguous";
    readonly holders: readonly ServerTokenHolder[];
  }
  | { readonly kind: "orphaned"; readonly holder: ServerTokenHolder }
  | { readonly kind: "none" };

export function isLiveServerToken(
  token: Pick<ServerToken, "state" | "expiresAt">,
  nowMs: number,
): boolean {
  return token.state === "active" && Date.parse(token.expiresAt) > nowMs;
}

/** a live record wins over the one login reaches; two live ones are ambiguous */
export function chooseServerTokenHolder(
  holders: readonly ServerTokenHolder[],
  nowMs: number,
): ServerTokenChoice {
  // by id, so the answer never depends on the order the records were read in
  const sorted = [...holders].sort((a, b) =>
    a.definitionId < b.definitionId
      ? -1
      : a.definitionId > b.definitionId
      ? 1
      : 0
  );
  const defined = sorted.filter((h) => h.resolution !== "orphaned");
  const live = defined.filter((h) => isLiveServerToken(h.token, nowMs));
  if (live.length > 1) return { kind: "ambiguous", holders: live };
  const holder = live[0] ??
    defined.find((h) => h.resolution === "current") ?? defined[0];
  if (holder !== undefined) return { kind: "chosen", holder };
  const orphan = sorted.find((h) => isLiveServerToken(h.token, nowMs)) ??
    sorted[0];
  return orphan === undefined
    ? { kind: "none" }
    : { kind: "orphaned", holder: orphan };
}
