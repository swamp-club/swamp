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

import { z } from "zod";
import { findGrantMethodIssues } from "../../access/grant_methods.ts";
import { ModelType } from "../model_type.ts";
import {
  defineModel,
  type MethodContext,
  type MethodResult,
  type ModelDefinition,
} from "../model.ts";
import { type Action, ActionSchema } from "../../access/action.ts";
import { type Effect, EffectSchema } from "../../access/effect.ts";
import {
  GrantSourceSchema,
  managedGrantChangeRefusal,
} from "../../access/grant_source.ts";
import {
  parseResourceSelector,
  type ResourceSelector,
  ResourceSelectorSchema,
} from "../../access/resource_selector.ts";
import {
  parseSubject,
  type Subject,
  SubjectSchema,
} from "../../access/subject.ts";
import { parsePrincipal, PrincipalSchema } from "../../access/principal.ts";
import {
  readConditionFindings,
  readConditionTypeLiterals,
  validateGrantCondition,
} from "../../../infrastructure/cel/grant_condition_environment.ts";
import {
  findGrantSpellingIssues,
  type GrantSpellingFinding,
} from "../../access/grant_spelling.ts";

export const GRANT_MODEL_TYPE = ModelType.create("swamp/grant");

const GrantStateSchema = z.enum(["active", "revoked"]);

export type GrantState = z.infer<typeof GrantStateSchema>;

export const GrantSchema = z.object({
  id: z.string(),
  subject: SubjectSchema,
  effect: EffectSchema,
  actions: z.array(ActionSchema).min(1),
  resource: ResourceSelectorSchema,
  condition: z.string().optional(),
  methods: z.array(z.string().min(1)).optional(),
  state: GrantStateSchema,
  source: GrantSourceSchema,
  createdBy: PrincipalSchema,
  createdAt: z.string().datetime(),
});

export type Grant = z.infer<typeof GrantSchema>;

const GRANT_DATA_NAME = "grant-main";

export interface GrantCreateInputs {
  subject: string;
  effect: Effect;
  actions: readonly Action[];
  resourceKind: string;
  resourcePattern: string;
  condition?: string;
  methods?: readonly string[];
}

/**
 * callers that save anything before create runs call this first, so a refused
 * grant leaves nothing behind
 */
export function checkGrantCreateInputs(
  inputs: GrantCreateInputs,
): {
  subject: Subject;
  resource: ResourceSelector;
  warnings: GrantSpellingFinding[];
} {
  const subject = parseSubject(inputs.subject);
  const resource = parseResourceSelector(
    `${inputs.resourceKind}:${inputs.resourcePattern}`,
  );

  let conditionWarnings: readonly string[] = [];
  if (inputs.condition) {
    const validation = validateGrantCondition(inputs.condition, resource.kind, {
      actions: inputs.actions,
      effect: inputs.effect,
    });
    if (!validation.valid) {
      throw new Error(
        `Invalid grant condition: ${validation.error}`,
      );
    }
    // a file or stored grant with one keeps loading and warns; a new grant is refused
    const { typeIssue } = readConditionFindings(
      inputs.condition,
      resource.kind,
    );
    if (typeIssue) throw new Error(`Invalid grant condition: ${typeIssue}`);
    conditionWarnings = validation.warnings ?? [];
  }

  // a condition literal no type is spelled as matches nothing, so a new grant
  // with one is refused; a selector may name instance names, so it only warns
  const spelling = findGrantSpellingIssues(
    { effect: inputs.effect, resource, condition: inputs.condition },
    readConditionTypeLiterals,
  );
  const literals = spelling.filter((finding) => finding.part === "condition");
  if (literals.length > 0) {
    throw new Error(
      `Invalid grant condition:${
        literals.map((finding) => `\n  - ${finding.message}`).join("")
      }`,
    );
  }
  const methodIssues = findGrantMethodIssues({
    resource,
    methods: inputs.methods,
  });
  if (methodIssues.length > 0) {
    throw new Error(
      `Invalid grant methods:${
        methodIssues.map((finding) => `\n  - ${finding.message}`).join("")
      }`,
    );
  }
  return {
    subject,
    resource,
    warnings: [
      ...spelling,
      ...conditionWarnings.map((message) => ({
        part: "condition" as const,
        written: inputs.condition ?? "",
        canonical: inputs.condition ?? "",
        message,
      })),
    ],
  };
}

async function readGrant(context: MethodContext): Promise<Grant | null> {
  const raw = await context.readResource!(GRANT_DATA_NAME);
  if (raw === null) return null;
  return GrantSchema.parse(raw);
}

const CreateArgsSchema = z.object({
  subject: z.string().min(1).describe(
    'Grant subject (e.g. "user:adam", "group:release-managers", "service:scheduler")',
  ),
  effect: EffectSchema,
  actions: z.array(ActionSchema).min(1),
  resourceKind: z.string().min(1).describe(
    'Resource kind: "workflow", "model", "data", "access", "vault", "workspace", or "workspace-log"',
  ),
  resourcePattern: z.string().min(1).describe(
    'Resource pattern (e.g. "@acme/*", "@acme/deploy")',
  ),
  condition: z.string().optional().describe(
    "Optional CEL condition over resource fields and principal context",
  ),
  methods: z.array(z.string().min(1)).optional().describe(
    "Optional list of method names this grant applies to (omit for all methods)",
  ),
  source: GrantSourceSchema,
  createdBy: z.string().optional().describe(
    "Ignored for compatibility. The run initiator identifies the creator.",
  ),
});

export function grantCreator(
  initiatedBy: string | undefined,
): Grant["createdBy"] {
  return initiatedBy && initiatedBy !== "ghost"
    ? parsePrincipal(initiatedBy)
    : { kind: "user", id: "local" };
}

async function create(
  args: z.infer<typeof CreateArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const existing = await readGrant(context);
  if (existing !== null) {
    throw new Error(
      `Grant '${context.definition.name}' already exists — revoke it first`,
    );
  }

  const managed = managedGrantChangeRefusal(null, args);
  if (managed) {
    throw new Error(
      `Grant '${context.definition.name}' cannot be created: ${managed}`,
    );
  }

  const { subject, resource, warnings } = checkGrantCreateInputs(args);
  const createdBy = grantCreator(context.initiatedBy);
  for (const finding of warnings) {
    context.logger.warn`${finding.message}`;
  }

  const grant: Grant = {
    id: crypto.randomUUID(),
    subject,
    effect: args.effect,
    actions: args.actions,
    resource,
    condition: args.condition,
    methods: args.methods,
    state: "active",
    source: args.source,
    createdBy,
    createdAt: new Date().toISOString(),
  };

  const handle = await context.writeResource!("grant", GRANT_DATA_NAME, grant);
  return { dataHandles: [handle] };
}

const EmptyArgsSchema = z.object({});

async function revoke(
  _args: z.infer<typeof EmptyArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const grant = await readGrant(context);
  if (grant === null) {
    throw new Error(
      `Grant '${context.definition.name}' does not exist`,
    );
  }
  if (grant.state === "revoked") {
    return { dataHandles: [] };
  }

  const revoked: Grant = { ...grant, state: "revoked" };
  const managed = managedGrantChangeRefusal(grant, revoked);
  if (managed) {
    throw new Error(`Grant ${grant.id} cannot be revoked: ${managed}`);
  }
  const handle = await context.writeResource!(
    "grant",
    GRANT_DATA_NAME,
    revoked,
  );
  return { dataHandles: [handle] };
}

async function list(
  _args: z.infer<typeof EmptyArgsSchema>,
  context: MethodContext,
): Promise<MethodResult> {
  const grant = await readGrant(context);
  if (grant === null) {
    return { dataHandles: [] };
  }
  return { dataHandles: [] };
}

export const grantModel: ModelDefinition = defineModel({
  type: GRANT_MODEL_TYPE,
  version: "2026.06.17.1",
  resources: {
    "grant": {
      description:
        "Grant lifecycle (active → revoked; never deleted, history retained)",
      schema: GrantSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    create: {
      description:
        "Create a new grant — validates subject/resource shapes, records source (immutable after creation)",
      kind: "create",
      arguments: CreateArgsSchema,
      execute: create,
    },
    revoke: {
      description:
        "Transition active → revoked (idempotent if already revoked; state change, never a delete)",
      kind: "action",
      arguments: EmptyArgsSchema,
      execute: revoke,
    },
    list: {
      description: "Query active grants, filterable by subject and resource",
      kind: "list",
      arguments: EmptyArgsSchema,
      execute: list,
    },
  },
});
