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

/** a read that settles within this shows the skeleton alone */
export const LOADING_GRACE_MS = 3_000;

export type LoadingStatus =
  | { readonly kind: "quiet" }
  | { readonly kind: "waiting-connection" }
  | { readonly kind: "slow"; readonly seconds: number };

export function loadingStatus(
  startedAt: number,
  now: number,
  connected: boolean,
): LoadingStatus {
  const elapsed = Math.max(0, now - startedAt);
  // the socket starts closed on every page load, so its wait gets the grace too
  if (elapsed < LOADING_GRACE_MS) return { kind: "quiet" };
  // reads are refused while the socket is down and resent when it is back
  if (!connected) return { kind: "waiting-connection" };
  return { kind: "slow", seconds: Math.floor(elapsed / 1000) };
}
