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
import { GrantBasedAccessDecisionService } from "../src/domain/access/grant_based_access_decision_service.ts";
import { parseGrantFile } from "../src/domain/access/grant_file.ts";
import { PolicySnapshot } from "../src/domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../src/domain/access/policy_snapshot_loader.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import {
  LIFECYCLE_TIMER_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
} from "../src/domain/access/service_principal.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { findDefinitionByIdOrName } from "../src/domain/models/model_lookup.ts";
import { createBehaviorRunAuthorizer } from "../src/serve/trigger_authorizer.ts";
import {
  grant,
  saveModel,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

function grantsFrom(content: string): Grant[] {
  const parsed = parseGrantFile("operator.yaml", content);
  assertEquals(parsed.errors, []);
  return parsed.entries.map((entry) => {
    const subject = entry.subject;
    if (subject.kind === "username") throw new Error("no username subjects");
    return grant({
      subject,
      effect: entry.effect,
      actions: entry.actions,
      resource: entry.resource,
    });
  });
}

async function allowed(
  repo: ServeRepo,
  principal: Principal,
  grants: Grant[],
  behavior: string,
): Promise<boolean> {
  const authorize = createBehaviorRunAuthorizer({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      ),
    },
    findBehavior: (idOrName) =>
      findDefinitionByIdOrName(repo.repoContext.definitionRepo, idOrName),
    restrictedModelTypes: [],
  });
  return (await authorize(principal, behavior, "noop")).allowed;
}

Deno.test("grants file: an operator's deny on service:lifecycle-timer parses and stops the timer default", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "timer-deny-probe");
    const deny = grantsFrom(`
grants:
  - subject: "service:lifecycle-timer"
    effect: deny
    actions: [run]
    resource: "model:*"
`);
    assertEquals(
      [
        await allowed(repo, LIFECYCLE_TIMER_PRINCIPAL, [], model.name),
        await allowed(repo, LIFECYCLE_TIMER_PRINCIPAL, deny, model.name),
      ],
      [true, false],
    );
  }, { scopedType: true });
});

Deno.test("grants file: service:lifecycle-trigger can be granted and denied from a grants file", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "trigger-deny-probe");
    const allow = grantsFrom(`
grants:
  - subject: "service:lifecycle-trigger"
    effect: allow
    actions: [run]
    resource: "model:*"
`);
    const deny = grantsFrom(`
grants:
  - subject: "service:lifecycle-trigger"
    effect: allow
    actions: [run]
    resource: "model:*"
  - subject: "service:lifecycle-trigger"
    effect: deny
    actions: [run]
    resource: "model:*"
`);
    assertEquals(
      [
        await allowed(repo, LIFECYCLE_TRIGGER_PRINCIPAL, allow, model.name),
        await allowed(repo, LIFECYCLE_TRIGGER_PRINCIPAL, deny, model.name),
      ],
      [true, false],
    );
  }, { scopedType: true });
});
