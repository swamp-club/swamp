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

import type {
  AccessDecision,
  AccessPrincipal,
  AccessResource,
} from "./access_decision_service.ts";
import type { Action } from "./action.ts";
import {
  LIFECYCLE_TIMER_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
} from "./service_principal.ts";

/** computed, never stored, as the service trigger default is */
export const LIFECYCLE_TIMER_DEFAULT_GRANT_ID =
  "builtin:lifecycle-timer-default";

export const LIFECYCLE_TRIGGER_DEFAULT_GRANT_ID =
  "builtin:lifecycle-trigger-default";

/** an admin-only type is judged as admin on access, which this never grants */
export function lifecycleTimerDefault(
  accessPrincipal: AccessPrincipal,
  action: Action,
  resource: AccessResource,
): AccessDecision | null {
  const { principal } = accessPrincipal;
  const grantId = principal.id === LIFECYCLE_TIMER_PRINCIPAL.id
    ? LIFECYCLE_TIMER_DEFAULT_GRANT_ID
    : principal.id === LIFECYCLE_TRIGGER_PRINCIPAL.id
    ? LIFECYCLE_TRIGGER_DEFAULT_GRANT_ID
    : undefined;
  if (
    principal.kind !== "service" || grantId === undefined ||
    action !== "run" || resource.kind !== "model"
  ) {
    return null;
  }
  return {
    effect: "allow",
    grantId,
    subject: { kind: "service", name: principal.id },
  };
}
