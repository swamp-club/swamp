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

import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import {
  Workflow,
  type WorkflowSnapshot,
} from "../../domain/workflows/workflow.ts";

const KEPT_TEXT_BUDGET = 16 * 1024 * 1024;
// one file can never take the whole budget and flush every other entry
const LARGEST_KEPT_TEXT = 1024 * 1024;

interface KeptDefinition {
  readonly text: string;
  readonly snapshot: WorkflowSnapshot;
}

// keyed by path and matched on the file's whole text, so any edit is a miss
// however its stat looks; a hit builds a new Workflow, never a shared one
const definitions = processRuntimeSlot(() => ({
  entries: new Map<string, KeptDefinition>(),
  keptText: 0,
  hits: 0,
  kept: 0,
}));

export function cachedWorkflow(path: string, text: string): Workflow | null {
  const cache = definitions();
  const entry = cache.entries.get(path);
  if (entry === undefined) return null;
  forget(cache, path);
  if (entry.text !== text) return null;
  cache.entries.set(path, entry);
  cache.keptText += entry.text.length;
  cache.hits++;
  return Workflow.fromSnapshot(entry.snapshot);
}

/** call before handing the workflow out, so the kept copy is unchanged */
export function keepWorkflow(
  path: string,
  text: string,
  workflow: Workflow,
): void {
  const cache = definitions();
  forget(cache, path);
  if (text.length > LARGEST_KEPT_TEXT) return;
  cache.entries.set(path, { text, snapshot: workflow.snapshot() });
  cache.keptText += text.length;
  cache.kept++;
  for (const oldest of cache.entries.keys()) {
    if (cache.keptText <= KEPT_TEXT_BUDGET) break;
    forget(cache, oldest);
  }
}

function forget(cache: ReturnType<typeof definitions>, path: string): void {
  const entry = cache.entries.get(path);
  if (entry === undefined) return;
  cache.entries.delete(path);
  cache.keptText -= entry.text.length;
}

export function workflowDefinitionCacheStatsForTesting(): {
  hits: number;
  kept: number;
} {
  const { hits, kept } = definitions();
  return { hits, kept };
}
