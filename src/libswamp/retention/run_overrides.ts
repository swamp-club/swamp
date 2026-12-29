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

import { join } from "@std/path";
import { resolveEffectiveWorkflowsDir } from "../../infrastructure/persistence/paths.ts";
import { isPrimaryWorkflowFileName } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import {
  type EffectiveRunRetention,
  effectiveRunRetention,
  RunRetentionOverrides,
} from "../../domain/retention/run_retention.ts";

/**
 * the run retention each of the repository's own workflows declares; a pulled
 * extension's workflow is left out, as its operator cannot change it
 */
export async function loadRunRetentionOverrides(
  workflowRepo: WorkflowRepository | undefined,
): Promise<RunRetentionOverrides> {
  if (workflowRepo === undefined) return RunRetentionOverrides.none();
  const scan = workflowRepo.scanOwned
    ? await workflowRepo.scanOwned()
    : { workflows: await workflowRepo.findAll(), unreadable: [] };
  return RunRetentionOverrides.from(
    scan.workflows.flatMap((workflow) =>
      workflow.garbageCollection === undefined ? [] : [{
        workflowId: workflow.id,
        garbageCollection: workflow.garbageCollection,
      }]
    ),
    {
      heldIds: scan.unreadable.flatMap(({ id }) =>
        id === undefined ? [] : [id]
      ),
      inheritingIds: scan.workflows.flatMap((workflow) =>
        workflow.garbageCollection === undefined ? [workflow.id] : []
      ),
      incomplete: scan.unreadable.some(({ id }) => id === undefined),
    },
  );
}

export async function effectiveRunRetentionOf(
  workflowRepo: WorkflowRepository,
  workflow: Workflow,
  policy: RetentionPolicy,
): Promise<EffectiveRunRetention> {
  const owned = workflowRepo.findOwnedByName
    ? (await workflowRepo.findOwnedByName(workflow.name))?.id === workflow.id
    : true;
  return effectiveRunRetention(
    policy,
    owned ? workflow.garbageCollection : undefined,
  );
}

/**
 * a text scan with no parse: false only when no workflow file names the key,
 * so a repository without overrides is never opened just to look for them
 */
export async function mayDeclareRunOverrides(
  repoDir: string,
): Promise<boolean> {
  const dir = resolveEffectiveWorkflowsDir(repoDir);
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    return true;
  }
  for (const entry of entries) {
    if (!entry.isFile || !isPrimaryWorkflowFileName(entry.name)) continue;
    try {
      const text = await Deno.readTextFile(join(dir, entry.name));
      if (text.includes("garbageCollection")) return true;
    } catch {
      return true;
    }
  }
  return false;
}
