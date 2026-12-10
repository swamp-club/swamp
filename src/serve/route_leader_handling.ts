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

import { AUTH_EXCHANGE_PATH, SIGN_IN_CODE_REDEEM_PATH } from "./protocol.ts";

/**
 * forwarded: a follower passes it to the leader; refuses: a follower answers
 * serve_not_leader; read: it writes nothing a follower cannot; node-local: what
 * it writes lives where any node may write it
 */
export type FollowerHandling = "forwarded" | "refuses" | "read" | "node-local";

export interface RouteLeaderHandling {
  readonly handling: FollowerHandling;
  /** the file holding the forward or refusal, and a string it must contain */
  readonly evidence?: { readonly file: string; readonly contains: string };
}

const SERVE = "src/cli/commands/serve.ts";
const read: RouteLeaderHandling = { handling: "read" };

/**
 * every route serve answers, and how a team follower handles it; a route
 * missing here fails serve_follower_routes_rules_test, so a new writing route
 * says how a follower answers it
 */
export const ROUTE_LEADER_HANDLING: Readonly<
  Record<string, RouteLeaderHandling>
> = {
  "/": read,
  "/health": read,
  "/ready": read,
  "/ready/workers": read,
  "/auth/info": read,
  // starts a grant: a provider call and an audit event, no stored state
  "/auth/device": read,
  "/auth/dashboard/device": read,
  "/auth/device/token": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: "forwardDeviceTokenPoll(" },
  },
  "/auth/dashboard/device/token": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: "forwardDeviceTokenPoll(" },
  },
  // sessions live in the shared control plane, which every node writes
  "/auth/dashboard/session": { handling: "node-local" },
  [AUTH_EXCHANGE_PATH]: {
    handling: "refuses",
    evidence: { file: SERVE, contains: "refuseExchangeOnFollower(" },
  },
  // the codes it redeems live in this process
  [SIGN_IN_CODE_REDEEM_PATH]: { handling: "node-local" },
  "/api/v1/health": read,
  "/api/v1/health/stream": read,
  "/api/v1/cluster/instances": read,
  "/api/v1/serve/config": read,
  "/api/v1/cancel": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: '"workflow.cancel"' },
  },
  "/api/v1/cancel/{kind}/{id}": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: '"workflow.cancel"' },
  },
  // read types only, refused when the copy is stale
  "/api/v1/request": read,
  "/api/v1/action": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/http_action_route.ts",
      contains: "followerHttpForward(parsed.type",
    },
  },
  "/mcp": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/mcp/mcp_route.ts",
      contains: "MCP_WRITE_REQUEST_TYPES[0]",
    },
  },
  "/.well-known/oauth-protected-resource": read,
  "/.well-known/oauth-protected-resource/mcp": read,
  "/.well-known/oauth-authorization-server": read,
  "/oauth/authorize": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/mcp/oauth/oauth_server.ts",
      contains: 'this.#forward("oauth.authorize"',
    },
  },
  "/oauth/consent/return": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/mcp/oauth/oauth_server.ts",
      contains: '"oauth.consent.return"',
    },
  },
  "/oauth/token": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/mcp/oauth/oauth_server.ts",
      contains: 'this.#forward("oauth.token"',
    },
  },
  // registration stores nothing
  "/oauth/register": read,
  "/oauth/revoke": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/mcp/oauth/oauth_server.ts",
      contains: 'this.#forward("oauth.revoke"',
    },
  },
  "/internal/runs": read,
  "/dashboard": read,
  "/dashboard/*": read,
  "/api/v1/datastore/*": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/datastore_api.ts",
      contains: "ctx.leaderLink.forward(req",
    },
  },
  "/data/*": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: "dataPlaneOnFollower(" },
  },
  "/bundle/*": {
    handling: "forwarded",
    evidence: { file: SERVE, contains: "dataPlaneOnFollower(" },
  },
  "/api/v1/signal/*": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/signal_http.ts",
      contains: "followerHttpForward(SIGNAL_REQUEST_TYPE",
    },
  },
  "/api/v1/delegations/*": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/delegation_routes.ts",
      contains: "followerHttpForward(ROUTES[route]",
    },
  },
  "/hooks/*": {
    handling: "forwarded",
    evidence: { file: "src/serve/webhook.ts", contains: "link.forward(req" },
  },
  "/federation/v1/*": {
    handling: "forwarded",
    evidence: {
      file: "src/serve/federation/hub_routes.ts",
      contains: "deps.leader.forward(req",
    },
  },
};
