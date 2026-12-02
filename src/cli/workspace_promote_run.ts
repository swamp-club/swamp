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

import { dirname } from "@std/path";
import { normalizeServerUrl } from "../domain/auth/server_url.ts";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import { UserError } from "../domain/errors.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { vaultTypeRegistry } from "../domain/vaults/vault_type_registry.ts";
import { isLoopbackHost } from "../domain/serve/loopback.ts";
import { splitWorkspaceAddress } from "../domain/workspace/workspace_address.ts";
import { resolveCustomProvider } from "../infrastructure/persistence/datastore_global_lock.ts";
import { transitionalLocalLockfilePath } from "../infrastructure/persistence/installed_entries.ts";
import { PromotionRecordFileRepository } from "../infrastructure/persistence/promotion_record_file_repository.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { consumeStream, result } from "../libswamp/stream.ts";
import {
  createVaultListKeysDeps,
  vaultListKeys,
} from "../libswamp/vaults/list_keys.ts";
import {
  collectPromotionItems,
  createPromotionCollectionDeps,
  type PromotionCollectionDeps,
  typesOfRegistries,
} from "../libswamp/workspace/collect_promotion_items.ts";
import {
  type LocalCopyReport,
  promoteFailed,
  workspacePromote,
} from "../libswamp/workspace/promote.ts";
import {
  createWorkspacePromoteHandlers,
  promoteQuestionText,
} from "../presentation/renderers/workspace_promote.ts";
import type { CommandContext } from "./context.ts";
import { extensionCodeDirs } from "./extension_code_dirs.ts";
import { compareLocalCopy } from "./local_copy_comparison.ts";
import {
  createPromotionHost,
  createPromotionServer,
} from "./promotion_server.ts";
import { PromotionSession } from "./promotion_session.ts";
import { requireReachableRemote } from "./remote_datastore_reach.ts";
import {
  delay,
  formatCommandTarget,
  resolveServerToken,
  workspaceSignInGap,
} from "./remote_run.ts";
import {
  ensureManagedConfigBase,
  markerSaysV3,
  requireInitializedRepoReadOnly,
  resolveManagedConfigPaths,
} from "./repo_context.ts";
import {
  assertNotRedirected,
  getStartupRepo,
  type StartupRepo,
} from "./startup_repo.ts";
import { resolveRepoId } from "./resolve_datastore.ts";
import { workspaceFolder } from "./workspace_folder.ts";

import "../domain/models/models.ts";
import "../domain/vaults/vault_types.ts";

export interface WorkspacePromoteOptions {
  readonly workspace: string;
  readonly server: string;
  readonly requestedName?: string;
  readonly existing: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly send: readonly string[];
  readonly dropPauses: readonly string[];
  /** asked after the plan was shown, or before a suspended workspace is started */
  readonly confirm: (question: string) => Promise<boolean>;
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

// an IPv4-mapped IPv6 address, as the URL parser writes it
const MAPPED_IPV4 = /^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/;

/** a host reached by a loopback or unspecified address, or this machine's own name, is on this machine */
export function hostOnThisMachine(
  serverAddress: string,
  ownName: () => string = Deno.hostname,
): boolean {
  const hostname = new URL(serverAddress).hostname.replace(/\.$/, "");
  if (isLoopbackHost(hostname)) return true;
  if (hostname === "0.0.0.0" || hostname === "[::]") return true;
  const mapped = MAPPED_IPV4.exec(hostname);
  if (mapped !== null && parseInt(mapped[1], 16) >> 8 === 127) return true;
  let own: string;
  try {
    own = ownName();
  } catch {
    return false;
  }
  return own !== "" &&
    hostname.toLowerCase() === own.replace(/\.$/, "").toLowerCase();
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

/** whether a change that was to be sent is left; a failure before any send throws */
export async function runWorkspacePromote(
  cliCtx: Pick<CommandContext, "logger" | "outputMode">,
  options: WorkspacePromoteOptions,
): Promise<{ failed: boolean }> {
  const { workspace, requestedName, existing } = options;
  assertNotRedirected();
  const serverAddress = promotionHostAddress(options.server);
  const folder = await workspaceFolder(workspace);
  const startup = requireStartedIn(getStartupRepo(), workspace, folder);

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const { repoId, collectionDeps, localCopy, vaultsDir, repoDir } =
    await openWorkspace(startup, ctx);
  // the host is what the user named, so a token bound to it stays with it
  const session = (server: string) =>
    new PromotionSession({
      server,
      resolveToken: () =>
        resolveServerToken(server, undefined, undefined, serverAddress),
    });
  const host = createPromotionHost(session(serverAddress));
  const handlers = createWorkspacePromoteHandlers(
    cliCtx.outputMode,
    formatCommandTarget({ repoDir: folder }),
  );
  let failed = false;
  try {
    await consumeStream(
      workspacePromote(ctx, {
        records: new PromotionRecordFileRepository(),
        collect: () => collectPromotionItems(ctx, collectionDeps),
        compareLocalCopy: localCopy,
        host,
        openServer: (address) => createPromotionServer(session(address)),
        confirm: (question) => options.confirm(promoteQuestionText(question)),
        localVaultKeys: async (vaultName) => {
          const deps = await createVaultListKeysDeps(repoDir, { vaultsDir });
          const { data } = await result(
            vaultListKeys(ctx, deps, { vaultName }),
          );
          return data.secretKeys;
        },
        workspaceSignInGap: (address) =>
          workspaceSignInGap(address, serverAddress),
        clock: { now: () => Date.now(), sleep: (ms) => delay(ms) },
      }, {
        workspace,
        repoId,
        serverAddress,
        commandTarget: formatCommandTarget({ server: serverAddress }),
        commandTargetOf: (server) => formatCommandTarget({ server }),
        ...(requestedName === undefined ? {} : { requestedName }),
        existing,
        hostOnThisMachine: hostOnThisMachine(serverAddress),
        dryRun: options.dryRun,
        yes: options.yes,
        send: options.send,
        dropPauses: options.dropPauses,
      }),
      {
        ...handlers,
        completed: async (event) => {
          await handlers.completed(event);
          failed = promoteFailed(event.data);
        },
      },
    );
  } finally {
    await host.close();
  }
  return { failed };
}

async function requireReachableDatastore(
  repoDir: string,
  config: DatastoreConfig,
  ctx: ReturnType<typeof createLibSwampContext>,
): Promise<DatastoreSyncService | undefined> {
  if (!isCustomDatastoreConfig(config)) return undefined;
  const provider = await resolveCustomProvider(config);
  const service = config.cachePath === undefined
    ? undefined
    : provider.createSyncService?.(repoDir, config.cachePath);
  const reach = await requireReachableRemote(service, config.namespace);
  if (reach === "cannot_be_asked") {
    ctx.logger
      .warn`The workspace's datastore cannot be asked whether it is reachable, so the workspace is compared as its local copy has it`;
  }
  return service;
}

/** a datastore that is gone reads as one with nothing in it, so every item would look removed */
async function requireConfigTier(dir: string): Promise<void> {
  try {
    if ((await Deno.stat(dir)).isDirectory) return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  throw new UserError(
    "The workspace keeps its definitions in its datastore, and there are none here, so nothing was compared. Check that the datastore is reachable and mounted, and that this machine has a copy of it.",
    "config_tier_missing",
  );
}

async function openWorkspace(
  { repoDir: startDir }: StartupRepo & { kind: "workspace" },
  ctx: ReturnType<typeof createLibSwampContext>,
): Promise<{
  repoId: string | undefined;
  collectionDeps: PromotionCollectionDeps;
  localCopy: () => Promise<LocalCopyReport>;
  repoDir: string;
  vaultsDir: string;
}> {
  const { repoDir, marker, repoContext, datastoreResolver, vaultsDir } =
    await requireInitializedRepoReadOnly(
      { repoDir: startDir, outputMode: "json" },
    );
  await ensureManagedConfigBase(repoDir, marker, undefined, {
    autoResolve: false,
  });
  const { lockfilePath, active } = resolveManagedConfigPaths(repoDir, marker);
  let localCopy = (): Promise<LocalCopyReport> =>
    Promise.resolve({
      status: "not_applicable",
      directory: null,
      differing: [],
      missing: [],
    });
  if (active && !markerSaysV3(marker)) {
    const config = datastoreResolver.config();
    const configDir = dirname(lockfilePath);
    const service = await requireReachableDatastore(repoDir, config, ctx);
    await requireConfigTier(configDir);
    if (isCustomDatastoreConfig(config)) {
      localCopy = () =>
        compareLocalCopy({
          service,
          repoDir,
          cachePath: config.cachePath,
          namespace: config.namespace,
          configDir,
          lockfilePath,
          timeoutMs: resolveSyncTimeoutMs(config),
        });
    }
  }
  const localLockfilePath = transitionalLocalLockfilePath(
    repoDir,
    marker,
    lockfilePath,
  );
  return {
    repoId: await resolveRepoId(marker?.repoId, repoDir),
    localCopy,
    repoDir,
    vaultsDir,
    collectionDeps: createPromotionCollectionDeps({
      repoDir,
      lockfilePath,
      ...(localLockfilePath === undefined ? {} : { localLockfilePath }),
      codeDirs: extensionCodeDirs({ repoDir, marker }),
      types: typesOfRegistries(modelRegistry, vaultTypeRegistry),
      definitions: repoContext.definitionRepo,
      vaults: repoContext.vaultConfigRepo,
      ownWorkflows: repoContext.yamlWorkflowRepo,
      allWorkflows: repoContext.workflowRepo,
      ctx,
    }),
  };
}
