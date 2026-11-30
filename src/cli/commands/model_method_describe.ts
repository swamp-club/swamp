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
  definitionArgument,
  definitionNameType,
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createModelMethodDescribeDeps,
  modelMethodDescribe,
  type ModelMethodDescribeData,
} from "../../libswamp/models/method_describe.ts";
import { createModelMethodDescribeRenderer } from "../../presentation/renderers/model_method_describe.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ModelMethodDescribeResponse } from "../../serve/protocol.ts";
import { ModelMethodDescribeReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const BEHAVIOR_DESCRIBE_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior describe",
  surface: "behavior",
};

export const MODEL_METHOD_DESCRIBE_SYNTAX: CommandSyntax = {
  invocation: "swamp model method describe",
  surface: "model",
  preferred: `${BEHAVIOR_DESCRIBE_SYNTAX.invocation} my-server getSystemInfo`,
};

export function createModelMethodDescribeCommand(syntax: CommandSyntax) {
  const command = withRemoteOptions(withPreferredExample(
    new Command()
      .name("describe")
      .description(
        `Describe a method on a ${syntax.surface} with argument details`,
      )
      .example(
        "Describe a method",
        `${syntax.invocation} my-server getSystemInfo`,
      )
      .arguments(
        `<${definitionArgument(syntax.surface)}:${
          definitionNameType(syntax.surface)
        }> <method_name:string>`,
      )
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      ),
    syntax,
  )).action(
    // @ts-expect-error - Cliffy custom type returns unknown instead of string
    async function (
      options: AnyOptions,
      modelIdOrName: string,
      methodName: string,
    ) {
      const cliCtx = createContext(options as GlobalOptions, [
        "model",
        "method",
        "describe",
      ]);

      const server = resolveServeUrl(options.server as string | undefined);
      if (server) {
        const token = await resolveServerTokenFromOptions(
          server,
          options,
        );
        const response = await requestServerResponse<
          ModelMethodDescribeResponse
        >(
          { server, token },
          {
            type: "model.method.describe",
            payload: { modelIdOrName, methodName },
          },
          ModelMethodDescribeReplySchema,
        );
        const renderer = createModelMethodDescribeRenderer(
          cliCtx.outputMode,
          syntax.surface,
        );
        renderer.handlers().completed({
          kind: "completed",
          data: response.data as unknown as ModelMethodDescribeData,
        });
        return;
      }

      const { repoDir } = await requireInitializedRepoReadOnly({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      });

      await modelRegistry.ensureLoaded();

      const ctx = createLibSwampContext({ logger: cliCtx.logger });
      const deps = createModelMethodDescribeDeps(repoDir);

      const renderer = createModelMethodDescribeRenderer(
        cliCtx.outputMode,
        syntax.surface,
      );
      await consumeStream(
        modelMethodDescribe(ctx, deps, modelIdOrName, methodName),
        renderer.handlers(),
      );

      cliCtx.logger.debug("Method describe command completed");
    },
  );
  return recordDefiningModule(command, import.meta.url);
}

export const modelMethodDescribeCommand = createModelMethodDescribeCommand(
  MODEL_METHOD_DESCRIBE_SYNTAX,
);
