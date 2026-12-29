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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  checkPeerCapability,
  type PeerCapability,
} from "./peer_capability_check.ts";

// a node that rotates refresh tokens would end a link on a racing refresh
export const DELEGATION_LINKS_CAPABILITY = "delegation-links-2";
// an older node can't redeem a relink folded into an existing delegation
export const DELEGATION_RELINK_CAPABILITY = "delegation-links-3";
// an older node drops an MCP sign-in's resource binding and refresh rotation
export const DELEGATION_OAUTH_CAPABILITY = "delegation-oauth-1";

export type DelegationCapability = PeerCapability;

/** every live node must honour delegated tokens before one is issued */
export function checkDelegationCapability(
  store: ControlPlaneStore | undefined,
  options: { staleTtlMs?: number; capability?: string } = {},
): Promise<DelegationCapability> {
  return checkPeerCapability(store, {
    capability: options.capability ?? DELEGATION_LINKS_CAPABILITY,
    ...(options.staleTtlMs !== undefined
      ? { staleTtlMs: options.staleTtlMs }
      : {}),
  });
}
