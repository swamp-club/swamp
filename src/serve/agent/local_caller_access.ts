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

import { DIRECT_CLI_CLIENT } from "../../domain/access/client.ts";
import type { Grant } from "../../domain/models/access/grant_model.ts";
import { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { createConditionEvaluator } from "../../domain/access/policy_snapshot_loader.ts";
import { PolicySnapshot } from "../../domain/access/policy_snapshot.ts";
import {
  type Principal,
  principalToString,
} from "../../domain/access/principal.ts";
import { RunningAgents } from "../../domain/agents/running_agents.ts";
import type { CallerAccessPort } from "../../domain/vaults/run_scope_ports.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import { callerAccessPort } from "./caller_access.ts";

/** whoever runs swamp here owns the repo, so nothing but a ceiling limits them */
const OWNER: Principal = { kind: "user", id: "local" };

const OWNS_THE_REPO: Grant = {
  id: "builtin:local-owner",
  subject: { kind: "user", name: OWNER.id },
  effect: "allow",
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
  source: "method",
  createdBy: OWNER,
  createdAt: new Date(0).toISOString(),
  state: "active",
};

export type LocalRepo = Pick<
  ConnectionContext,
  "repoDir" | "repoContext" | "datastoreConfig" | "datastoreResolver"
>;

/**
 * context.asCaller without a serve: the same requests through the same
 * handlers, so secrets, tokens and writes are withheld here as they are there.
 * Grants in the repo are for people who reach it through serve
 */
export function localCallerAccessPort(repo: LocalRepo): CallerAccessPort {
  const runningAgents = new RunningAgents();
  const snapshot = new PolicySnapshot(
    [OWNS_THE_REPO],
    [],
    createConditionEvaluator(),
  );
  const ctx: ConnectionContext = {
    ...repo,
    runningAgents,
    authConfig: {
      mode: "token",
      admins: [],
      allowedCollectives: [],
      allowedUsers: [],
      oauthProvider: "",
      groupsField: "",
      restrictedModelTypes: [],
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
    policySnapshotLoader: {
      snapshot,
      decisionService: new GrantBasedAccessDecisionService(snapshot, {
        writeImpliesTag: true,
        agents: runningAgents,
      }),
    } as ConnectionContext["policySnapshotLoader"],
  };
  const caller = {
    access: {
      principal: OWNER,
      collectives: [],
      groups: [],
      sourceIp: "local",
      client: DIRECT_CLI_CLIENT,
      agent: undefined,
    },
    principal: principalToString(OWNER),
  };
  return callerAccessPort(
    ctx,
    () => Promise.resolve({ caller, principal: OWNER }),
  );
}
