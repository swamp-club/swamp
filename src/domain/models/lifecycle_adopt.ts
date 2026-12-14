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
import type { UnifiedDataRepository } from "../data/repositories.ts";
import { createResourceReader } from "./data_writer.ts";
import {
  type AdoptContext,
  LIFECYCLE_ERROR_CODES,
  type LifecycleDefinition,
  lifecycleSetCommand,
  reasonClause,
  type RefusalSubject,
} from "./lifecycle.ts";
import type { ResourceOutputSpec } from "./model.ts";
import type { ModelType } from "./model_type.ts";

export type AdoptResult =
  | { kind: "none" }
  | { kind: "adopted"; state: string }
  | { kind: "invalid"; reason: string };

export interface AdoptSubject {
  repo: UnifiedDataRepository;
  type: ModelType;
  behavior: { id: string; name: string };
  resources?: Record<string, ResourceOutputSpec>;
}

// frozen and given no repository, vault or runner, so adopt can only read
export function adoptContext(subject: AdoptSubject): AdoptContext {
  const read = createResourceReader(
    subject.repo,
    subject.type,
    subject.behavior.id,
    undefined,
    undefined,
    subject.resources,
  );
  return Object.freeze({
    behavior: Object.freeze({
      id: subject.behavior.id,
      name: subject.behavior.name,
    }),
    readResource: (instanceName: string, version?: number) =>
      read(instanceName, version),
  });
}

/** call only when the behavior has no record; a lifecycle without adopt reads nothing */
export async function adoptState(
  lifecycle: LifecycleDefinition,
  subject: AdoptSubject,
): Promise<AdoptResult> {
  if (lifecycle.adopt === undefined) return { kind: "none" };
  let value: unknown;
  try {
    value = await lifecycle.adopt(adoptContext(subject));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "invalid", reason: `adopt threw: ${message}` };
  }
  if (value === undefined) return { kind: "none" };
  if (typeof value !== "string" || !lifecycle.states.includes(value)) {
    return {
      kind: "invalid",
      reason: `adopt returned ${
        JSON.stringify(value) ?? String(value)
      }, which is not one of its states (${lifecycle.states.join(", ")})`,
    };
  }
  return { kind: "adopted", state: value };
}

export function adoptRefusal(
  subject: RefusalSubject,
  reason: string,
): UserError {
  return new UserError(
    `"${subject.behavior}" has no lifecycle record and its state cannot be ` +
      `adopted: ${reasonClause(reason)}. Method "${subject.method}" is ` +
      `refused. Fix adopt, or set the state with: ` +
      lifecycleSetCommand(subject.behavior),
    LIFECYCLE_ERROR_CODES.lifecycleInvalid,
  );
}
