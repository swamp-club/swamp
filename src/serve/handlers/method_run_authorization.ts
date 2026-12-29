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

import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import {
  modelAccessResource,
  unresolvedAccessResource,
} from "../../domain/access/access_resources.ts";
import type { Action } from "../../domain/access/action.ts";
import type { DefinitionLookupResult } from "../../domain/models/model_lookup.ts";

/**
 * the resource running a behavior's method is judged on; one that does not
 * exist is judged by the name the request gave
 */
export function behaviorRunResource(
  definition: DefinitionLookupResult | null,
  idOrName: string,
  methodName: string,
): AccessResource {
  const resource = definition
    ? modelAccessResource(definition)
    : unresolvedAccessResource("model", idOrName);
  return { ...resource, fields: { ...resource.fields, methodName } };
}

/**
 * the one rule for running a behavior's method, for a person and a service
 * alike: an admin-only type needs admin on access, judged on its fields
 */
export function methodRunCheck(
  resource: AccessResource,
  adminOnly: boolean,
): { action: Action; resource: AccessResource } {
  return adminOnly
    ? {
      action: "admin",
      resource: { kind: "access", name: "*", fields: resource.fields },
    }
    : { action: "run", resource };
}
