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

import type { CommitChange } from "./commit_store.ts";
import { type CommitEffect, commitEffectOf } from "./commit_effects.ts";
import type { PartitionIdentity } from "./partition_key.ts";

export const COMMIT_LOG_ENTRY_KEY_LIMIT = 20;

/**
 * `headCursor` is the highest cursor ever issued (or the compaction point, if
 * higher): it never decreases within one commit store file
 */
export interface CommitLogHistory {
  readonly storedCommits: number;
  readonly compactedThrough: number;
  readonly headCursor: number;
}

export type CommitLogKind = PartitionIdentity["kind"];

export interface CommitLogEntry {
  readonly cursor: number;
  readonly at: string;
  readonly principal?: string;
  readonly host: string;
  readonly namespace: string;
  readonly kind: CommitLogKind;
  readonly effect: CommitEffect;
  readonly subject: string;
  readonly ops: number;
  readonly keys: readonly string[];
  readonly keysTruncated?: true;
}

export function commitLogEntryOf(change: CommitChange): CommitLogEntry {
  const { commit } = change;
  const keys: string[] = [];
  let truncated = false;
  for (const op of commit.ops) {
    if (op.kind === "lease") continue;
    const key = op.key.toString();
    if (keys.includes(key)) continue;
    if (keys.length === COMMIT_LOG_ENTRY_KEY_LIMIT) {
      truncated = true;
      break;
    }
    keys.push(key);
  }
  return {
    cursor: change.cursor,
    at: commit.at,
    ...(commit.principal !== undefined ? { principal: commit.principal } : {}),
    host: commit.writer.host,
    namespace: commit.namespace,
    kind: commit.partition.identity.kind,
    effect: commitEffectOf(commit.partition),
    subject: commitSubjectOf(commit.partition.identity),
    ops: commit.ops.length,
    keys,
    ...(truncated ? { keysTruncated: true as const } : {}),
  };
}

export function commitSubjectOf(identity: PartitionIdentity): string {
  switch (identity.kind) {
    case "model":
      return `${identity.type} ${identity.id}`;
    case "run":
      return `workflow ${identity.workflowId} run ${identity.runId}`;
    case "config":
      return `${identity.definitionKind} ${identity.name}`;
    case "lockfile":
      return "extension lockfile";
    case "definition":
      return `definition ${identity.id}`;
  }
}
