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

import { PROMOTION_GATE_VARIABLE } from "../../domain/promotion/promotion_gate.ts";
import { Command } from "@cliffy/command";
import { UserError } from "../../domain/errors.ts";
import { createContext, type GlobalOptions, isStdinTty } from "../context.ts";
import { promptConfirmation } from "../prompt_helpers.ts";
import { CA_CERT_DESCRIPTION, CA_CERT_FLAG } from "../remote_run.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workspacePromoteCommand = new Command()
  .name("promote")
  .description(
    "Send a workspace's definitions to a workspace on a swamp serve host.\n" +
      "It creates and starts that workspace there when the server has none\n" +
      `(EXPERIMENTAL: shown only with ${PROMOTION_GATE_VARIABLE}=1).\n` +
      "Extensions, vaults without their secrets, behaviors and workflows are sent.\n" +
      "Data, runs and removals are not, and a schedule arrives paused.\n" +
      "A dry run changes no item on either side. Signing in to the server's\n" +
      "workspace can save a token for it, and loading types can write caches under\n" +
      "the workspace's .swamp folder",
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
    "Use a workspace on the server that this one is not recorded as promoted to",
  )
  .option("--dry-run", "Show what would be sent, and send nothing")
  .option("-y, --yes", "Skip confirmation prompt")
  .option(
    "--send <item:string>",
    "Send an item that is a conflict or was removed on the server, such as behavior:dns (repeatable)",
    { collect: true },
  )
  .option(
    "--drop-pause <workflow:string>",
    "Forget a schedule an earlier promote sent and is not known to have paused (repeatable)",
    { collect: true },
  )
  .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
  .example(
    "Show what would be sent",
    "swamp workspace promote edge-dns --server https://serve.example --existing --dry-run",
  )
  .example(
    "Send what changed",
    "swamp workspace promote edge-dns --server https://serve.example",
  )
  .example(
    "Send the workspace's version of a conflict",
    "swamp workspace promote edge-dns --server https://serve.example --send behavior:dns",
  )
  .action(async function (options: AnyOptions, workspace: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "workspace",
      "promote",
    ]);
    const dryRun = options.dryRun === true;
    const yes = options.yes === true;
    const dropPauses: string[] = options.dropPause ?? [];
    if (dryRun && (yes || dropPauses.length > 0)) {
      throw new UserError(
        `--dry-run sends nothing and changes no record, so it does not go with ${
          yes ? "--yes" : "--drop-pause"
        }.`,
        "invalid_options",
      );
    }
    if (!dryRun && !yes && (cliCtx.outputMode === "json" || !isStdinTty())) {
      throw new UserError(
        "There is nobody to ask before this creates, starts or sends. Pass --yes to go ahead, or --dry-run to see what would be sent.",
        "confirmation_required",
      );
    }
    // the other workspace commands load none of this
    const { runWorkspacePromote } = await import(
      "../workspace_promote_run.ts"
    );
    const { failed } = await runWorkspacePromote({
      logger: cliCtx.logger,
      outputMode: cliCtx.outputMode,
    }, {
      workspace,
      server: options.server,
      requestedName: options.name,
      existing: options.existing === true,
      dryRun,
      yes,
      send: options.send ?? [],
      dropPauses,
      confirm: (question) => promptConfirmation(question),
    });
    if (failed) Deno.exitCode = 1;
  });
