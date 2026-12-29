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

import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createWorkflowValidateDeps,
  pulledExtensionWorkflowScope,
  workflowValidate,
  type WorkflowValidateAllData,
  type WorkflowValidateData,
} from "../../libswamp/workflows/validate.ts";
import { workflowsDirFor } from "../../libswamp/workflows/broken_workflow.ts";
import { createWorkflowValidateRenderer } from "../../presentation/renderers/workflow_validate.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowValidateResponse } from "../../serve/protocol.ts";
import { WorkflowValidateReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workflowValidateCommand = withRemoteOptions(
  new Command()
    .name("validate")
    .description("Validate a workflow against its schema")
    .example("Validate a workflow", "swamp workflow validate deploy-pipeline")
    .example("Validate the repo's own workflows", "swamp workflow validate")
    .arguments("[workflow_id_or_name:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, workflowIdOrName?: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "workflow",
    "validate",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkflowValidateResponse>(
      { server, token },
      {
        type: "workflow.validate",
        payload: { workflowIdOrName },
      },
      WorkflowValidateReplySchema,
    );
    const renderer = createWorkflowValidateRenderer(cliCtx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as
        | WorkflowValidateData
        | WorkflowValidateAllData,
    });
    return;
  }

  const { repoContext, repoDir, marker, vaultsDir } =
    await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  // hot-load pulled and local extensions so step-input validation resolves
  // their model types; otherwise they are skipped as not resolved and the step
  // silently passes
  await modelRegistry.ensureLoaded();

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = {
    ...createWorkflowValidateDeps(
      repoContext.workflowRepo,
      repoContext.definitionRepo,
      workflowsDirFor(repoDir),
      () =>
        VaultService.fromRepository(repoDir, {
          vaultsDir,
          defaultVaultName: marker?.defaultVault,
        }),
    ),
    ...pulledExtensionWorkflowScope(
      repoContext,
      resolvePulledExtensionsRoot(repoDir),
    ),
  };

  const renderer = createWorkflowValidateRenderer(cliCtx.outputMode);
  await consumeStream(
    workflowValidate(ctx, deps, { workflowIdOrName }),
    renderer.handlers(),
  );

  if (!renderer.passed()) {
    Deno.exit(1);
  }
});
