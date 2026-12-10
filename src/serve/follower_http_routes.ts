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

import { ServeNotLeaderError } from "../domain/datastore_v3/serve_leader.ts";
import {
  type FollowerGate,
  followerHttpForward,
  followerRefusal,
} from "./follower_requests.ts";
import { type LeaderLink, notLeaderResponse } from "./leader_link.ts";

export const DEVICE_TOKEN_PATHS: ReadonlySet<string> = new Set([
  "/auth/device/token",
  "/auth/dashboard/device/token",
]);

interface FollowerRouteContext {
  followerGate?: FollowerGate;
  leaderLink?: LeaderLink;
}

/**
 * a device-flow poll mints through the commit log, which only the leader
 * writes: forwarded before the provider is polled, so a follower never consumes
 * the device code
 */
export function forwardDeviceTokenPoll(
  req: Request,
  ctx: FollowerRouteContext,
  clientIp: string,
): Promise<Response> | undefined {
  if (req.method !== "POST") return undefined;
  if (!DEVICE_TOKEN_PATHS.has(new URL(req.url).pathname)) return undefined;
  return followerHttpForward("auth.device.token", req, ctx, {
    clientIp,
    nameLeader: false,
  });
}

/**
 * the code is redeemed at this node's own root, so the exchange is never
 * forwarded: a follower refuses before the code is spent
 */
export function refuseExchangeOnFollower(
  gate: FollowerGate | undefined,
): Response | undefined {
  const refusal = followerRefusal("auth.exchange", gate);
  return refusal === undefined ? undefined : notLeaderResponse(refusal, false);
}

/**
 * a follower passes the worker data plane to the leader, which holds the
 * workers' session credentials; with no leader known a write could only fail,
 * so it is refused and a read is left to this node
 */
export async function dataPlaneOnFollower(
  req: Request,
  link: LeaderLink,
  clientIp: string,
): Promise<Response | undefined> {
  // Not authenticated here: a refusal names no leader.
  if (link.address() !== undefined) {
    return await link.forward(req, { clientIp, nameLeader: false });
  }
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  return notLeaderResponse(new ServeNotLeaderError(undefined), false);
}
