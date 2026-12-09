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

import { ModelType } from "../models/model_type.ts";
import { isUuid } from "../models/uuid.ts";
import type { WorkflowReferences } from "./workflow_summary.ts";

export interface DefinitionTypeEntry {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** an auto-definition, which a primary definition of the same name shadows */
  readonly auto?: boolean;
}

function add(into: Map<string, Set<string>>, key: string, type: string) {
  const types = into.get(key) ?? new Set<string>();
  types.add(type);
  into.set(key, types);
}

/** a name several primary definitions share gives all their types, where a run calls the first it reads */
export class DefinitionTypeLookup {
  readonly #primaryByName = new Map<string, Set<string>>();
  readonly #autoByName = new Map<string, Set<string>>();
  readonly #byId = new Map<string, Set<string>>();

  private constructor() {}

  static of(entries: Iterable<DefinitionTypeEntry>): DefinitionTypeLookup {
    const lookup = new DefinitionTypeLookup();
    for (const entry of entries) {
      const type = ModelType.normalize(entry.type);
      if (type.length === 0) continue;
      add(
        entry.auto ? lookup.#autoByName : lookup.#primaryByName,
        entry.name,
        type,
      );
      add(lookup.#byId, entry.id.toLowerCase(), type);
    }
    return lookup;
  }

  typesOf(reference: string): ReadonlySet<string> {
    const byName = this.#primaryByName.get(reference) ??
      this.#autoByName.get(reference);
    if (byName !== undefined) return byName;
    if (!isUuid(reference)) return new Set();
    return this.#byId.get(reference.toLowerCase()) ?? new Set();
  }
}

/** normalized and sorted, without the types the steps already name directly */
export function typesThroughDefinitions(
  references: WorkflowReferences,
  lookup: DefinitionTypeLookup,
): string[] {
  const direct = new Set(references.types);
  const found = new Set<string>();
  for (const reference of references.definitions) {
    for (const type of lookup.typesOf(reference)) {
      if (!direct.has(type)) found.add(type);
    }
  }
  return [...found].sort();
}
