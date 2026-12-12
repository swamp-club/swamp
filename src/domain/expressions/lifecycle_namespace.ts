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

import { UserError } from "../errors.ts";
import type {
  LifecycleRecord,
  ResolvedLifecycle,
} from "../models/lifecycle.ts";
import {
  decideTransition,
  LIFECYCLE_RECORD_NAME,
  lifecycleRefusal,
} from "../models/lifecycle.ts";
import type { StoredRead } from "../models/lifecycle_store.ts";
import type { ModelType } from "../models/model_type.ts";

export const LIFECYCLE_STATE_UNREADABLE_CODE = "lifecycle_state_unreadable";

export interface LifecycleSubject {
  type: ModelType;
  modelId: string;
}

export interface LifecycleNamespaceDeps {
  /** a non-control-plane definition by name, or undefined */
  findSubject(name: string): Promise<LifecycleSubject | undefined>;
  lifecycleOf(type: ModelType): Promise<ResolvedLifecycle | undefined>;
  readRecord(subject: LifecycleSubject): Promise<StoredRead<LifecycleRecord>>;
}

export interface LifecycleNamespace {
  state(name: string): Promise<string | null>;
}

// plain definition names only, as data.latest reads its own namespace; an
// id, a namespaced or a wildcard name is refused rather than guessed at
export function buildLifecycleNamespace(
  deps: LifecycleNamespaceDeps,
): LifecycleNamespace {
  return {
    async state(name: string): Promise<string | null> {
      if (name.includes(":")) {
        throw new UserError(
          `data.lifecycleState() takes a behavior name in this repository, not ${
            JSON.stringify(name)
          }`,
        );
      }
      // looked up on every call: a workflow run reuses one namespace while its
      // steps create, delete and recreate behaviors
      const subject = await deps.findSubject(name);
      if (subject === undefined) {
        throw new UserError(
          `data.lifecycleState(): no behavior named ${
            JSON.stringify(name)
          }; it takes a definition name, not an id`,
        );
      }
      const resolved = await deps.lifecycleOf(subject.type);
      if (resolved === undefined) return null;
      const stored = await deps.readRecord(subject);
      if (stored.kind === "unreadable") {
        throw new UserError(
          `data.lifecycleState(): the ${LIFECYCLE_RECORD_NAME} record of ${
            JSON.stringify(name)
          } cannot be read; run 'swamp behavior lifecycle set' to repair it`,
          LIFECYCLE_STATE_UNREADABLE_CODE,
        );
      }
      if (stored.kind === "absent") return resolved.lifecycle.initial;
      // the gate's own check: a state the gate would refuse is never returned
      const decision = decideTransition({
        resolved,
        record: stored.value,
        method: "",
        kind: undefined,
      });
      if (decision.outcome === "lifecycle_changed") {
        throw lifecycleRefusal(decision, { behavior: name, method: "" })!;
      }
      return stored.value.state;
    },
  };
}
