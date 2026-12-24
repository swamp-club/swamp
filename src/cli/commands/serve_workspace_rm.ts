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

import { WorkspaceChangeReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { createContext, type GlobalOptions } from "../context.ts";
import { commandTargetOf, withRemoteOptions } from "../remote_run.ts";
import { promptConfirmation } from "../prompt_helpers.ts";
import {
  defaultWorkspaceRequestDeps,
  namedWorkspaceRequest,
  sendWorkspaceRequest,
  type WorkspaceRequestDeps,
  type WorkspaceRequestOptions,
} from "../serve_workspace_request.ts";
import type { OutputMode } from "../../presentation/output/output.ts";
import {
  renderWorkspaceChange,
  renderWorkspaceRmCancelled,
} from "../../presentation/output/serve_workspace_output.ts";
import type { WorkspaceChangeResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export interface ServeWorkspaceRmOptions extends WorkspaceRequestOptions {
  yes?: unknown;
  force?: unknown;
}

export async function runServeWorkspaceRm(
  options: ServeWorkspaceRmOptions,
  name: string,
  mode: OutputMode,
  deps: WorkspaceRequestDeps = defaultWorkspaceRequestDeps,
  confirm: (message: string) => Promise<boolean> = promptConfirmation,
): Promise<void> {
  const request = namedWorkspaceRequest("workspace.delete", name);
  // json mode never prompts
  if (mode === "log" && options.yes !== true && options.force !== true) {
    const confirmed = await confirm(
      `Remove workspace ${name}? The host stops its serve and deletes its folder, with its data and settings.`,
    );
    if (!confirmed) {
      renderWorkspaceRmCancelled(name, mode);
      return;
    }
  }
  const response = await sendWorkspaceRequest<WorkspaceChangeResponse>(
    options,
    request,
    deps,
    WorkspaceChangeReplySchema,
  );
  renderWorkspaceChange("rm", response.data, mode, commandTargetOf(options));
}

export const serveWorkspaceRmCommand = withRemoteOptions(
  new Command()
    .name("rm")
    .alias("remove")
    .description(
      "Remove a hosted workspace: the host stops its serve and deletes its folder, with its data and settings",
    )
    .example(
      "Remove a workspace",
      "swamp serve workspace rm edge-dns --server https://host.example",
    )
    .example(
      "Remove without the prompt",
      "swamp serve workspace rm edge-dns --server https://host.example --yes",
    )
    .arguments("<name:string>")
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-f, --force", "Skip confirmation prompt (alias for --yes)"),
).action(async function (options: AnyOptions, name: string) {
  const ctx = createContext(options as GlobalOptions, [
    "serve",
    "workspace",
    "rm",
  ]);
  await runServeWorkspaceRm(options, name, ctx.outputMode);
});
