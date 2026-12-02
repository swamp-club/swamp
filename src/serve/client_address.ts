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

/** the fewest proxies `--trusted-proxy-hops` accepts, and its default */
export const DEFAULT_TRUSTED_PROXY_HOPS = 1;

/**
 * The client address behind `trustedHops` proxies that each append the address
 * they received from: the entries a client sent sit left of those the proxies
 * wrote, so it can never pick the one read here. With more than one hop that
 * holds only while the inner proxies are reachable solely through the outer.
 */
export function forwardedClientAddress(
  header: string | null | undefined,
  socketPeer: string,
  trustedHops: number,
): string {
  const entries = (header ?? "").split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return socketPeer;
  return entries[Math.max(0, entries.length - trustedHops)];
}
