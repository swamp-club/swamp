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

import { principalToString } from "../access/principal.ts";
import {
  LIFECYCLE_TIMER_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
} from "../access/service_principal.ts";

const TIMER = principalToString(LIFECYCLE_TIMER_PRINCIPAL);
const TRIGGER = principalToString(LIFECYCLE_TRIGGER_PRINCIPAL);

/**
 * what started a run, for display only: the stored triggeredBy is a strict
 * enum an older binary must still read, so a firing is told by initiatedBy
 */
export function runTriggerDisplay(provenance: {
  triggeredBy: string;
  initiatedBy?: string;
}): string {
  if (provenance.initiatedBy === TIMER) return "timer";
  if (provenance.initiatedBy === TRIGGER) return "trigger";
  return provenance.triggeredBy;
}
