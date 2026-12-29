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

import { createHash } from "node:crypto";
import { isWaitKey } from "../signal_form.ts";
import {
  evaluateSignalTemplate,
  evaluateTemplateExpression,
  expressionProblem,
  payloadTemplateProblem,
  scopeTemplateProblem,
  soleExpression,
  type TemplateEvaluate,
  type TemplateRoots,
} from "../signal_template.ts";
import type { SourceEvent } from "./event_source.ts";

/** the only root: a mapping reads the event and nothing else of the repository */
const EVENT_ROOTS: TemplateRoots = ["event"];

export interface EventSignalMappingData {
  readonly workflow: string;
  readonly key: string;
  readonly filter?: string;
  readonly scope?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export type MappedEvent =
  | { readonly kind: "excluded" }
  | {
    readonly kind: "signal";
    readonly scope?: string;
    readonly payload: Record<string, unknown>;
  }
  /** message holds no event value, only the operator's own expression */
  | { readonly kind: "failed"; readonly message: string };

export function eventSignalMappingProblems(
  data: EventSignalMappingData,
): string[] {
  const problems: string[] = [];
  if (data.workflow.trim() === "") problems.push("workflow must not be empty");
  if (!isWaitKey(data.key)) {
    problems.push(
      `key "${data.key}" must be 1 to 64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit, and not a reserved device name`,
    );
  }
  if (data.filter !== undefined) {
    const cel = soleExpression(data.filter);
    const problem = cel === undefined
      ? "must be one ${{ }} expression"
      : expressionProblem(cel, EVENT_ROOTS);
    if (problem !== undefined) problems.push(`filter ${problem}`);
  }
  if (data.scope !== undefined) {
    const problem = scopeTemplateProblem(data.scope, EVENT_ROOTS);
    if (problem !== undefined) problems.push(`scope ${problem}`);
  }
  const problem = payloadTemplateProblem(data.payload ?? {}, EVENT_ROOTS);
  if (problem !== undefined) problems.push(problem);
  return problems;
}

/** how one source's events become signals */
export class EventSignalMapping {
  private constructor(private readonly data: EventSignalMappingData) {}

  static create(data: EventSignalMappingData): EventSignalMapping {
    const problems = eventSignalMappingProblems(data);
    if (problems.length > 0) {
      throw new Error(`Invalid signal: ${problems.join("; ")}`);
    }
    return new EventSignalMapping(structuredClone(data));
  }

  get workflow(): string {
    return this.data.workflow;
  }

  get key(): string {
    return this.data.key;
  }

  async map(
    source: string,
    event: Required<SourceEvent>,
    evaluate: TemplateEvaluate,
  ): Promise<MappedEvent> {
    const context = {
      event: {
        id: event.id,
        body: event.body,
        attributes: event.attributes,
        source,
      },
    };
    const { filter } = this.data;
    if (filter !== undefined) {
      const cel = soleExpression(filter)!;
      let passes: unknown;
      try {
        passes = await evaluateTemplateExpression(cel, context, evaluate);
      } catch {
        return failedExpression("filter", cel);
      }
      if (typeof passes !== "boolean") {
        return {
          kind: "failed",
          message: `the filter ${cel} did not give true or false`,
        };
      }
      if (!passes) return { kind: "excluded" };
    }
    const signal = await evaluateSignalTemplate(
      { scope: this.data.scope, payload: this.data.payload },
      context,
      evaluate,
    );
    if (signal.kind === "failed") {
      const field = signal.code === "scope_failed" ? "scope" : "payload";
      // the evaluator's text may repeat a value of the event
      return signal.expression !== undefined
        ? failedExpression(field, signal.expression)
        : { kind: "failed", message: signal.message };
    }
    return {
      kind: "signal",
      ...(signal.scope !== undefined ? { scope: signal.scope } : {}),
      payload: signal.payload,
    };
  }
}

function failedExpression(field: string, cel: string): MappedEvent {
  return {
    kind: "failed",
    message: `the ${field} expression ${cel} could not be evaluated`,
  };
}

/** the same for every delivery of one event, and different for any other source or event */
export function eventIdempotencyKey(source: string, eventId: string): string {
  const parts = JSON.stringify([source, eventId]);
  return `es:${createHash("sha256").update(parts).digest("hex")}`;
}
