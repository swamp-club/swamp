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

import { DoctorVaultsReplySchema } from "../../serve/reply_schemas.ts";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createDoctorVaultsDeps,
  doctorVaults,
  type DoctorVaultsData,
} from "../../libswamp/models/doctor_vaults.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createDoctorVaultsRenderer } from "../../presentation/renderers/doctor_vaults.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { resolveDatastoreForRepo } from "../repo_context.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { DoctorVaultsResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const doctorVaultsCommand = withRemoteOptions(
  new Command()
    .description(
      "Scan behavior definitions for sensitive resource outputs and verify " +
        "a vault is configured to store them.",
    )
    .example("Scan this repo's definitions", "swamp doctor vaults")
    .example("Machine-readable output for CI", "swamp doctor vaults --json")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "doctor",
    "vaults",
  ]);
  cliCtx.logger.debug("Executing doctor vaults command");

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<DoctorVaultsResponse>(
      { server, token },
      {
        type: "doctor.vaults",
        payload: {},
      },
      DoctorVaultsReplySchema,
    );
    const renderer = createDoctorVaultsRenderer(cliCtx.outputMode);
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as DoctorVaultsData,
        };
      })(),
      renderer.handlers(),
    );
    if (renderer.overallStatus === "fail") {
      Deno.exit(1);
    }
    return;
  }

  const repoDir = resolveRepoDir(options.repoDir);
  const { marker, datastoreConfig } = await resolveDatastoreForRepo(repoDir);

  const managedConfig = marker?.datastore?.managedConfig === true;
  let vaultsDir: string | undefined;
  if (managedConfig && isCustomDatastoreConfig(datastoreConfig)) {
    const resolver = new DefaultDatastorePathResolver(repoDir, datastoreConfig);
    vaultsDir = join(resolver.resolvePath("config"), "vaults");
  }

  const libCtx = createLibSwampContext();
  const deps = await createDoctorVaultsDeps(repoDir, {
    vaultsDir,
    defaultVaultName: marker?.defaultVault,
  });
  const renderer = createDoctorVaultsRenderer(cliCtx.outputMode);

  await consumeStream(
    doctorVaults(libCtx, deps),
    renderer.handlers(),
  );

  cliCtx.logger.debug("doctor vaults command completed");

  if (renderer.overallStatus === "fail") {
    Deno.exit(1);
  }
});
