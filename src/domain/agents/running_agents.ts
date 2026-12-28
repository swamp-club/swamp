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

import type { AgentLookup, AgentStanding } from "../access/agent_ceiling.ts";
import type { Ceiling } from "../access/ceiling.ts";

const RUN_KEY = /^(.+)@\d+\/([^/]+)\/[^/]+$/;

/** the agent and run behind a decision's agent, for people to read */
export interface ActingAgent {
  readonly agent: string;
  readonly agentRunId?: string;
}

/** a key of another shape is given whole, so an agent never goes unnamed */
export function actingAgentOf(key: string): ActingAgent {
  const [, agent, agentRunId] = RUN_KEY.exec(key) ?? [];
  return agent === undefined ? { agent: key } : { agent, agentRunId };
}

/** what a run of an agent starts with; a later edit changes no run under way */
export interface StartedAgent {
  readonly name: string;
  readonly version: number;
  readonly ceiling: Ceiling;
}

/** the name a running agent's decisions are made under, and how it is ended */
export interface RunningAgent {
  readonly key: string;
  release(): void;
}

/**
 * Only an agent that is running has a ceiling to decide by, and it is the one
 * its run started with. A decision made after the run ended finds no agent, so
 * it is refused
 */
export class RunningAgents implements AgentLookup {
  readonly #running = new Map<string, AgentStanding>();

  start(definition: StartedAgent, runId: string): RunningAgent {
    // one run may act as its caller several times at once, so each has its own
    const key =
      `${definition.name}@${definition.version}/${runId}/${crypto.randomUUID()}`;
    this.#running.set(key, { kind: "active", ceiling: definition.ceiling });
    return { key, release: () => void this.#running.delete(key) };
  }

  standingOf(agent: string): AgentStanding {
    return this.#running.get(agent) ?? { kind: "unknown" };
  }
}
