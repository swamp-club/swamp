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

/**
 * a command that only reads must not take the v3 writer lease, which restores a
 * bucket checkout as a writer and starts a replication lineage; pinned by file
 * and top-level declaration
 */

import { join } from "@std/path";
import {
  assertPinnedSet,
  countedKeys,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

/**
 * each one writes to the datastore on some path; the comments name the ones
 * that look read-only
 */
const PINNED = [
  "src/cli/commands/access_delegation.ts :: endInRepo",
  "src/cli/commands/access_integration.ts :: runIntegrationMethod",
  "src/cli/commands/access_grant.ts :: accessGrantCreateCommand",
  "src/cli/commands/access_grant.ts :: accessGrantRevokeCommand",
  "src/cli/commands/access_group.ts :: runGroupMethod",
  "src/cli/commands/access_token_mint.ts :: accessTokenMintCommand",
  // Generates and stores the token encryption key on first use.
  "src/cli/commands/access_token_reveal.ts :: accessTokenRevealCommand",
  "src/cli/commands/access_token_revoke.ts :: accessTokenRevokeCommand",
  "src/cli/commands/access_token_rotate.ts :: accessTokenRotateCommand",
  "src/cli/commands/data_delete.ts :: dataDeleteCommand",
  "src/cli/commands/data_rename.ts :: dataRenameCommand",
  "src/cli/commands/model_lifecycle.ts :: lifecycleSetAction",
  "src/cli/commands/datastore_config_migrate.ts :: datastoreConfigMigrateCommand",
  // doctor datastores --repair -y on v2 rolls unreadable data versions back;
  // opened only when there are findings to repair
  "src/cli/commands/doctor_datastores.ts :: createUnreadableVersionsRepairDeps",
  // doctor datastores --repair -y on v2 drops versions the index lists but
  // cannot read and moves out-of-step latest markers; opened only to repair
  "src/cli/commands/doctor_datastores.ts :: createV2IndexDamageRepairDeps",
  "src/cli/commands/model_cancel.ts :: createModelCancelCommand (x2)",
  "src/cli/commands/model_create.ts :: createModelCreateCommand",
  "src/cli/commands/model_delete.ts :: createModelDeleteCommand",
  "src/cli/commands/model_edit.ts :: createModelEditCommand",
  // writes only on v2; it refuses a v3 datastore before opening it
  "src/cli/commands/model_reconnect.ts :: createModelReconnectCommand",
  // Saves the evaluated definition.
  "src/cli/commands/model_evaluate.ts :: createModelEvaluateCommand",
  "src/cli/commands/model_method_run.ts :: createModelMethodRunCommand",
  // Opens as a writer only with --fix, which reaps rows and settles orphaned runs.
  "src/cli/commands/run.ts :: runDoctorCommand",
  "src/cli/commands/serve.ts :: serveCommand",
  "src/cli/commands/vault_annotate.ts :: vaultAnnotateCommand",
  "src/cli/commands/vault_create.ts :: vaultCreateCommand",
  "src/cli/commands/vault_delete.ts :: vaultDeleteCommand",
  "src/cli/commands/vault_edit.ts :: vaultEditCommand",
  "src/cli/commands/vault_migrate.ts :: vaultMigrateCommand",
  "src/cli/commands/vault_put.ts :: vaultPutCommand",
  "src/cli/commands/vault_remove.ts :: vaultRemoveCommand",
  "src/cli/commands/worker_prune.ts :: workerPruneCommand",
  // hub forget clears the link and the member credential
  "src/cli/commands/serve_hub_local.ts :: openLocalMember",
  // member remove writes the member's record
  "src/cli/commands/serve_member_local.ts :: withLocalHubForMember",
  "src/cli/commands/worker_token_create.ts :: workerTokenCreateCommand",
  // Generates and stores the token encryption key on first use.
  "src/cli/commands/worker_token_reveal.ts :: workerTokenRevealCommand",
  "src/cli/commands/worker_token_revoke.ts :: workerTokenRevokeCommand",
  "src/cli/commands/worker_token_rotate.ts :: workerTokenRotateCommand",
  "src/cli/commands/workflow_approve.ts :: workflowApproveCommand",
  "src/cli/commands/workflow_cancel.ts :: workflowCancelCommand",
  "src/cli/commands/workflow_create.ts :: workflowCreateCommand",
  "src/cli/commands/workflow_edit.ts :: workflowEditCommand",
  // Saves the evaluated workflow.
  "src/cli/commands/workflow_evaluate.ts :: workflowEvaluateCommand",
  "src/cli/commands/workflow_recover.ts :: workflowRecoverCommand",
  "src/cli/commands/workflow_reject.ts :: workflowRejectCommand",
  "src/cli/commands/workflow_resume.ts :: workflowResumeCommand",
  "src/cli/commands/workflow_run.ts :: workflowRunCommand",
  "src/cli/commands/workflow_signal.ts :: workflowSignalCommand",
  // Settles expired and abandoned waits, and registers missing ones.
  "src/cli/commands/workflow_waits.ts :: workflowWaitsCommand",
];

Deno.test("CLI commands: only a command that writes takes the v3 writer lease (swamp-club#3801)", async () => {
  const keys: string[] = [];
  for await (
    const file of productionSourceFiles(join(SRC_DIR, "cli", "commands"))
  ) {
    const lines = (await Deno.readTextFile(file)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      if (/\brequireInitializedRepoUnlocked\(/.test(line)) {
        keys.push(`${repoRelative(file)} :: ${owners[i]}`);
      }
    });
  }
  assertPinnedSet(
    countedKeys(keys.sort()),
    PINNED,
    "CLI commands that take the v3 writer lease",
    "A command that only reads uses requireInitializedRepoReadOnly; taking " +
      "the lease starts a replication lineage on a bucket. Pin a command " +
      "here only when it writes to the datastore on some path.",
  );
});
