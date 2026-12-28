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

import { isAbsolute, resolve } from "@std/path";
import type { ExtensionKind } from "../domain/repo/swamp_sources.ts";
import type { RepoMarkerData } from "../infrastructure/persistence/repo_marker_repository.ts";
import { rebaseOntoRepoDir } from "./context.ts";
import { resolveDatastoresDir } from "./resolve_datastores_dir.ts";
import { resolveBehaviorsDir, resolveModelsDir } from "./resolve_models_dir.ts";
import { resolveReportsDir } from "./resolve_reports_dir.ts";
import { resolveVaultsDir } from "./resolve_vaults_dir.ts";
import { resolveWebhooksDir } from "./resolve_webhooks_dir.ts";
import { resolveAuditSinksDir } from "./resolve_audit_sinks_dir.ts";
import { resolveEventSourcesDir } from "./resolve_event_sources_dir.ts";
import { resolveWorkflowsDir } from "./resolve_workflows_dir.ts";

export interface ExtensionDirOptions {
  readonly repoDir: string;
  readonly marker: RepoMarkerData | null;
  readonly extensionsDir?: string;
}

/** the repo's own dirs, without mounted sources, as startup loads extensions from them */
export interface OwnExtensionDirs {
  readonly baseDir: string;
  readonly byKind: ReadonlyMap<ExtensionKind, readonly string[]>;
}

export function ownExtensionDirs(
  { repoDir, marker, extensionsDir }: ExtensionDirOptions,
): OwnExtensionDirs {
  const baseDir = extensionsDir === undefined
    ? repoDir
    : rebaseOntoRepoDir(extensionsDir, repoDir);

  const resolveAbsoluteKindDir = (
    resolveDir: (m: RepoMarkerData | null) => string,
  ): string => {
    const dir = resolveDir(marker);
    return isAbsolute(dir)
      ? rebaseOntoRepoDir(dir, repoDir)
      : resolve(baseDir, dir);
  };

  const behaviorsDir = resolveBehaviorsDir(marker);
  return {
    baseDir,
    byKind: new Map<ExtensionKind, readonly string[]>([
      ["models", [
        resolveAbsoluteKindDir(resolveModelsDir),
        // the behavior-spelled sibling of the default models directory;
        // discovery skips it when it does not exist
        ...(behaviorsDir === undefined ? [] : [resolve(baseDir, behaviorsDir)]),
      ]],
      ["vaults", [resolveAbsoluteKindDir(resolveVaultsDir)]],
      ["datastores", [resolveAbsoluteKindDir(resolveDatastoresDir)]],
      ["reports", [resolveAbsoluteKindDir(resolveReportsDir)]],
      ["webhooks", [resolveAbsoluteKindDir(resolveWebhooksDir)]],
      ["auditSinks", [resolveAbsoluteKindDir(resolveAuditSinksDir)]],
      ["eventSources", [resolveAbsoluteKindDir(resolveEventSourcesDir)]],
    ]),
  };
}

/** extension workflows resolve against the repo, whatever the extensions dir */
export function extensionCodeDirs(
  options: ExtensionDirOptions,
): { readonly sourceDirs: readonly string[]; readonly workflowsDir: string } {
  const workflowsDir = resolveWorkflowsDir(options.marker);
  return {
    sourceDirs: [...ownExtensionDirs(options).byKind.values()].flat(),
    workflowsDir: isAbsolute(workflowsDir)
      ? workflowsDir
      : resolve(options.repoDir, workflowsDir),
  };
}
