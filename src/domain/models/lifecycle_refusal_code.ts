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

import { LIFECYCLE_ERROR_CODES } from "./lifecycle.ts";
import { FIRING_REFUSAL_CODES } from "./firing_anchor.ts";

const METHOD_RUN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  LIFECYCLE_ERROR_CODES.wrongState,
  LIFECYCLE_ERROR_CODES.lifecycleChanged,
  LIFECYCLE_ERROR_CODES.lifecycleInvalid,
  LIFECYCLE_ERROR_CODES.transitionLost,
  LIFECYCLE_ERROR_CODES.remoteUnsupported,
  LIFECYCLE_ERROR_CODES.requiresNotMet,
  LIFECYCLE_ERROR_CODES.requiresFailed,
  FIRING_REFUSAL_CODES.stale,
  FIRING_REFUSAL_CODES.transition_pending,
]);

/** the lifecycle refusal code a method run's error carries, here or as a cause */
export function lifecycleRefusalCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    seen.add(error);
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && METHOD_RUN_REFUSAL_CODES.has(code)) {
      return code;
    }
    error = cause;
  }
  return undefined;
}
