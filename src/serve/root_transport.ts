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

import { directHttpClient } from "./host/direct_client.ts";
import type { RootRoute } from "./host/root_route.ts";

/** requests to a host's root, over the one route chosen for them */
export interface RootTransport {
  /** what the route reaches, for messages */
  readonly name: string;
  post(path: string, init: Omit<RequestInit, "method">): Promise<Response>;
  /** the client is made by the first request; a serve keeps it for its life */
  close(): void;
}

export interface RootTransportOptions {
  /** trusted as well as the system's, on the verified route alone */
  readonly caCerts?: readonly string[];
  readonly fetch?: typeof fetch;
}

/** a failed request is never tried over another route */
export function createRootTransport(
  target: { readonly rootAddress: string; readonly route: RootRoute },
  options: RootTransportOptions = {},
): RootTransport {
  const { rootAddress, route } = target;
  const doFetch = options.fetch ?? fetch;
  const caCerts = options.caCerts ?? [];
  // what fronts the listener takes the address's path off, so none is sent
  const base = route.kind === "listener"
    ? `http://${new URL(rootAddress).host}`
    : rootAddress;
  let client: Deno.HttpClient | undefined;
  const clientOf = (): Deno.HttpClient | undefined => {
    if (route.kind === "listener") {
      return client ??= directHttpClient(
        route.listener.hostname,
        route.listener.port,
      );
    }
    if (caCerts.length === 0) return undefined;
    return client ??= Deno.createHttpClient({ caCerts: [...caCerts] });
  };
  return {
    name: route.kind === "listener"
      ? `${rootAddress} (at ${route.listener})`
      : rootAddress,
    async post(path, init) {
      const via = clientOf();
      return await doFetch(`${base}${path}`, {
        ...init,
        method: "POST",
        ...(via !== undefined ? { client: via } : {}),
      });
    },
    close() {
      client?.close();
      client = undefined;
    },
  };
}
