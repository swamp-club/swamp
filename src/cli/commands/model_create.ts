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
  type CommandSyntax,
  recordDefiningModule,
  typeNameType,
  withPreferredExample,
} from "./command_syntax.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createModelCreateDeps,
  modelCreate,
  type ModelCreateData,
} from "../../libswamp/models/create.ts";
import { createModelCreateRenderer } from "../../presentation/renderers/model_create.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoUnlocked } from "../repo_context.ts";
import { runManagedConfigMutation } from "../managed_config_sync.ts";
import {
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { join } from "@std/path";
import { parseKeyValueInputs } from "../input_parser.ts";
import { parseCreationTags } from "../creation_tag_options.ts";
import {
  requestServerResponse,
  requireDefinitionTags,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ModelCreateResponse } from "../../serve/protocol.ts";
import { ModelCreateReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const BEHAVIOR_CREATE_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior create",
  surface: "behavior",
};

export const MODEL_CREATE_SYNTAX: CommandSyntax = {
  invocation: "swamp model create",
  surface: "model",
  preferred: `${BEHAVIOR_CREATE_SYNTAX.invocation} aws-ec2 my-server`,
};

export function createModelCreateCommand(syntax: CommandSyntax) {
  const command = withRemoteOptions(withPreferredExample(
    new Command()
      .description(`Create a new ${syntax.surface} definition`)
      .example(
        `Create a ${syntax.surface}`,
        `${syntax.invocation} aws-ec2 my-server`,
      )
      .example(
        "With global args",
        `${syntax.invocation} aws-ec2 my-server --global-arg region=us-east-1`,
      )
      .example(
        "With tags",
        `${syntax.invocation} aws-ec2 my-server --tag env=prod`,
      )
      .arguments(`<type:${typeNameType(syntax.surface)}> <name:string>`)
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      )
      .option(
        "--global-arg <arg:string>",
        "Set global argument (key=value, repeatable)",
        { collect: true },
      )
      .option(
        "--tag <tag:string>",
        `Set a tag on the ${syntax.surface} (key=value, repeatable)`,
        { collect: true },
      ),
    syntax,
  )).action(
    // @ts-expect-error - Cliffy custom type returns unknown instead of string
    async function (options: AnyOptions, typeArg: string, name: string) {
      const cliCtx = createContext(options as GlobalOptions, [
        "model",
        "create",
      ]);

      const globalArgEntries: string[] = options.globalArg ?? [];
      const globalArguments = globalArgEntries.length > 0
        ? await parseKeyValueInputs(globalArgEntries)
        : undefined;
      const tags = parseCreationTags(
        options.tag as string[] | undefined,
        "--tag",
      );

      const server = resolveServeUrl(options.server as string | undefined);
      if (server) {
        const token = await resolveServerTokenFromOptions(
          server,
          options,
        );
        if (tags) await requireDefinitionTags({ server, token });
        const response = await requestServerResponse<ModelCreateResponse>(
          { server, token },
          {
            type: "model.create",
            payload: {
              typeArg,
              name,
              globalArguments,
              ...(tags ? { tags } : {}),
            },
          },
          ModelCreateReplySchema,
        );
        const renderer = createModelCreateRenderer(cliCtx.outputMode);
        await consumeStream(
          (async function* () {
            yield {
              kind: "completed" as const,
              data: response.data as unknown as ModelCreateData,
            };
          })(),
          renderer.handlers(),
        );
        return;
      }

      cliCtx.logger
        .debug`Creating model definition: type=${typeArg}, name=${name}`;

      const resolvedRepoDir = resolveRepoDir(options.repoDir);
      const {
        repoDir,
        datastoreConfig,
        datastoreResolver: resolver,
        syncService,
        repoContext,
      } = await requireInitializedRepoUnlocked({
        repoDir: resolvedRepoDir,
        outputMode: cliCtx.outputMode,
      });

      const markerRepo = new RepoMarkerRepository();
      const marker = await markerRepo.read(RepoPath.create(repoDir));
      const managedConfig = marker?.datastore?.managedConfig === true;
      const definitionsDir = managedConfig
        ? join(resolver.resolvePath("config"), "models")
        : undefined;

      const ctx = createLibSwampContext({ logger: cliCtx.logger });
      const deps = await createModelCreateDeps(repoDir, definitionsDir);
      const renderer = createModelCreateRenderer(cliCtx.outputMode);
      await runManagedConfigMutation(
        repoContext,
        syncService,
        datastoreConfig,
        marker,
        "model create",
        () =>
          consumeStream(
            modelCreate(ctx, deps, { typeArg, name, globalArguments, tags }),
            renderer.handlers(),
          ),
      );

      cliCtx.logger.debug("Model create command completed");
    },
  );
  return recordDefiningModule(command, import.meta.url);
}

export const modelCreateCommand = createModelCreateCommand(MODEL_CREATE_SYNTAX);
