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
  isControlPlaneModelType,
  normalizeModelTypeName,
} from "./control_plane_types.ts";

/**
 * which target types a runModel caller may not reach; a caller held to one also
 * reaches installed types only
 */
export interface RunTargetPolicy {
  /** `hidden` answers as if the target did not exist */
  refusal(modelType: string): "hidden" | "refused" | undefined;
}

/** the federation hub authorizes members by these records */
const FEDERATION_TYPES: readonly string[] = [
  "swamp/serve-member",
  "swamp/serve-share",
];

/**
 * a worker's runModel call runs on serve's host: records serve authorizes by
 * stay out of a worker's reach, and the shell would run any command there
 */
export const WORKER_RUN_TARGETS: RunTargetPolicy = {
  refusal(modelType) {
    if (isControlPlaneModelType(modelType)) return "hidden";
    const name = normalizeModelTypeName(modelType);
    if (name !== null && FEDERATION_TYPES.includes(name)) return "hidden";
    return name === "command/shell" ? "refused" : undefined;
  },
};
