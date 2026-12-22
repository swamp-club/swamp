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

/**
 * How a start page reaches the server:
 * - `local`: from this machine, with no proxy in front;
 * - `remote_tls`: from elsewhere over HTTPS, so the browser signs in first;
 * - `remote`: from elsewhere over plain HTTP, with no sign-in and no terminal.
 */
export type PageConnection = "local" | "remote" | "remote_tls";

export interface PageConnectionFacts {
  /** the TCP peer: a Host header is the client's to choose */
  readonly peerAddress: string;
  /** start serves HTTPS itself */
  readonly tlsListener: boolean;
  /** --trusted-hosts was given, so a proxy may stand in front */
  readonly proxied: boolean;
  /** the Host header names a --trusted-hosts entry */
  readonly trustedHost: boolean;
  readonly origin: string | null;
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackPeer(address: string): boolean {
  return LOOPBACK_PEERS.has(address) || address.startsWith("127.");
}

export function classifyPageConnection(
  facts: PageConnectionFacts,
): PageConnection {
  // a proxy on this machine makes every visitor's peer loopback
  if (isLoopbackPeer(facts.peerAddress) && !facts.proxied) return "local";
  if (facts.tlsListener) return "remote_tls";
  if (facts.trustedHost && facts.origin?.startsWith("https://")) {
    return "remote_tls";
  }
  return "remote";
}
