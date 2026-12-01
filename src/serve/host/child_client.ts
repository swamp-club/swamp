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

import http from "node:http";

export const CHILD_HOSTNAME = "127.0.0.1";

// node:http reads proxyEnv; the bundled types lack it
type AgentOptions = http.AgentOptions & {
  readonly proxyEnv: Readonly<Record<string, string>>;
};

/**
 * for fetch and WebSocket; a child is never reached through a proxy. Only a
 * tcp transport makes Deno ignore the proxy variables: a client with no proxy
 * set still reads them
 */
export function childHttpClient(port: number): Deno.HttpClient {
  return Deno.createHttpClient({
    proxy: { transport: "tcp", hostname: CHILD_HOSTNAME, port },
  });
}

/** for node:http, which reads the proxy variables under NODE_USE_ENV_PROXY */
export function childHttpAgent(): http.Agent {
  const options: AgentOptions = { keepAlive: true, proxyEnv: {} };
  return new http.Agent(options);
}
