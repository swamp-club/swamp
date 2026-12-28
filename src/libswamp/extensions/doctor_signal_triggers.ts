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

import {
  type AccessDecisionService,
  adminFallbackDecision,
} from "../../domain/access/access_decision_service.ts";
import { workflowAccessResource } from "../../domain/access/access_resources.ts";
import { principalToString } from "../../domain/access/principal.ts";
import { LIFECYCLE_TRIGGER_PRINCIPAL } from "../../domain/access/service_principal.ts";
import type {
  DeclaredSignalTrigger,
  LifecycleFinding,
} from "../../domain/models/lifecycle_doctor.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import {
  findWorkflowByIdOrName,
  workflowsSharingId,
} from "../../domain/workflows/workflow_lookup.ts";

export type SignalTriggerPolicy =
  /** a serve with auth mode none: every signal is allowed */
  | { kind: "open" }
  | {
    kind: "grants";
    service: Pick<AccessDecisionService, "decide">;
    /** read without the serve's settings, as a local run must */
    assumed: boolean;
  }
  | { kind: "unavailable"; reason: string };

export interface SignalTriggerContext {
  workflowRepo: Pick<
    WorkflowRepository,
    "findByName" | "findById" | "findAll" | "findAllById"
  >;
  policy: SignalTriggerPolicy;
  dispose?: () => Promise<void>;
}

export interface SignalTriggerCheck {
  findings: LifecycleFinding[];
  /** why part or all of the check did not run */
  skipped?: string;
}

const SENDER = principalToString(LIFECYCLE_TRIGGER_PRINCIPAL);

const SENDER_PRINCIPAL = {
  principal: LIFECYCLE_TRIGGER_PRINCIPAL,
  collectives: [],
  groups: [],
  client: undefined,
  delegation: undefined,
  agent: undefined,
};

const ASSUMED_POLICY_NOTE =
  " This run cannot see serve's settings: with auth mode none no grant is needed, and a grant in a grants file counts once serve has loaded it.";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** decides as signal delivery does, but directly, so no denial is audited */
function grantProblem(
  policy: SignalTriggerPolicy,
  workflow: Workflow,
): string | undefined {
  if (policy.kind !== "grants") return undefined;
  const { service, assumed } = policy;
  const decision = service.decide(
    SENDER_PRINCIPAL,
    "signal",
    workflowAccessResource(workflow),
  );
  if (decision?.effect === "allow") return undefined;
  const target = `workflow:${workflow.name}`;
  const note = assumed ? ASSUMED_POLICY_NOTE : "";
  if (decision !== null) {
    return `grant ${decision.grantId} denies ${SENDER} the signal action on ${target}, so every firing is refused.${note}`;
  }
  if (adminFallbackDecision(service, SENDER_PRINCIPAL) !== null) {
    return undefined;
  }
  return `no grant lets ${SENDER} signal ${target}, so every firing is refused. Allow ${SENDER} the signal action on ${target}.${note}`;
}

async function findingsOf(
  trigger: DeclaredSignalTrigger,
  context: SignalTriggerContext,
): Promise<LifecycleFinding[]> {
  const finding = (
    kind: LifecycleFinding["kind"],
    problem: string,
  ): LifecycleFinding => ({
    kind,
    type: trigger.type,
    message: `Trigger "${trigger.label}": ${problem}`,
  });
  let workflow: Workflow | null;
  let sharing: Workflow[];
  try {
    workflow = await findWorkflowByIdOrName(
      context.workflowRepo,
      trigger.workflow,
    );
    sharing = workflow === null
      ? []
      : await workflowsSharingId(context.workflowRepo, workflow);
  } catch (error) {
    return [finding(
      "signal_workflow_missing",
      `workflow "${trigger.workflow}" could not be read, so its signals are refused: ${
        messageOf(error)
      }`,
    )];
  }
  if (workflow === null) {
    return [finding(
      "signal_workflow_missing",
      `no workflow that loads has the name or id "${trigger.workflow}", so every firing is refused. swamp doctor workflows lists files that do not load.`,
    )];
  }
  const findings: LifecycleFinding[] = [];
  if (!workflow.declaresSignalKey(trigger.key)) {
    // a run started before the key was removed may still hold it
    findings.push(finding(
      "signal_key_undeclared",
      `workflow "${workflow.name}" declares the key "${trigger.key}" neither on a wait_for_signal step nor as trigger.signal, so no new run can take the signal.`,
    ));
  }
  for (const target of [workflow, ...sharing]) {
    const problem = grantProblem(context.policy, target);
    if (problem === undefined) continue;
    const shares = target === workflow
      ? ""
      : `workflow "${target.name}" has the same id as "${workflow.name}", so it must be allowed too: `;
    findings.push(finding("signal_grant_missing", `${shares}${problem}`));
  }
  return findings;
}

/** never throws, and opens the workflows and grants only when a trigger needs them */
export async function checkSignalTriggers(
  triggers: readonly DeclaredSignalTrigger[],
  open: () => Promise<SignalTriggerContext>,
): Promise<SignalTriggerCheck> {
  const findings: LifecycleFinding[] = [];
  if (triggers.length === 0) return { findings };
  try {
    const context = await open();
    try {
      for (const trigger of triggers) {
        for (const finding of await findingsOf(trigger, context)) {
          findings.push(finding);
        }
      }
    } finally {
      await context.dispose?.();
    }
    return context.policy.kind === "unavailable"
      ? {
        findings,
        skipped:
          `Cannot check the signal grants of lifecycle triggers: ${context.policy.reason}`,
      }
      : { findings };
  } catch (error) {
    return {
      findings,
      skipped: `Cannot check lifecycle signal triggers: ${messageOf(error)}`,
    };
  }
}
