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

export const WAIT_SCOPE_MAX_LENGTH = 256;

export const WAIT_SCOPE_FORM =
  `1 to ${WAIT_SCOPE_MAX_LENGTH} characters, with no control, invisible formatting or line separator characters`;

// an unpaired surrogate is refused because UTF-8 encodes them all alike, which
// would give two scopes one hash
const REFUSED_IN_SCOPE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** compared as the exact string: nothing trims, folds or normalises a scope */
export function isWaitScope(value: string): boolean {
  return value.length > 0 && value.length <= WAIT_SCOPE_MAX_LENGTH &&
    !REFUSED_IN_SCOPE.test(value);
}

const SCOPE_HASH_LENGTH = 32;

const SCOPE_SEGMENT = new RegExp(`^s-([0-9a-f]{${SCOPE_HASH_LENGTH}})$`);

/**
 * a shortened hash keeps store paths short; a record names its own scope and is
 * checked against the one asked for, so a collision is unreadable, not shared
 */
export function waitScopeHash(scope: string): string {
  return createHash("sha256").update(scope, "utf8").digest("hex")
    .slice(0, SCOPE_HASH_LENGTH);
}

/**
 * scopeHash is required, undefined for an unscoped key, so a record or a bare
 * workflow and key cannot stand in for an address and lose its scope
 */
export interface ScopedWaitKey {
  readonly workflowId: string;
  readonly key: string;
  readonly scopeHash: string | undefined;
}

export function scopedWaitKey(
  named: { workflowId: string; key: string; scope?: string },
): ScopedWaitKey {
  return {
    workflowId: named.workflowId,
    key: named.key,
    scopeHash: named.scope === undefined
      ? undefined
      : waitScopeHash(named.scope),
  };
}

/** the part of a store path after the record family, ending in a slash */
export function scopedWaitKeyPath(at: ScopedWaitKey): string {
  const base = `${at.workflowId}/${at.key}/`;
  if (at.scopeHash === undefined) return base;
  const segment = `s-${at.scopeHash}`;
  if (!SCOPE_SEGMENT.test(segment)) {
    throw new Error(`Not a wait scope hash: ${at.scopeHash}`);
  }
  return `${base}${segment}/`;
}

/**
 * splits a path into its key and the numbers after it. A scope adds a segment,
 * so a build from before scopes reads no scoped path as one of its own
 */
export function parseScopedWaitKeyPath(
  path: string,
  trailing: number,
): { at: ScopedWaitKey; rest: string[] } | undefined {
  const parts = path.split("/");
  const scoped = parts.length === trailing + 3;
  if (!scoped && parts.length !== trailing + 2) return undefined;
  const [workflowId, key] = parts;
  const scopeHash = scoped ? SCOPE_SEGMENT.exec(parts[2])?.[1] : undefined;
  if (scoped && scopeHash === undefined) return undefined;
  return {
    at: { workflowId, key, scopeHash },
    rest: parts.slice(scoped ? 3 : 2),
  };
}

export function sameScopedWaitKey(a: ScopedWaitKey, b: ScopedWaitKey): boolean {
  return a.workflowId === b.workflowId && a.key === b.key &&
    a.scopeHash === b.scopeHash;
}

export type ScopeOfInputs =
  | { readonly ok: true; readonly scope: string }
  | { readonly ok: false; readonly reason: string };

/** a refusal never echoes the value, which may be anything a caller supplied */
export function scopeOfInputs(
  inputs: Readonly<Record<string, unknown>> | undefined,
  name: string,
): ScopeOfInputs {
  const value = inputs !== undefined && Object.hasOwn(inputs, name)
    ? inputs[name]
    : undefined;
  if (value === undefined || value === null) {
    return { ok: false, reason: `the run has no value for input ${name}` };
  }
  if (typeof value !== "string") {
    return { ok: false, reason: `input ${name} is not a string` };
  }
  if (!isWaitScope(value)) {
    return { ok: false, reason: `input ${name} must be ${WAIT_SCOPE_FORM}` };
  }
  return { ok: true, scope: value };
}
