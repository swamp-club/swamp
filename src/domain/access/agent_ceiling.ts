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

import type { AccessPrincipal } from "./access_decision_service.ts";
import type { Ceiling } from "./ceiling.ts";

export type AgentStanding =
  | {
    readonly kind: "active";
    readonly ceiling: Ceiling;
    /** someone besides the caller who must also be allowed what the agent does */
    readonly alsoHeldTo?: AccessPrincipal;
  }
  | { readonly kind: "unknown" };

/** read at each decision, so a narrowed or removed agent applies at once */
export interface AgentLookup {
  standingOf(agent: string): AgentStanding;
}

export const AGENT_CEILING_GRANT_ID = "builtin:agent-ceiling";
export const AGENT_UNKNOWN_GRANT_ID = "builtin:agent-unknown";
export const AGENT_ALSO_HELD_GRANT_ID = "builtin:agent-also-held";
