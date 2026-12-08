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

import type { BackwardsLatest } from "./v3_target_builder.ts";
import type { V2BucketReadReport, V2Orphans } from "./v2_bucket_reader.ts";

/** written beside the run's record at rehearse and cutover */
export const V2_DAMAGE_FILE = "damage.json";

/**
 * damage v2 already held, reported for the operator to weigh before finish;
 * the migration never refuses on it and never repairs it
 */
export interface V2DamageReport {
  readonly backwardsLatest: readonly BackwardsLatest[];
  /** a bucket source only */
  readonly orphans?: V2Orphans;
  /** a bucket source only: objects whose bytes differ from their index sha256 */
  readonly indexDisagreements?: readonly string[];
}

export function v2DamageReport(
  backwardsLatest: readonly BackwardsLatest[],
  read?: Pick<V2BucketReadReport, "orphans" | "indexDisagreements">,
): V2DamageReport {
  return {
    backwardsLatest,
    ...(read !== undefined
      ? {
        orphans: read.orphans,
        indexDisagreements: read.indexDisagreements,
      }
      : {}),
  };
}
