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

import { UserError } from "../errors.ts";
import { Definition, type DefinitionData } from "../definitions/definition.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import { ModelType } from "../models/model_type.ts";
import { RENAMED_VAULT_TYPES } from "../vaults/vault_types.ts";
import { Workflow, type WorkflowInput } from "../workflows/workflow.ts";
import {
  namedStepReferences,
  type ReferenceTargets,
  type StepReference,
  type UnresolvedStepReference,
} from "./step_references.ts";

export const PROMOTION_ITEM_KINDS = [
  "extension",
  "vault",
  "behavior",
  "workflow",
] as const;

export type PromotionItemKind = typeof PROMOTION_ITEM_KINDS[number];

export type PromotionItemContent = Readonly<Record<string, unknown>>;

export type PromotionWorkflowResult =
  | {
    readonly ok: true;
    readonly item: PromotionItem;
    readonly computed: readonly StepReference[];
  }
  | {
    readonly ok: false;
    readonly unresolved: readonly UnresolvedStepReference[];
  };

export function promotionItemKey(
  kind: PromotionItemKind,
  name: string,
): string {
  return `${kind}:${name}`;
}

// a save keeps only what survives JSON, so a Date or NaN compares as what is stored
export function asStored(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value) ?? "null");
}

function requireText(
  kind: PromotionItemKind,
  field: string,
  value: string,
): void {
  if (value.trim() === "") {
    throw new UserError(`The ${field} of a promoted ${kind} cannot be empty.`);
  }
}

function currentVaultType(type: string): string {
  const key = type.toLowerCase();
  return Object.hasOwn(RENAMED_VAULT_TYPES, key)
    ? RENAMED_VAULT_TYPES[key]
    : type;
}

export class PromotionItem {
  private constructor(
    readonly kind: PromotionItemKind,
    readonly name: string,
    private readonly data: Record<string, unknown>,
  ) {}

  static extension(name: string, version: string): PromotionItem {
    requireText("extension", "name", name);
    requireText("extension", "version", version);
    return new PromotionItem("extension", name, { name, version });
  }

  static vault(type: string, name: string): PromotionItem {
    requireText("vault", "type", type);
    requireText("vault", "name", name);
    return new PromotionItem("vault", name, {
      type: currentVaultType(type),
      name,
    });
  }

  static behavior(type: string, data: unknown): PromotionItem {
    const normalized = ModelType.create(type).normalized;
    const stored = asStored(
      Definition.fromData(asStored(data) as DefinitionData).toData(),
    );
    const name = stored.name as string;
    if (
      stored.type &&
      ModelType.create(stored.type as string).normalized !== normalized
    ) {
      throw new UserError(
        `Behavior "${name}" declares type "${stored.type}" but was read as "${normalized}".`,
      );
    }
    return new PromotionItem("behavior", name, { ...stored, type: normalized });
  }

  static workflow(
    data: unknown,
    targets: ReferenceTargets,
  ): PromotionWorkflowResult {
    // the entity and not the schema: a save drops what Step.toData leaves out
    const workflow = Workflow.fromData(asStored(data) as WorkflowInput);
    const named = namedStepReferences(workflow.toData(), targets);
    if (!named.ok) return named;
    return {
      ok: true,
      item: new PromotionItem(
        "workflow",
        workflow.name,
        asStored(named.workflow),
      ),
      computed: named.computed,
    };
  }

  get key(): string {
    return promotionItemKey(this.kind, this.name);
  }

  get content(): PromotionItemContent {
    return structuredClone(this.data);
  }

  equals(other: PromotionItem): boolean {
    return this.kind === other.kind && this.name === other.name &&
      canonicalJson(this.data) === canonicalJson(other.data);
  }
}
