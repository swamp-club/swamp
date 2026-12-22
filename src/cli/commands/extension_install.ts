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

import { ExtensionInstallReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { createManagedLockfileTransaction } from "../managed_config_sync.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  extensionInstall,
  type ExtensionInstallData,
} from "../../libswamp/extensions/install.ts";
import { withManagedLockfileTransaction } from "../../libswamp/extensions/managed_lockfile_transaction.ts";
import { UserError } from "../../domain/errors.ts";
import { createExtensionInstallRenderer } from "../../presentation/renderers/extension_install.ts";
import { createExtensionInstallDeps } from "../create_extension_install_deps.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  serverReloadCommand,
  withRemoteOptions,
} from "../remote_run.ts";
import { renderServerExtensionChange } from "../../presentation/output/server_extension_change_output.ts";
import type { ExtensionInstallResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const extensionInstallCommand = withRemoteOptions(
  new Command()
    .name("install")
    .description(
      "Restore pulled extensions from the lockfile.\n\nReads upstream_extensions.json and re-pulls any extension whose source\nfiles are missing, whose content has drifted, or whose installed version\ndoes not match the pinned one. Use after cloning a repo or in CI.\nTo add a new extension, use 'swamp extension pull <name>' instead.",
    )
    .example("Restore extensions from lockfile", "swamp extension install")
    .arguments("[unexpected:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, unexpected?: string) {
  if (unexpected) {
    throw new UserError(
      `'swamp extension install' takes no arguments.\n` +
        `To add a new extension, use: swamp extension pull ${unexpected}`,
    );
  }

  const cliCtx = createContext(options as GlobalOptions, [
    "extension",
    "install",
  ]);
  cliCtx.logger.debug`Starting extension install`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ExtensionInstallResponse>(
      { server, token, timeoutMs: 300_000 },
      {
        type: "extension.install",
        payload: {},
      },
      ExtensionInstallReplySchema,
    );
    const renderer = createExtensionInstallRenderer(cliCtx.outputMode);
    const data = response.data as unknown as ExtensionInstallData;
    await consumeStream(
      (async function* () {
        yield { kind: "completed" as const, data };
      })(),
      renderer.handlers(),
    );
    renderServerExtensionChange({
      serveReload: response.serveReload,
      reloadCommand: serverReloadCommand(server),
    }, cliCtx.outputMode);
    if (data.failed > 0) Deno.exitCode = 1;
    return;
  }

  const repoDir = resolveRepoDir(options.repoDir);
  // the guard runs before the repo context resolves the datastore, so an
  // unresolved managed config base reports managed_config_unresolved rather
  // than a raw unknown datastore type.
  const deps = await createExtensionInstallDeps(repoDir, cliCtx.logger);
  await requireInitializedRepoReadOnly({
    repoDir,
    outputMode: cliCtx.outputMode,
  });

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const renderer = createExtensionInstallRenderer(cliCtx.outputMode);
  const handlers = renderer.handlers();
  let failed = 0;

  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(RepoPath.create(repoDir));
  // restores what the datastore's lockfile pins, publishing only an entry that
  // did not match; the guard already refused an unresolved base.
  const transaction = createManagedLockfileTransaction(repoDir, marker, {
    lockfilePath: deps.lockfilePath,
    publish: true,
  });
  await withManagedLockfileTransaction(
    transaction,
    () =>
      consumeStream(
        extensionInstall(ctx, {
          ...deps,
          keepMatchingLockfileEntries: transaction !== undefined,
        }),
        {
          ...handlers,
          completed: (e) => {
            failed = e.data.failed;
            return handlers.completed(e);
          },
        },
      ),
  );

  cliCtx.logger.debug("Extension install command completed");
  // set only once the lockfile transaction has committed, so a thrown publish
  // failure keeps its own exit path
  if (failed > 0) Deno.exitCode = 1;
});
