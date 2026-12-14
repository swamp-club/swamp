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
import { buildServeAuthConfig } from "../src/domain/access/serve_auth_config.ts";
import { GrantBasedAccessDecisionService } from "../src/domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../src/domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../src/domain/access/policy_snapshot_loader.ts";
import { LIFECYCLE_TIMER_PRINCIPAL } from "../src/domain/access/service_principal.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { findDefinitionByIdOrName } from "../src/domain/models/model_lookup.ts";
import { createBehaviorRunAuthorizer } from "../src/serve/trigger_authorizer.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

// each case is decided twice: as the harness's user running the method through
// serve, and as the timer principal holding the same grants
const CASES: {
  label: string;
  grants: (behavior: string) => Grant[];
  restricted: boolean;
  allowed: boolean;
  timerAllowed?: boolean;
}[] = [
  {
    label: "run on the behavior",
    grants: () => [grant({ actions: ["run"] })],
    restricted: false,
    allowed: true,
  },
  {
    label: "run only, on a restricted type",
    grants: () => [grant({ actions: ["run"] })],
    restricted: true,
    allowed: false,
  },
  {
    label: "run and admin, on a restricted type",
    grants: () => [
      grant({ actions: ["run"] }),
      grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
    ],
    restricted: true,
    allowed: true,
  },
  {
    label: "an allow and a deny on the behavior",
    grants: (behavior) => [
      grant({ actions: ["run"] }),
      grant({
        effect: "deny",
        actions: ["run"],
        resource: { kind: "model", pattern: behavior },
      }),
    ],
    restricted: false,
    allowed: false,
  },
  {
    label: "no grants",
    grants: () => [],
    restricted: false,
    allowed: false,
    timerAllowed: true,
  },
];

function asTimer(grants: Grant[]): Grant[] {
  return grants.map((g) => ({
    ...g,
    subject: { kind: "service", name: LIFECYCLE_TIMER_PRINCIPAL.id },
  }));
}

async function personAllowed(
  repo: ServeRepo,
  grants: Grant[],
  restrictedModelTypes: string[],
  behavior: string,
): Promise<boolean> {
  const frames = await sendRequest(
    createServeCtx(repo, grants, { restrictedModelTypes }),
    {
      type: "model.method.run",
      id: crypto.randomUUID(),
      payload: { modelIdOrName: behavior, methodName: "noop" },
    },
  );
  return errorFrame(frames)?.error?.code !== "unauthorized";
}

async function timerAllowed(
  repo: ServeRepo,
  grants: Grant[],
  restrictedModelTypes: string[],
  behavior: string,
): Promise<boolean> {
  const authorize = createBehaviorRunAuthorizer({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: new GrantBasedAccessDecisionService(
        new PolicySnapshot(asTimer(grants), [], createConditionEvaluator()),
      ),
    },
    findBehavior: (idOrName) =>
      findDefinitionByIdOrName(repo.repoContext.definitionRepo, idOrName),
    restrictedModelTypes,
  });
  return (await authorize(LIFECYCLE_TIMER_PRINCIPAL, behavior, "noop")).allowed;
}

Deno.test("createBehaviorRunAuthorizer: a timer run is decided as a person running the method through serve, for the same grants", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "timer-probe");
    for (const c of CASES) {
      const restrictedModelTypes = c.restricted
        ? buildServeAuthConfig({
          restrictedModelTypes: repo.modelType.normalized,
        }).restrictedModelTypes
        : [];
      const grants = c.grants(model.name);
      const person = await personAllowed(
        repo,
        grants,
        restrictedModelTypes,
        model.name,
      );
      const timer = await timerAllowed(
        repo,
        grants,
        restrictedModelTypes,
        model.name,
      );
      assertEquals(person, c.allowed, `person: ${c.label}`);
      assertEquals(timer, c.timerAllowed ?? person, c.label);
    }
  }, { scopedType: true });
});
