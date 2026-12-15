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
import type { Definition } from "../domain/definitions/definition.ts";
import type {
  LifecycleRecord,
  LifecycleTrigger,
} from "../domain/models/lifecycle.ts";

export type TriggerTargetResolution =
  | {
    kind: "targets";
    targets: ReadonlyArray<{ id: string; name: string }>;
    /** names the target gave that match no definition of the target type */
    missing: readonly string[];
  }
  | {
    kind: "refused";
    reason: "target_invalid" | "target_failed";
    message: string;
  };

/** the definitions of targetType an other-type trigger names for one source transition */
export type ResolveTriggerTargets = (args: {
  trigger: LifecycleTrigger;
  targetType: string;
  source: {
    id: string;
    name: string;
    type: string;
    version: number;
    record: LifecycleRecord;
    definition: Definition;
  };
}) => Promise<TriggerTargetResolution>;
