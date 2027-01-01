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

/**
 * a run invokes its steps' targets under only the workflow's own run grant, so
 * whoever adds a step must be allowed to run its target; stored steps are not
 * re-checked
 */

import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { expressionsAddedByEdit } from "../../domain/expressions/expression_references.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import {
  analyzeWorkflowExpressions,
  changedStepTargets,
  hasComputedDefinitionTags,
  isComputedStepTarget,
  readsSelfOrInputs,
  stepRetargetSourcesChanged,
  type StepTarget,
  stepTargetKey,
  workflowStepTargets,
} from "../../domain/workflows/step_targets.ts";
import { findWorkflowByIdOrName } from "../../domain/workflows/workflow_lookup.ts";
import {
  modelAccessResource,
  unresolvedAccessResource,
  workflowAccessResource,
} from "./resource_resolution.ts";
import {
  type ConnectionContext,
  creationTagResources,
  isAdminOnlyModelType,
  type RequestAuthority,
} from "./shared.ts";
import {
  authorizeExpressionReferences,
  shown,
} from "./expression_reference_authorization.ts";

/**
 * the refusal is worded the same whether the target exists or is denied;
 * refusals are audited, nothing is sent
 */
export async function authorizeStepTargets(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  targets: readonly StepTarget[],
  computedModelRun?: { raw: string; unanalyzable: boolean },
): Promise<string | undefined> {
  // An expression that runs a model it computes (`model.method(inputs.m,
  // ...)`) can run any model, as a computed step target can.
  if (
    computedModelRun !== undefined &&
    !authority.allows("admin", { kind: "access", name: "*", fields: {} })
  ) {
    return computedModelRun.unanalyzable
      ? `Access denied: expression ${
        shown(computedModelRun.raw)
      } could not be analyzed, and one that may run a model method needs ` +
        `admin`
      : `Access denied: expression ${
        shown(computedModelRun.raw)
      } runs a model method it computes, which needs admin`;
  }
  for (const target of targets) {
    if (!await stepAllowed(authority, ctx, target)) {
      return `Access denied: a workflow step added here runs ${
        describe(target)
      }`;
    }
    if (!definitionTagsAllowed(authority, ctx, target)) {
      return `Access denied: a workflow step added here sets definition tags on ${
        describe(target)
      }, which needs tag on it with and without them`;
    }
  }
  return undefined;
}

/**
 * computed tags are known only when the step runs, so they need tag on every
 * behavior; a restricted type was judged as admin, which covers its tags
 */
function definitionTagsAllowed(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  target: StepTarget,
): boolean {
  if (
    target.kind !== "direct" || target.definitionTags === undefined ||
    isComputedStepTarget(target)
  ) return true;
  const modelType = normalizedType(target.modelType);
  if (
    isAdminOnlyModelType(
      target.modelType,
      modelType,
      ctx.authConfig.restrictedModelTypes,
    )
  ) return true;
  if (hasComputedDefinitionTags(target)) {
    return authority.allowsAll("tag", "model");
  }
  return creationTagResources({
    kind: "model",
    name: target.modelName,
    fields: { name: target.modelName, modelType },
  }, target.definitionTags).every((resource) =>
    authority.allows("tag", resource)
  );
}

/**
 * changing a stored step that runs a restricted or control-plane model changes
 * what it runs with, so it needs admin as adding it does; a changed step with a
 * computed model needs admin too
 */
export async function authorizeChangedSteps(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  targets: readonly StepTarget[],
): Promise<string | undefined> {
  for (const target of targets) {
    if (target.kind === "workflow") continue;
    const fields = await adminOnlyStepFields(ctx, target);
    if (
      fields &&
      !authority.allows("admin", { kind: "access", name: "*", fields })
    ) {
      return `Access denied: a workflow step changed here runs ${
        describe(target)
      }, which needs admin`;
    }
  }
  return undefined;
}

async function adminOnlyStepFields(
  ctx: ConnectionContext,
  target: Exclude<StepTarget, { kind: "workflow" }>,
): Promise<Record<string, unknown> | undefined> {
  if (isComputedStepTarget(target)) return {};
  const name = target.kind === "model"
    ? target.modelIdOrName
    : target.modelName;
  let definition = null;
  try {
    definition = await findDefinitionByIdOrName(
      ctx.repoContext.definitionRepo,
      name,
    );
  } catch {
    // A target whose fields cannot be read cannot be judged; require admin.
    return {};
  }
  const typeArg = target.kind === "direct" ? target.modelType : undefined;
  if (
    !isAdminOnlyModelType(
      typeArg,
      definition?.type.normalized,
      ctx.authConfig.restrictedModelTypes,
    )
  ) return undefined;
  // Without a definition only a direct step's type can restrict it.
  const base = definition
    ? modelAccessResource(definition, "model").fields
    : { name, modelType: normalizedType(typeArg ?? name), tags: {} };
  return { ...base, methodName: target.methodName };
}

function describe(target: StepTarget): string {
  switch (target.kind) {
    case "model":
      return `behavior ${target.modelIdOrName} method ${target.methodName}`;
    case "direct":
      return `behavior ${target.modelName} (${target.modelType}) method ${target.methodName}`;
    case "workflow":
      return `workflow ${target.workflowIdOrName}`;
  }
}

async function stepAllowed(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  target: StepTarget,
): Promise<boolean> {
  const allowed = (action: "run" | "admin", resource: AccessResource) =>
    authority.allows(action, resource);
  const restricted = ctx.authConfig.restrictedModelTypes;

  if (isComputedStepTarget(target)) {
    // the run decides the target: a nested workflow needs run on every
    // workflow; a model can be any model, which the engine does not gate, so it
    // needs admin
    return target.kind === "workflow"
      ? authority.allowsAll("run", "workflow")
      : allowed("admin", { kind: "access", name: "*", fields: {} });
  }

  if (target.kind === "workflow") {
    let workflow = null;
    try {
      workflow = await findWorkflowByIdOrName(
        ctx.repoContext.workflowRepo,
        target.workflowIdOrName,
      );
    } catch {
      // A target whose fields cannot be read cannot be judged; refuse.
      return false;
    }
    return allowed(
      "run",
      workflow
        ? workflowAccessResource(workflow)
        : unresolvedAccessResource("workflow", target.workflowIdOrName),
    );
  }

  const name = target.kind === "model"
    ? target.modelIdOrName
    : target.modelName;
  let definition = null;
  try {
    definition = await findDefinitionByIdOrName(
      ctx.repoContext.definitionRepo,
      name,
    );
  } catch {
    // A target whose fields cannot be read cannot be judged; refuse.
    return false;
  }
  const typeArg = target.kind === "direct" ? target.modelType : undefined;
  const base = definition
    ? modelAccessResource(definition, "model")
    : target.kind === "direct"
    ? {
      kind: "model" as const,
      name,
      fields: {
        name,
        modelType: normalizedType(target.modelType),
        tags: {},
      },
    }
    : unresolvedAccessResource("model", name);
  const resource: AccessResource = {
    ...base,
    fields: { ...base.fields, methodName: target.methodName },
  };
  if (
    isAdminOnlyModelType(typeArg, definition?.type.normalized, restricted)
  ) {
    return allowed("admin", {
      kind: "access",
      name: "*",
      fields: resource.fields,
    });
  }
  if (!allowed("run", resource)) return false;
  // untagged above as well, so chosen tags never satisfy a grant on their own
  if (
    !definition && target.kind === "direct" && target.definitionTags &&
    !hasComputedDefinitionTags(target) &&
    !allowed("run", {
      ...resource,
      fields: { ...resource.fields, tags: { ...target.definitionTags } },
    })
  ) return false;
  if (typeArg) {
    const type = normalizedType(typeArg);
    return allowed("run", {
      kind: "model",
      name: type,
      fields: {
        name: type,
        modelType: type,
        tags: {},
        methodName: target.methodName,
      },
    });
  }
  return true;
}

function normalizedType(typeArg: string): string {
  try {
    return ModelType.create(typeArg).normalized;
  } catch {
    return typeArg;
  }
}

/** an edit from a workflow with no steps: every step and expression is added */
export function authorizeNewWorkflow(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  workflow: Workflow,
): Promise<string | undefined> {
  const empty = Workflow.create({ id: workflow.id, name: workflow.name });
  return authorizeWorkflowEdit(authority, ctx, empty, workflow);
}

/**
 * a change to the workflow's inputs or a step's forEach re-checks computed
 * targets that read inputs or self, since those can retarget them
 */
export async function authorizeWorkflowEdit(
  authority: RequestAuthority,
  ctx: ConnectionContext,
  before: Workflow,
  after: Workflow,
): Promise<string | undefined> {
  // A workflow's inputs.* and self.* come from its input defaults and its
  // steps' forEach, so only a change there can retarget what is stored.
  const retargetable = stepRetargetSourcesChanged(before, after);
  // A step now running a different target sends its inputs somewhere new,
  // so every expression in it is checked again.
  const storedAt = new Map(
    workflowStepTargets(before).map((t) => [t.location, stepTargetKey(t)]),
  );
  const retargetedSteps = workflowStepTargets(after)
    .filter((t) => storedAt.get(t.location) !== stepTargetKey(t))
    .flatMap((t) => (t.location ? [t.location] : []));
  const added = expressionsAddedByEdit(
    analyzeWorkflowExpressions(before),
    analyzeWorkflowExpressions(after),
    retargetable,
    retargetedSteps,
  );
  const refusal = await authorizeExpressionReferences(
    authority,
    ctx,
    added,
    "allowed",
  );
  if (refusal) return refusal.message;
  const stored = new Set(workflowStepTargets(before).map(stepTargetKey));
  // A guard or assert that calls model.method runs that method as a step
  // does, so it is held to the same check.
  const expressionRuns: StepTarget[] = added.flatMap(({ references }) =>
    references.runTargets.map(({ model, method }) => ({
      kind: "model" as const,
      modelIdOrName: model,
      methodName: method,
    }))
  );
  const checked = workflowStepTargets(after).filter((target) =>
    !stored.has(stepTargetKey(target)) ||
    (retargetable && isComputedStepTarget(target) &&
      readsSelfOrInputs(target)) ||
    (retargetable && hasComputedDefinitionTags(target))
  );
  const stepRefusal = await authorizeStepTargets(
    authority,
    ctx,
    [...checked, ...expressionRuns],
    ((computed) =>
      computed && {
        raw: computed.raw,
        unanalyzable: computed.references.unanalyzable,
      })(added.find(({ references }) => references.runsComputed)),
  );
  if (stepRefusal) return stepRefusal;
  // a stored step whose inputs, method or conditions change keeps its target
  // and passes the check above, but what it runs with changed
  const checkedAt = new Set(checked.map((t) => t.location));
  return await authorizeChangedSteps(
    authority,
    ctx,
    changedStepTargets(before, after).filter((t) => !checkedAt.has(t.location)),
  );
}
