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

import {
  VaultEditReplySchema,
  VaultEditSaveReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { startConfigEdit } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createVaultEditDeps,
  resolveVaultEditFile,
  vaultEdit,
  type VaultEditData,
  VaultSaveOutcomeUnknownError,
} from "../../libswamp/vaults/edit.ts";
import {
  createEditorSessionDeps,
  editInEditor,
} from "../../libswamp/editor_session.ts";
import { saveEditedCopy, warnIfCopyKept } from "../editor_edit.ts";
import {
  vaultSearch,
  type VaultSearchDeps,
} from "../../libswamp/vaults/search.ts";
import { createVaultSearchRenderer } from "../../presentation/renderers/vault_search.tsx";
import { createVaultEditRenderer } from "../../presentation/renderers/vault_edit.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
  serveUpstreamOf,
} from "../repo_context.ts";
import { runManagedConfigMutation } from "../managed_config_sync.ts";
import { runAsUserConfigEdit } from "../../infrastructure/datastore_v3/config_edit_scope.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { UserError } from "../../domain/errors.ts";
import { readStdin } from "../../infrastructure/io/stdin_reader.ts";
import { requireRemoteEditContent } from "../remote_edit_content.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  ServerResponseError,
  withRemoteOptions,
} from "../remote_run.ts";
import {
  isLocalEncryptionType,
  LOCAL_ENCRYPTION_KEY_SOURCE_FIELDS,
} from "../../domain/vaults/local_encryption_key_source.ts";
import type { VaultConfigData } from "../../domain/vaults/vault_config.ts";
import { stringify as stringifyYaml } from "@std/yaml";
import type { VaultEditResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const vaultEditCommand = withRemoteOptions(
  new Command()
    .name("edit")
    .description(
      `Edit a vault configuration file

With --server, a local_encryption vault's key-source fields
(${LOCAL_ENCRYPTION_KEY_SOURCE_FIELDS.join(", ")}) must keep their
stored values. Repairing a vault whose YAML no longer parses refuses any
value for them other than the server's defaults, and stores those defaults.`,
    )
    .example("Edit a vault", "swamp vault edit my-vault")
    .example("Interactive search", "swamp vault edit")
    .example(
      "Update from stdin (required with --server)",
      "cat my-vault.yaml | swamp vault edit my-vault",
    )
    .arguments("[vault_name_or_id:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "-t, --type <type:string>",
      "Vault type (optional, narrows search)",
    ),
).action(async function (options: AnyOptions, vaultNameOrId?: string) {
  const cliCtx = createContext(options as GlobalOptions, ["vault", "edit"]);
  cliCtx.logger.debug`Editing vault: ${vaultNameOrId ?? "(interactive)"}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    if (!vaultNameOrId) {
      throw new UserError(
        "Vault name or ID is required with --server (interactive search is not supported remotely)",
      );
    }
    const content = requireRemoteEditContent(
      await readStdin(),
      "swamp vault edit",
    );
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultEditResponse>(
      { server, token },
      {
        type: "vault.edit",
        payload: {
          vaultNameOrId,
          vaultType: options.type as string | undefined,
          content,
        },
      },
      VaultEditReplySchema,
    );
    const renderer = createVaultEditRenderer(cliCtx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as VaultEditData,
    });
    return;
  }

  const { repoContext, repoDir, syncService, datastoreConfig } =
    await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(RepoPath.create(repoDir));
  const vaultType = options.type as string | undefined;
  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });

  if (!vaultNameOrId) {
    if (cliCtx.outputMode === "json") {
      throw new UserError(
        "Vault name or ID is required in non-interactive mode",
      );
    }

    const searchDeps: VaultSearchDeps = {
      findAllVaults: () => repoContext.vaultConfigRepo.findAll(),
    };

    const searchRenderer = createVaultSearchRenderer(cliCtx.outputMode);
    await consumeStream(
      vaultSearch(libCtx, searchDeps, { query: undefined }),
      searchRenderer.handlers(),
    );

    const selected = searchRenderer.selectedItem();
    if (!selected) {
      cliCtx.logger.debug`Search cancelled`;
      return;
    }

    cliCtx.logger.debug`Selected vault: ${selected.name} (${selected.id})`;
    vaultNameOrId = selected.name;
  }
  const stdinContent = await readStdin();
  // resolved by name, then by id, as the edit itself does
  const target = await repoContext.vaultConfigRepo.findByName(vaultNameOrId)
    .catch(() => null) ??
    (await repoContext.vaultConfigRepo.findAll().catch(() => [])).find(
      (vault) => vault.id === vaultNameOrId,
    );
  const upstream = target !== undefined && isLocalEncryptionType(target.type)
    ? await serveUpstreamOf(marker)
    : undefined;
  const localDeps = createVaultEditDeps(repoDir);
  const editNameOrId = vaultNameOrId;
  // serve and each member keep their own local_encryption secrets: these move
  // here as in a local edit, and serve's vault.edit saves and moves serve's
  const deps = upstream === undefined ? localDeps : {
    ...localDeps,
    saveConfigData: async (data: VaultConfigData) => {
      try {
        await requestServerResponse<VaultEditResponse>(
          {
            server: upstream.serverUrl,
            token: upstream.token,
            headers: { ...upstream.extraHeaders },
            ...(upstream.caCerts === undefined
              ? {}
              : { caCerts: [...upstream.caCerts] }),
          },
          {
            type: "vault.edit",
            payload: {
              vaultNameOrId: editNameOrId,
              vaultType,
              content: stringifyYaml(
                data as unknown as Record<string, unknown>,
              ),
            },
          },
          VaultEditSaveReplySchema,
        );
      } catch (error) {
        throw serveSaveError(error, target?.name ?? editNameOrId, data.name);
      }
    },
  };
  const renderer = createVaultEditRenderer(cliCtx.outputMode);
  const runEdit = (content: string | null, editor?: string) =>
    runAsUserConfigEdit(() =>
      runManagedConfigMutation(
        repoContext,
        syncService,
        datastoreConfig,
        marker,
        "vault edit",
        () =>
          consumeStream(
            vaultEdit(libCtx, deps, {
              vaultNameOrId: editNameOrId,
              vaultType,
              stdinContent: content,
              ...(editor !== undefined
                ? { source: "editor" as const, editor }
                : {}),
              // A local user can already write the vault file, so a config
              // that no longer parses may be replaced.
              authorizeRepair: () => true,
              // a local user owns this host, so the vault may name its own key
              // source; over --server the server keeps it
              trustKeySource: true,
            }),
            renderer.handlers(),
          ),
        { outputOnlyOnSuccess: true },
      ), `the vault definition "${editNameOrId}"`);

  // a vault is edited on a copy and saved like a piped edit so it is committed;
  // a change another member lands while the editor is open refuses the save
  if (stdinContent === null) {
    const file = await resolveVaultEditFile(libCtx, deps, {
      vaultNameOrId,
      vaultType,
    });
    if ("error" in file) {
      throw new UserError(file.error.message, file.error.code);
    }
    const name = file.config.name;
    if (!file.broken) {
      await startConfigEdit(repoContext, "vault", name, true);
    }
    const edit = await editInEditor(createEditorSessionDeps(), {
      content: await Deno.readTextFile(file.path),
      fileName: name,
      onLaunching: (data) =>
        renderer.handlers().launching({ kind: "launching", data }),
    });
    if (edit.status === "unchanged") {
      renderer.handlers().completed({
        kind: "completed",
        data: {
          path: file.path,
          editor: edit.editor,
          status: "unchanged",
          name,
          type: file.config.type,
          ...(edit.keptPath ? { keptPath: edit.keptPath } : {}),
        },
      });
      warnIfCopyKept(
        edit,
        {
          retry: `swamp vault edit ${name}${
            file.broken ? ` --type ${file.config.type}` : ""
          }`,
        },
        cliCtx.logger,
      );
      return;
    }
    const typeFlag = file.broken ? ` --type ${file.config.type}` : "";
    await saveEditedCopy(
      edit,
      {
        retry: `swamp vault edit ${name}${typeFlag}`,
        reload: `swamp vault get ${name}`,
      },
      async () => {
        if (!file.broken) {
          await startConfigEdit(repoContext, "vault", name, false);
        }
        await runEdit(edit.content, edit.editor);
      },
    );
    return;
  }

  // a stale stdin edit, a rename's included, is refused before it writes
  if (target) {
    await startConfigEdit(repoContext, "vault", target.name, false);
  }

  await runEdit(stdinContent);

  cliCtx.logger.debug("Vault edit command completed");
});

// only serve's own refusal says the edit did not land
export function serveSaveError(
  error: unknown,
  from: string,
  to: string,
): unknown {
  if (error instanceof ServerResponseError) return error;
  return new VaultSaveOutcomeUnknownError(
    `Serve did not answer the edit of vault '${from}', so whether it ` +
      `landed is unknown: ${
        error instanceof Error ? error.message : String(error)
      }. This checkout's secrets for it are under '${to}'. Run swamp vault ` +
      `get ${to}: if the vault is still '${from}', run the same edit again.`,
    "vault_edit_outcome_unknown",
  );
}
