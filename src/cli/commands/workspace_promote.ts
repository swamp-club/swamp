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
import { UserError } from "../../domain/errors.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import { CA_CERT_DESCRIPTION, CA_CERT_FLAG } from "../remote_run.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workspacePromoteCommand = new Command()
  .name("promote")
  .hidden()
  .description(
    "Show what promoting a workspace to a swamp serve host would send. Nothing is sent\n" +
      "It changes no item on either side. Signing in to the server's workspace can\n" +
      "save a token for it, and reading the workspace can refresh its datastore's\n" +
      "local copy and write caches under its .swamp folder",
  )
  .arguments("<name:string>")
  .option(
    "--server <url:string>",
    "Address of the swamp serve host, not of one of its workspaces",
    { required: true },
  )
  .option(
    "--name <name:string>",
    "The workspace's name on the server (default: the name it was promoted to, else its own)",
  )
  .option(
    "--existing",
    "Compare with a workspace on the server that this one is not recorded as promoted to",
  )
  .option("--dry-run", "Show what would be sent, and send nothing")
  .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
  .example(
    "Show what would be sent",
    "swamp workspace promote edge-dns --server https://serve.example --existing --dry-run",
  )
  .action(async function (options: AnyOptions, workspace: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workspace",
      "promote",
    ]);
    if (options.dryRun !== true) {
      throw new UserError(
        "Sending a workspace is not built yet. Pass --dry-run to see what would be sent.",
        "not_built",
      );
    }
    // the other workspace commands load none of this
    const { runWorkspacePromote } = await import(
      "../workspace_promote_run.ts"
    );
    await runWorkspacePromote({
      logger: cliCtx.logger,
      outputMode: cliCtx.outputMode,
    }, {
      workspace,
      server: options.server,
      requestedName: options.name,
      existing: options.existing === true,
    });
  });
