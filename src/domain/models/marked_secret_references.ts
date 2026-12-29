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
import type { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { secretReadKey } from "../vaults/secret_loader.ts";
import {
  type SecretOccurrence,
  type SecretOccurrences,
  secretOccurrencesOf,
} from "../vaults/secret_occurrences.ts";
import {
  findSensitiveArgumentValues,
  hasSensitiveFields,
} from "./sensitive_field_extractor.ts";
import { coerceMethodArgs, getObjectShape } from "./zod_type_coercion.ts";

/** secretReadKey of each reference whose value stored data must not hold */
export type MarkedSecretReferences = ReadonlySet<string>;

export interface ArgumentsWithSchema {
  readonly schema: z.ZodTypeAny | undefined;
  readonly args: Record<string, unknown>;
}

/**
 * a reference is marked when any argument that carries it is: at a position its
 * schema marks sensitive, or read from a stored sensitive field; decided from
 * sentinels, so before any value is read
 */
export function markedSecretReferences(
  parts: readonly ArgumentsWithSchema[],
  registry: SecretBagRegistry,
): MarkedSecretReferences {
  const marked = new Set<string>();
  const secrets = secretOccurrencesOf(registry);
  for (const { schema, args } of parts) {
    markWithin(args, secrets, marked, ({ dataOrigin }) => dataOrigin);
    if (schema === undefined || !hasSensitiveFields(schema)) continue;
    const coerced = coerceMethodArgs(args, schema);
    for (const { value } of findSensitiveArgumentValues(schema, coerced)) {
      markWithin(value, secrets, marked, () => true);
    }
    markUnparsedText(schema, coerced, secrets, marked);
  }
  return marked;
}

function markWithin(
  value: unknown,
  secrets: SecretOccurrences,
  marked: Set<string>,
  accepts: (occurrence: SecretOccurrence) => boolean,
): void {
  if (typeof value === "string") {
    for (const occurrence of secrets.occurrencesIn(value)) {
      if (occurrence.reference && accepts(occurrence)) {
        marked.add(secretReadKey(occurrence.reference));
      }
    }
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      markWithin(item, secrets, marked, accepts);
    }
  }
}

/**
 * text where the schema expects fields, such as a whole config kept in a vault:
 * which part is the sensitive one is unknown until it is parsed
 */
function markUnparsedText(
  schema: z.ZodTypeAny,
  value: unknown,
  secrets: SecretOccurrences,
  marked: Set<string>,
): void {
  if (!hasSensitiveFields(schema)) return;
  if (typeof value === "string") {
    markWithin(value, secrets, marked, () => true);
    return;
  }
  const shape = getObjectShape(schema);
  if (!shape || value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (Object.hasOwn(shape, key)) {
      markUnparsedText(shape[key], item, secrets, marked);
    }
  }
}
