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

import { normalizeServerUrl } from "../domain/auth/server_url.ts";
import { UserError } from "../domain/errors.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { vaultTypeRegistry } from "../domain/vaults/vault_type_registry.ts";
import { splitWorkspaceAddress } from "../domain/workspace/workspace_address.ts";
import { transitionalLocalLockfilePath } from "../infrastructure/persistence/installed_entries.ts";
import { PromotionRecordFileRepository } from "../infrastructure/persistence/promotion_record_file_repository.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { consumeStream } from "../libswamp/stream.ts";
import {
  collectPromotionItems,
  createPromotionCollectionDeps,
  type PromotionCollectionDeps,
  typesOfRegistries,
} from "../libswamp/workspace/collect_promotion_items.ts";
import { workspacePromote } from "../libswamp/workspace/promote.ts";
import { createWorkspacePromoteHandlers } from "../presentation/renderers/workspace_promote.ts";
import type { CommandContext } from "./context.ts";
import {
  assertOutsideDataDir,
  extensionCodeDirs,
} from "./extension_code_dirs.ts";
import {
  createPromotionHost,
  createPromotionServer,
} from "./promotion_server.ts";
import { PromotionSession } from "./promotion_session.ts";
import { formatCommandTarget, resolveServerToken } from "./remote_run.ts";
import {
  ensureManagedConfigBase,
  requireInitializedRepoReadOnly,
  resolveManagedConfigPaths,
} from "./repo_context.ts";
import { getStartupRepo, type StartupRepo } from "./startup_repo.ts";
import { workspaceFolder } from "./workspace_folder.ts";

import "../domain/models/models.ts";
import "../domain/vaults/vault_types.ts";

export interface WorkspacePromoteOptions {
  readonly workspace: string;
  readonly server: string;
  readonly requestedName?: string;
  readonly existing: boolean;
}

/** the one form every check, key, token lookup and message uses; a refusal never repeats a credential */
export function promotionHostAddress(server: string): string {
  let url: URL;
  let address: string;
  try {
    url = new URL(server);
    address = normalizeServerUrl(server);
  } catch {
    throw new UserError(
      "--server must be http://, https://, ws:// or wss:// followed by the host's address.",
      "invalid_server",
    );
  }
  if (
    url.username !== "" || url.password !== "" || url.search !== "" ||
    url.hash !== ""
  ) {
    throw new UserError(
      "--server takes an address alone, without a user, a password, a query or a fragment.",
      "invalid_server",
    );
  }
  const workspace = splitWorkspaceAddress(address);
  if (workspace !== null) {
    throw new UserError(
      `--server is the address of a workspace. Pass the host's: ${workspace.hostAddress}`,
      "workspace_address",
    );
  }
  return address;
}

/** types loaded from any other folder could mark other arguments as sensitive */
export function requireStartedIn(
  startup: StartupRepo | undefined,
  workspace: string,
  folder: string,
): StartupRepo & { kind: "workspace" } {
  if (
    startup?.kind === "workspace" && startup.name === workspace &&
    startup.repoDir === folder
  ) return startup;
  throw new UserError(
    `Workspace "${workspace}" was not the one this command started with, so nothing was compared. Run it again.`,
    "workspace_changed",
  );
}

export async function runWorkspacePromote(
  cliCtx: Pick<CommandContext, "logger" | "outputMode">,
  options: WorkspacePromoteOptions,
): Promise<void> {
  const { workspace, requestedName, existing } = options;
  const serverAddress = promotionHostAddress(options.server);
  const folder = await workspaceFolder(workspace);
  const startup = requireStartedIn(getStartupRepo(), workspace, folder);

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const { repoId, collectionDeps } = await openWorkspace(startup, ctx);
  // the host is what the user named, so a token bound to it stays with it
  const session = (server: string) =>
    new PromotionSession({
      server,
      resolveToken: () =>
        resolveServerToken(server, undefined, undefined, serverAddress),
    });
  const host = createPromotionHost(session(serverAddress));
  try {
    await consumeStream(
      workspacePromote(ctx, {
        records: new PromotionRecordFileRepository(),
        collect: () => collectPromotionItems(ctx, collectionDeps),
        host,
        openServer: (address) => createPromotionServer(session(address)),
      }, {
        workspace,
        repoId,
        serverAddress,
        commandTarget: formatCommandTarget({ server: serverAddress }),
        ...(requestedName === undefined ? {} : { requestedName }),
        existing,
      }),
      createWorkspacePromoteHandlers(cliCtx.outputMode),
    );
  } finally {
    await host.close();
  }
}

async function openWorkspace(
  { repoDir: startDir, extensionsDir }: StartupRepo & { kind: "workspace" },
  ctx: ReturnType<typeof createLibSwampContext>,
): Promise<{
  repoId: string | undefined;
  collectionDeps: PromotionCollectionDeps;
}> {
  if (extensionsDir !== undefined) {
    assertOutsideDataDir(extensionsDir, startDir);
  }
  const { repoDir, marker, repoContext } = await requireInitializedRepoReadOnly(
    { repoDir: startDir, outputMode: "json" },
  );
  await ensureManagedConfigBase(repoDir, marker, undefined, {
    autoResolve: false,
  });
  const { lockfilePath } = resolveManagedConfigPaths(repoDir, marker);
  const localLockfilePath = transitionalLocalLockfilePath(
    repoDir,
    marker,
    lockfilePath,
  );
  return {
    repoId: marker?.repoId,
    collectionDeps: createPromotionCollectionDeps({
      repoDir,
      lockfilePath,
      ...(localLockfilePath === undefined ? {} : { localLockfilePath }),
      codeDirs: extensionCodeDirs({
        repoDir,
        marker,
        ...(extensionsDir === undefined ? {} : { extensionsDir }),
      }),
      types: typesOfRegistries(modelRegistry, vaultTypeRegistry),
      definitions: repoContext.definitionRepo,
      vaults: repoContext.vaultConfigRepo,
      ownWorkflows: repoContext.yamlWorkflowRepo,
      allWorkflows: repoContext.workflowRepo,
      ctx,
    }),
  };
}
