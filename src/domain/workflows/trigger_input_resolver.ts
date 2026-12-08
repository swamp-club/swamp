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

import type { ExpressionContext } from "../expressions/model_resolver.ts";
import type { CelExpressionEvaluator } from "../expressions/cel_runtime.ts";
import {
  matchSingleExpression,
  scanExpressions,
} from "../expressions/expression_scanner.ts";
import { containsClockExpression } from "../expressions/expression_evaluation_service.ts";
import { freeRoots } from "../expressions/cel_grammar.ts";

/**
 * a scheduled fire has no payload and binds no vault, and its other trigger
 * literals have always reached the run unevaluated, so only clock reads resolve
 */
export function resolvesOnScheduledFire(celExpression: string): boolean {
  const roots = freeRoots(celExpression);
  return roots !== undefined && containsClockExpression(celExpression) &&
    [...roots].every((root) => root === "env");
}

export interface TriggerInputResolveOptions {
  /** an expression it rejects stays as written */
  readonly evaluates?: (celExpression: string) => boolean;
}

/**
 * strict: a CEL error propagates rather than silently dropping the input. No
 * secrets: the empty default scope binds no vault, so no sentinel is ever
 * persisted as run-input text
 */
export class TriggerInputResolver {
  constructor(private readonly celEvaluator: CelExpressionEvaluator) {}

  async resolve(
    triggerInputs: Record<string, unknown>,
    context: ExpressionContext,
    options: TriggerInputResolveOptions = {},
  ): Promise<Record<string, unknown>> {
    const evaluates = options.evaluates ?? (() => true);
    const resolved = await this.resolveValue(triggerInputs, context, evaluates);
    return resolved as Record<string, unknown>;
  }

  private async resolveValue(
    value: unknown,
    context: ExpressionContext,
    evaluates: (celExpression: string) => boolean,
  ): Promise<unknown> {
    if (typeof value === "string") {
      return await this.resolveString(value, context, evaluates);
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        out.push(await this.resolveValue(item, context, evaluates));
      }
      return out;
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        Object.defineProperty(out, key, {
          value: await this.resolveValue(item, context, evaluates),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return out;
    }
    return value;
  }

  private async resolveString(
    value: string,
    context: ExpressionContext,
    evaluates: (celExpression: string) => boolean,
  ): Promise<unknown> {
    const whole = matchSingleExpression(value);
    if (whole) {
      if (!evaluates(whole.inner)) return value;
      return await this.celEvaluator.evaluateAsync(whole.inner, context);
    }

    const spans = scanExpressions(value);
    if (spans.length === 0) {
      return value;
    }

    // Replace by position, so text inside one expression's string literal
    // that looks like another expression is left alone.
    let result = "";
    let last = 0;
    for (const span of spans) {
      if (!evaluates(span.inner)) continue;
      const evaluated = await this.celEvaluator.evaluateAsync(
        span.inner,
        context,
      );
      result += value.slice(last, span.start) + String(evaluated);
      last = span.end;
    }
    return result + value.slice(last);
  }
}
