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

import type { z } from "zod";
import type { Definition } from "../domain/definitions/definition.ts";
import { matchSingleExpression } from "../domain/expressions/expression_scanner.ts";
import { expressionRoots } from "../domain/expressions/swamp_namespaces.ts";
import type {
  LifecycleRecord,
  LifecycleTrigger,
} from "../domain/models/lifecycle.ts";
import { sensitiveGlobalArgPaths } from "../domain/models/sensitive_field_extractor.ts";

export type TriggerTargetResolution =
  | {
    kind: "targets";
    targets: ReadonlyArray<{ id: string; name: string }>;
    /** names the target gave that match no definition of the type */
    missing: readonly string[];
  }
  | {
    kind: "refused";
    reason: "target_invalid" | "target_failed";
    message: string;
  };

export interface TriggerTargetSource {
  id: string;
  name: string;
  type: string;
  version: number;
  record: LifecycleRecord;
  definition: Definition;
}

export type ResolveTriggerTargets = (args: {
  trigger: LifecycleTrigger;
  targetType: string;
  source: TriggerTargetSource;
}) => Promise<TriggerTargetResolution>;

export interface TriggerTargetResolverDeps {
  /** the pass evaluator with secretResult "refuse", so a result holding a secret is refused */
  evaluate(celExpression: string, context: Record<string, unknown>): Promise<
    unknown
  >;
  globalArgumentsSchema(type: string): z.ZodTypeAny | undefined;
  findDefinitions(
    type: string,
    names: readonly string[],
  ): Promise<ReadonlyArray<{ id: string; name: string }>>;
}

function refused(
  reason: "target_invalid" | "target_failed",
  message: string,
): TriggerTargetResolution {
  return { kind: "refused", reason, message };
}

// a whole argument is withheld when any part of it is sensitive, so no
// sensitive value can be named as a target
function visibleGlobalArguments(
  args: Readonly<Record<string, unknown>>,
  schema: z.ZodTypeAny | undefined,
): Record<string, unknown> {
  const visible: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (sensitiveGlobalArgPaths(schema, { [key]: value }).length > 0) continue;
    visible[key] = value;
  }
  return visible;
}

/**
 * evaluates a trigger's target over its source behavior alone: an expression
 * reading any root but self is refused before it runs, so a target cannot
 * read other behaviors, data, env or vault
 */
export function createTriggerTargetResolver(
  deps: TriggerTargetResolverDeps,
): ResolveTriggerTargets {
  return async ({ trigger, targetType, source }) => {
    const target = "transition" in trigger.on
      ? trigger.on.transition.target
      : undefined;
    const span = target === undefined
      ? undefined
      : matchSingleExpression(target.trim(), { exact: true });
    if (!span) {
      return refused(
        "target_invalid",
        `Trigger running "${trigger.run}": target must be one \${{ }} expression.`,
      );
    }
    const cel = span.inner.trim();
    const roots = expressionRoots(cel);
    const outside = roots === undefined
      ? ["(unparsed)"]
      : [...roots].filter((root) => root !== "self");
    if (outside.length > 0) {
      return refused(
        "target_failed",
        `Trigger running "${trigger.run}": target may read only self, the ` +
          `behavior that changed state, not ${outside.join(", ")}.`,
      );
    }
    const definition = source.definition;
    const self = {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      tags: { ...definition.tags },
      globalArguments: visibleGlobalArguments(
        definition.globalArguments,
        deps.globalArgumentsSchema(source.type),
      ),
    };
    let value: unknown;
    try {
      value = await deps.evaluate(cel, { self });
    } catch (error) {
      return refused(
        "target_failed",
        `Trigger running "${trigger.run}": target could not be evaluated: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const names = typeof value === "string" ? [value] : value;
    if (
      !Array.isArray(names) ||
      names.some((name) => typeof name !== "string" || name.trim() === "")
    ) {
      return refused(
        "target_invalid",
        `Trigger running "${trigger.run}": target must give a definition ` +
          `name or a list of them.`,
      );
    }
    const wanted = [...new Set(names as string[])];
    const found = await deps.findDefinitions(targetType, wanted);
    const foundNames = new Set(found.map((d) => d.name));
    return {
      kind: "targets",
      targets: found,
      missing: wanted.filter((name) => !foundNames.has(name)),
    };
  };
}
