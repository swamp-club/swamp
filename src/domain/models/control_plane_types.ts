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

import { ModelType } from "./model_type.ts";

/**
 * control-plane records live beside user models but are never user data: hidden
 * from discovery, treated as live by prune, owned by the access kind when
 * served, unreadable from expressions
 */
export const CONTROL_PLANE_MODEL_TYPES: readonly string[] = [
  "swamp/enrollment-token",
  "swamp/worker",
  "swamp/step-lease",
  "swamp/pending-dispatch",
  "swamp/fleet-probe",
  "swamp/server-token",
  "swamp/grant",
  "swamp/group",
  "swamp/integration",
  "swamp/delegation",
  "swamp/policy-release",
];

/**
 * ModelType keeps a leading @ and access commands write @swamp/grant, so an
 * exclusion that compares stored types as strings must name both forms
 */
export const CONTROL_PLANE_STORED_TYPES: readonly string[] =
  CONTROL_PLANE_MODEL_TYPES.flatMap((type) => [type, `@${type}`]);

/**
 * ModelType normalizes first, so whitespace and separators are trimmed before
 * the @ is found; the result is a fixed point, so authorization can compare any
 * two spellings by this key
 */
export function normalizeModelTypeName(type: string): string | null {
  let normalized: string;
  try {
    normalized = ModelType.create(type).normalized;
  } catch {
    // Blank, or only separators ("/", "::", "."): not a model type.
    return null;
  }
  const stripped = normalized.replace(/^[@/]+/, "");
  return stripped.length > 0 ? stripped : null;
}

/**
 * a definition of these may share its name with one of another type: swamp
 * creates them through a lookup by type and name together, which never sees
 * the other. A name of any other type is held against every type
 */
export const TYPES_NAMED_WITHIN_TYPE: readonly string[] = [
  // a hub's member, under the member's name
  "swamp/serve-member",
  // that member's shares, under the same name
  "swamp/serve-share",
  // under a name built from the worker's
  "swamp/worker",
  // one of each per namespace, under a fixed name a user may also have chosen
  "swamp/step-lease",
  "swamp/pending-dispatch",
  "swamp/policy-release",
  // under a name serve derives from the principal
  "swamp/delegation",
  // made at a sign-in, or by a user under a name of their choice
  "swamp/server-token",
  // read from the grants file and the admin list, or made by a user
  "swamp/grant",
  // under the name of what it connects to
  "swamp/integration",
];

export function isNamedWithinType(type: string): boolean {
  const normalized = normalizeModelTypeName(type);
  return normalized !== null && TYPES_NAMED_WITHIN_TYPE.includes(normalized);
}

const INTEGRATION_TYPE = "swamp/integration";

/** changes without a grant reload, so its commits must never reload the policy */
export function isIntegrationModelType(type: string): boolean {
  return normalizeModelTypeName(type) === INTEGRATION_TYPE;
}

const DELEGATION_TYPE = "swamp/delegation";

/** changes on every refresh, so its commits must never reload the policy */
export function isDelegationModelType(type: string): boolean {
  return normalizeModelTypeName(type) === DELEGATION_TYPE;
}

export function isControlPlaneModelType(type: string): boolean {
  const normalized = normalizeModelTypeName(type);
  return normalized !== null && CONTROL_PLANE_MODEL_TYPES.includes(normalized);
}

export const POLICY_RELEASE_SERVE_ONLY =
  "The policy release is serve's own record of the policy it enforces; only a leading serve writes it, and it can't be deleted or renamed";

export function isPolicyReleaseModelType(type: string): boolean {
  return normalizeModelTypeName(type) === "swamp/policy-release";
}

export function isGrantModelType(type: string): boolean {
  return normalizeModelTypeName(type) === "swamp/grant";
}

/** the records a policy snapshot is built from */
export function isPolicyModelType(type: string): boolean {
  const normalized = normalizeModelTypeName(type);
  return normalized === "swamp/grant" || normalized === "swamp/group";
}
