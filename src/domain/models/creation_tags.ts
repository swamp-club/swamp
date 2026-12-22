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
  type BehaviorWords,
  type WordedText,
  wordedText,
} from "../behavior_wording.ts";
import type { Definition } from "../definitions/definition.ts";
import { containsExpression } from "../expressions/expression_parser.ts";
import { reservedTagRefusal } from "./data_writer.ts";

export interface CreationTags {
  readonly tags: Readonly<Record<string, string>>;
  /** given what the name holds just before it is adopted or created; throws to refuse */
  readonly recheck?: (existing: Definition | undefined) => Promise<void>;
}

const UNSAFE_TAG_KEYS: readonly string[] = [
  "__proto__",
  "constructor",
  "prototype",
];

/** an evaluated expression keeps its type, and a tag holds text */
export function tagText(value: unknown): unknown {
  return typeof value === "number" || typeof value === "boolean" ||
      typeof value === "bigint"
    ? String(value)
    : value;
}

/** names the key, never the value, which may be sensitive */
export function creationTagsRefusal(
  tags: Readonly<Record<string, unknown>> | undefined,
  source: (w: BehaviorWords) => string,
): WordedText | undefined {
  if (tags === undefined) return undefined;
  // extension code can pass anything
  if (typeof tags !== "object" || tags === null || Array.isArray(tags)) {
    return wordedText((w) => `Expected ${source(w)} to map tag keys to text.`);
  }
  for (const [key, value] of Object.entries(tags)) {
    const problem = key.trim() === ""
      ? "has an empty key"
      : UNSAFE_TAG_KEYS.includes(key)
      ? "has a key that cannot be used"
      : typeof value !== "string"
      ? "has a value that is not a string"
      : value === ""
      ? "has an empty value"
      : containsExpression(value)
      ? "holds expression text, and a tag set at creation is stored as plain text"
      : undefined;
    if (problem !== undefined) {
      return wordedText((w) => `Tag '${key}' from ${source(w)} ${problem}.`);
    }
  }
  return reservedTagRefusal(tags as Record<string, string>, source);
}

export function unheldCreationTags(
  requested: Readonly<Record<string, string>> | undefined,
  held: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(requested ?? {})
    .filter(([key, value]) => !Object.hasOwn(held, key) || held[key] !== value)
    .map(([key]) => key);
}

export function unheldCreationTagsText(
  name: string,
  keys: readonly string[],
): WordedText {
  return wordedText((w) =>
    `${w.Noun} ${name} already exists without the requested definition tags (${
      keys.join(", ")
    }), and tags are only set when a ${w.noun} is created. This run uses the tags ` +
    `it has, so a lifecycle or grant that selects on these tags does not apply. ` +
    `Run swamp ${w.noun} edit ${name} to add them.`
  );
}
