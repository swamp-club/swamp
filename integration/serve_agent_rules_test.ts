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
import {
  assertPinnedSet,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

async function sites(pattern: RegExp): Promise<string[]> {
  const found: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const rel = repoRelative(filePath);
    const source = await Deno.readTextFile(filePath);
    let site = 0;
    for (const _ of source.matchAll(pattern)) found.push(`${rel}#${++site}`);
  }
  return found.sort();
}

Deno.test("agent rules: only the agent runtime names a connection's agent", async () => {
  // a method acting as its caller, the requester, and the declaration
  assertPinnedSet(
    await sites(/\bsetConnectionAgent\(/g),
    [
      "src/serve/agent/agent_request.ts#1",
      "src/serve/agent/caller_access.ts#1",
      "src/serve/handlers/shared.ts#1",
    ],
    "calls that set a connection's agent",
    "an agent set from anything a client sends lets that client choose its ceiling",
  );
});

Deno.test("agent rules: one predicate says whether a caller is under a ceiling", async () => {
  // shared.ts: isCeilinged itself, and the surfaces a delegation may use but an app may not
  assertPinnedSet(
    (await sites(/\bisIntegrationClient\(\w+\.client\)/g)).filter((site) =>
      site.startsWith("src/serve/")
    ),
    [
      "src/serve/handlers/shared.ts#1",
      "src/serve/handlers/shared.ts#2",
    ],
    "checks for an integration's caller",
    "a check that forgets agents gives one what its ceiling refuses; use isCeilinged",
  );
});

Deno.test("agent rules: only asCaller.runModel lets an agent run on its caller's admin right", async () => {
  assertPinnedSet(
    (await sites(/\badminFallbackDecision\(/g)).filter((site) =>
      site.startsWith("src/serve/agent/")
    ),
    ["src/serve/agent/caller_access.ts#1"],
    "admin fallbacks made for an agent",
    "a request that rests on it can run whatever the ceiling names",
  );
  // the declaration, and the step policy of asCaller.runModel
  assertPinnedSet(
    await sites(/\btoolRunDecisions\(/g),
    [
      "src/serve/agent/caller_access.ts#1",
      "src/serve/agent/caller_access.ts#2",
    ],
    "uses of the admin right for a tool run",
    "a request that rests on it can run whatever the ceiling names",
  );
});

Deno.test("agent rules: no request names an agent for its own connection", async () => {
  assertEquals(await sites(/payload\??\.agent\b/g), []);
});

// Each authenticates a person or serve itself, or explains one: no agent runs
// behind it. A decision on an agent's connection must carry that agent instead.
const AGENT_LEFT_UNDEFINED = [
  "src/cli/commands/access_check.ts#1",
  "src/cli/commands/serve.ts#1",
  "src/cli/commands/serve.ts#2",
  "src/cli/commands/serve.ts#3",
  "src/domain/access/grant_based_access_decision_service.ts#1",
  "src/libswamp/extensions/doctor_signal_triggers.ts#1",
  "src/serve/admin_auth.ts#1",
  "src/serve/admin_auth.ts#2",
  // the caller's own admin right, once the ceiling has named the run
  "src/serve/agent/caller_access.ts#1",
  // the run's own starter, whose agent is set as it opens
  "src/serve/agent/caller_access.ts#2",
  // whoever runs swamp here, with no serve
  "src/serve/agent/local_caller_access.ts#1",
  "src/serve/datastore_api.ts#1",
  // access.can-i answers what the caller may do
  "src/serve/handlers/access_handlers.ts#1",
  "src/serve/http_caller_auth.ts#1",
  "src/serve/http_caller_auth.ts#2",
  "src/serve/run_vault_access_policy.ts#1",
  "src/serve/run_vault_access_policy.ts#2",
  "src/serve/run_vault_access_policy.ts#3",
  "src/serve/run_vault_access_policy.ts#4",
  "src/serve/signal_http.ts#1",
  "src/serve/signal_http.ts#2",
  "src/serve/signal_sender.ts#1",
  "src/serve/trigger_authorizer.ts#1",
];

Deno.test("agent rules: only a person's or serve's own caller leaves the agent undefined", async () => {
  assertPinnedSet(
    await sites(/\bagent:\s*undefined\b/g),
    AGENT_LEFT_UNDEFINED,
    "callers with the agent left undefined",
    "a decision for an agent without its name gets the caller's full rights",
  );
});

Deno.test("agent rules: a definition's approval is recorded only where the writer is checked to be an admin", async () => {
  assertPinnedSet(
    await sites(
      /\.approve\(\s*\w*[tT]ype\b|\.approve\(\s*ModelType\b|\.approve\(modelDef\b/g,
    ),
    [
      // an installed type's upgrade of content already approved
      "src/domain/models/definition_approval.ts#1",
      "src/serve/admin_defined_types.ts#1",
    ],
    "records of an admin's approval",
    "a write that records one itself approves whatever anyone saves; call approveAdminDefinition",
  );
  assertPinnedSet(
    await sites(/new ControlPlaneDefinitionApprovals\(/g),
    ["src/serve/admin_defined_types.ts#1"],
    "openings of the approval store",
    "another opening can record an approval without the admin check",
  );
});
