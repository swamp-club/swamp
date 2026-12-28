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

import { assertEquals } from "@std/assert";
import { Ceiling } from "../access/ceiling.ts";
import { actingAgentOf, RunningAgents } from "./running_agents.ts";

Deno.test("actingAgentOf: names the agent and run behind a running agent's key", () => {
  const definition = {
    name: "triage",
    version: 1,
    ceiling: Ceiling.parse({
      version: 1,
      ceiling: [{ actions: ["read"], resource: "model:*" }],
    }),
  };
  const agentRunId = crypto.randomUUID();
  const { key } = new RunningAgents().start(definition, agentRunId);
  assertEquals(actingAgentOf(key), { agent: "triage", agentRunId });
});

Deno.test("actingAgentOf: an agent's own name may look like a key", () => {
  const ceiling = Ceiling.parse({
    version: 1,
    ceiling: [{ actions: ["read"], resource: "model:*" }],
  });
  for (const name of ["a@1/b", "a@1/b/c", "@1/b/c", "a@2", "@acme/agent"]) {
    const { key } = new RunningAgents().start(
      { name, version: 3, ceiling },
      "run-1",
    );
    assertEquals(actingAgentOf(key), { agent: name, agentRunId: "run-1" });
  }
});

Deno.test("actingAgentOf: gives a key of another shape whole", () => {
  assertEquals(actingAgentOf("helper"), { agent: "helper" });
});

Deno.test("RunningAgents: an agent has a ceiling only while its run lasts", () => {
  const running = new RunningAgents();
  const ceiling = Ceiling.parse({
    version: 1,
    ceiling: [{ actions: ["read"], resource: "model:*" }],
  });
  const agent = running.start({ name: "triage", version: 1, ceiling }, "run-1");
  assertEquals(running.standingOf(agent.key), { kind: "active", ceiling });
  agent.release();
  assertEquals(running.standingOf(agent.key), { kind: "unknown" });
});
