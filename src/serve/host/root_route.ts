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

import { UserError } from "../../domain/errors.ts";
import { isLoopbackHost } from "../../domain/serve/loopback.ts";
import { ROOT_LISTENER_FLAG } from "./serve_process.ts";

/** the host's own plain http listener, always on loopback */
export class RootListener {
  private constructor(
    /** as a URL spells it: an IPv6 address is bracketed */
    readonly hostname: string,
    readonly port: number,
  ) {}

  static parse(text: string): RootListener {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw invalid();
    }
    if (
      url.protocol !== "http:" || !isLoopbackHost(url.hostname) ||
      url.username !== "" || url.password !== "" || url.pathname !== "/" ||
      url.search !== "" || url.hash !== "" || url.port === "0"
    ) {
      throw invalid();
    }
    // a URL drops http's default port
    return new RootListener(
      url.hostname,
      url.port === "" ? 80 : Number(url.port),
    );
  }

  /** null for an address off loopback, which no plain request may reach */
  static bound(addr: { hostname: string; port: number }): RootListener | null {
    const hostname = addr.hostname.includes(":")
      ? `[${addr.hostname}]`
      : addr.hostname;
    return isLoopbackHost(hostname) && addr.port > 0
      ? new RootListener(hostname, addr.port)
      : null;
  }

  toString(): string {
    return `http://${this.hostname}:${this.port}`;
  }
}

/** how a workspace reaches its host's root, over a path whose reply it may trust */
export type RootRoute =
  /** straight to the host's listener, past any proxy */
  | { readonly kind: "listener"; readonly listener: RootListener }
  /** over https at the root's address; a certificate vouches for the reply */
  | { readonly kind: "verified" };

/** null when neither holds: a plain http reply could be a proxy's own */
export function rootRoute(
  rootAddress: string,
  listener: RootListener | null,
): RootRoute | null {
  if (listener !== null) return { kind: "listener", listener };
  return new URL(rootAddress).protocol === "https:"
    ? { kind: "verified" }
    : null;
}

function invalid(): UserError {
  return new UserError(
    `${ROOT_LISTENER_FLAG} is given by a host to a workspace: an http URL of a loopback address and port, with no path.`,
  );
}
