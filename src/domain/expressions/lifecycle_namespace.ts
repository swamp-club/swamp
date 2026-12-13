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
  InvalidLifecycle,
  LifecycleRecord,
  LifecycleSubjectDefinition,
  ResolvedLifecycle,
} from "../models/lifecycle.ts";
import {
  decideTransition,
  isInvalidLifecycle,
  LIFECYCLE_ERROR_CODES,
  LIFECYCLE_RECORD_NAME,
  lifecycleRefusal,
} from "../models/lifecycle.ts";
import type { StoredRead } from "../models/lifecycle_store.ts";
import type { AdoptResult } from "../models/lifecycle_adopt.ts";
import type { ModelType } from "../models/model_type.ts";

export const LIFECYCLE_STATE_UNREADABLE_CODE = "lifecycle_state_unreadable";
export const LIFECYCLE_TYPE_UNLOADED_CODE = "lifecycle_type_unloaded";

export interface LifecycleSubject {
  type: ModelType;
  modelId: string;
  /** its name and tags, which a select on an attached lifecycle reads */
  definition?: LifecycleSubjectDefinition;
}

export interface LifecycleNamespaceDeps {
  /** a non-control-plane definition by name, or undefined */
  findSubject(name: string): Promise<LifecycleSubject | undefined>;
  /** "unloaded" when the type cannot be loaded, "none" when it has no lifecycle */
  lifecycleOf(
    type: ModelType,
    definition?: LifecycleSubjectDefinition,
  ): Promise<ResolvedLifecycle | InvalidLifecycle | "none" | "unloaded">;
  readRecord(subject: LifecycleSubject): Promise<StoredRead<LifecycleRecord>>;
  /** runs the lifecycle's adopt for a behavior with no record */
  adopt?(
    subject: LifecycleSubject,
    resolved: ResolvedLifecycle,
    name: string,
  ): Promise<AdoptResult>;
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
      const resolved = await deps.lifecycleOf(subject.type, subject.definition);
      // null means the type has no lifecycle, so an unknown type is never null
      if (resolved === "unloaded") {
        throw new UserError(
          `data.lifecycleState(): the type ${
            JSON.stringify(subject.type.normalized)
          } of ${
            JSON.stringify(name)
          } is not loaded, so its lifecycle is unknown; install or pull the extension that provides it`,
          LIFECYCLE_TYPE_UNLOADED_CODE,
        );
      }
      if (resolved === "none") return null;
      // an attached lifecycle that cannot be used is never read as none
      if (isInvalidLifecycle(resolved)) {
        throw new UserError(
          `data.lifecycleState(): the lifecycle of ${
            JSON.stringify(name)
          } cannot be used: ${resolved.invalid}`,
          LIFECYCLE_ERROR_CODES.lifecycleInvalid,
        );
      }
      const stored = await deps.readRecord(subject);
      if (stored.kind === "unreadable") {
        throw new UserError(
          `data.lifecycleState(): the ${LIFECYCLE_RECORD_NAME} record of ${
            JSON.stringify(name)
          } cannot be read; run 'swamp behavior lifecycle set' to repair it`,
          LIFECYCLE_STATE_UNREADABLE_CODE,
        );
      }
      if (stored.kind === "absent") {
        if (resolved.lifecycle.adopt === undefined || !deps.adopt) {
          return resolved.lifecycle.initial;
        }
        const adoption = await deps.adopt(subject, resolved, name);
        if (adoption.kind === "invalid") {
          throw new UserError(
            `data.lifecycleState(): ${
              JSON.stringify(name)
            } has no lifecycle record and its type's adopt cannot give its state: ${adoption.reason}`,
            LIFECYCLE_ERROR_CODES.lifecycleInvalid,
          );
        }
        return adoption.kind === "adopted"
          ? adoption.state
          : resolved.lifecycle.initial;
      }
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
