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

import type { ActiveProfile } from "../../domain/profile/active_profile.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";

export const PROFILE_ENV = "SWAMP_PROFILE";

const slot = processRuntimeSlot<{ active: ActiveProfile | undefined }>(() => ({
  active: undefined,
}));

export function setActiveProfile(active: ActiveProfile | undefined): void {
  slot().active = active;
}

export function getActiveProfile(): ActiveProfile | undefined {
  return slot().active;
}

/** SWAMP_PROFILE never reaches a child, so its opt-out has to be passed on by itself */
export function profileOptsOutOfTelemetry(): boolean {
  return getActiveProfile()?.profile.optsOutOfTelemetry ?? false;
}
