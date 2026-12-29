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

import { EVENT_SOURCE_PRINCIPAL } from "../../domain/access/service_principal.ts";
import { workflowsSharingId } from "../../domain/workflows/workflow_lookup.ts";
import {
  resolveWorkflowTarget,
  workflowAccessResource,
} from "../handlers/resource_resolution.ts";
import {
  callerResourceDecider,
  type ConnectionContext,
} from "../handlers/shared.ts";
import { LOCAL_SOURCE_IP } from "../trigger_audit.ts";
import { missingSignalGrantText } from "./event_signal_emitter.ts";

/**
 * why the policy in force would refuse a source's next event, decided as its
 * signal is but audited nowhere; undefined too when that cannot be told, since
 * the event's own send then says what is wrong
 */
export async function foreseenSignalRefusal(
  ctx: Pick<
    ConnectionContext,
    "authConfig" | "policySnapshotLoader" | "repoContext"
  >,
  workflow: string,
): Promise<string | undefined> {
  const { workflowRepo } = ctx.repoContext;
  try {
    const target = await resolveWorkflowTarget(workflowRepo, workflow);
    if (target.status !== "found") return undefined;
    const maySignal = callerResourceDecider(
      {
        principal: EVENT_SOURCE_PRINCIPAL,
        collectives: [],
        groups: [],
        sourceIp: LOCAL_SOURCE_IP,
        agent: undefined,
      },
      "signal",
      ctx,
    );
    const sharing = await workflowsSharingId(workflowRepo, target);
    const refused = [target.resource, ...sharing.map(workflowAccessResource)]
      .find((resource) => !maySignal(resource));
    return refused && missingSignalGrantText(refused.name);
  } catch {
    return undefined;
  }
}
