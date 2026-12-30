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

import { isNameRefusal } from "../definitions/definition_name_taken.ts";
import type { OutboxEntry, OutboxEntryState } from "./commit_outbox.ts";
import { PartitionKey } from "./partition_key.ts";
import { isRetryableRejection } from "./rejected_write.ts";

/** kept with every entry an admin discarded, which has no code of its own */
export const DISCARDED_AT_SERVE_REASON = "discarded at serve by an admin";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * serve's own sentences, from a swamp that kept no code with them: by the key,
 * and by the name inside the content
 */
const NAME_HELD_REASON =
  /^(?:Op \d+'s key \S.* belongs to another aggregate|auto-definition\.save of \S.*: another behavior already has its name)$/;

/** a partition that moved on holds the definition, whoever moved it */
const LANDED_CODES: ReadonlySet<string> = new Set(["seq-gap"]);

/**
 * refused: another definition has the name, or an admin discarded it, so no
 * command may find it. stopped: it cannot land for another reason, so it stays
 * in view and no data may be committed under it
 */
export type RefusedCreateKind = "refused" | "stopped";

/** a create of an auto-definition that will never land from this checkout */
export interface RefusedCreate {
  readonly namespace: string;
  readonly id: string;
  readonly kind: RefusedCreateKind;
  /** absent when the entry's content could not be read */
  readonly type?: string;
  readonly name?: string;
  readonly reason?: string;
}

/** the id an entry on this partition creates, by the key and base alone */
export function autoDefinitionCreatedBy(
  partition: string,
  baseSeq: number,
): string | undefined {
  if (baseSeq !== 0) return undefined;
  try {
    const { identity } = PartitionKey.parse(partition);
    return identity.kind === "definition" ? identity.id : undefined;
  } catch {
    return undefined;
  }
}

/** the type and name its file's key says; a file named by id says no name */
export function autoDefinitionFacts(
  keys: Iterable<string>,
): { readonly type?: string; readonly name?: string } {
  for (const key of keys) {
    // auto-definitions/<type>/<file>
    const segments = key.split("/");
    const file = segments.at(-1)!;
    if (segments.length < 3 || !file.endsWith(".yaml")) continue;
    const name = file.slice(0, -".yaml".length);
    return {
      type: segments.slice(1, -1).join("/"),
      ...(UUID.test(name) ? {} : { name }),
    };
  }
  return {};
}

/** undefined for a create that may still land, or that has */
export function refusedCreateKind(
  { state, reason, code }: {
    readonly state: OutboxEntryState;
    readonly reason?: string;
    readonly code?: string;
  },
): RefusedCreateKind | undefined {
  const judged: Pick<OutboxEntry, "state" | "stateCode" | "stateReason"> = {
    state,
    ...(reason === undefined ? {} : { stateReason: reason }),
    ...(code === undefined ? {} : { stateCode: code }),
  };
  if (state !== "rejected" || isRetryableRejection(judged)) return undefined;
  if (code !== undefined && LANDED_CODES.has(code)) return undefined;
  const nameHeld = code === undefined
    ? NAME_HELD_REASON.test(reason ?? "")
    : isNameRefusal({ reason: code });
  return nameHeld || reason === DISCARDED_AT_SERVE_REASON
    ? "refused"
    : "stopped";
}
