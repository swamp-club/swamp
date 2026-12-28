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

import { setConnectionAgent } from "../handlers/shared.ts";
import type { HttpCaller } from "../http_caller_auth.ts";
import {
  dispatchServeRequest,
  type ServeReply,
  type ServeRequestDeps,
  type ServerRequestType,
} from "../request_dispatch.ts";
import { type ExposedRequest, REQUEST_CATALOG } from "./request_catalog.ts";

/** who an agent's requests are decided as: the caller, narrowed by the agent */
export interface ActingFor {
  readonly agent: string;
  readonly caller: HttpCaller;
  readonly sourceIp: string;
  readonly signal: AbortSignal;
}

/** sends one catalog request as the agent acting for its caller */
export type AgentRequester = (
  type: ServerRequestType,
  payload: Record<string, unknown>,
) => Promise<ServeReply>;

export function exposedRequest(
  type: ServerRequestType,
): ExposedRequest | undefined {
  // a method names the type at run time, so it may be any string
  if (!Object.hasOwn(REQUEST_CATALOG, type)) return undefined;
  const entry = REQUEST_CATALOG[type];
  return entry.access === "withheld" ? undefined : entry;
}

/**
 * Refuses to exist where nothing would enforce the agent's ceiling: with no
 * authentication, or for a caller that is itself an agent
 */
export function createAgentRequester(
  deps: ServeRequestDeps,
  acting: ActingFor,
): AgentRequester {
  if (deps.ctx.authConfig.mode === "none") {
    throw new Error(
      "An agent needs a serve with authentication: with none, nothing limits what it reads",
    );
  }
  if (acting.caller.access.principal === null) {
    throw new Error("An agent needs an authenticated caller to act for");
  }
  if (acting.caller.access.agent !== undefined) {
    throw new Error("An agent cannot act for another agent");
  }
  return async (type, payload) => {
    if (exposedRequest(type) === undefined) {
      return {
        ok: false,
        code: "not_offered",
        message: "Agents may not send this request",
      };
    }
    return await dispatchServeRequest(
      deps,
      {
        sourceIp: acting.sourceIp,
        signal: acting.signal,
        writes: false,
        asAction: false,
        prepare: (socket) => setConnectionAgent(socket, acting.agent),
      },
      acting.caller,
      type,
      payload,
    );
  };
}
