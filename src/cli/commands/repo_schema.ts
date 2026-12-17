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
import { groupCommandAction } from "../group_action.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { repoSchema } from "../../libswamp/repo/schema.ts";
import { createRepoSchemaRenderer } from "../../presentation/renderers/repo_schema.ts";
import { createContext, type GlobalOptions } from "../context.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const repoSchemaGetCommand = new Command()
  .description("Get the JSON Schema for .swamp.yaml")
  .example(
    "Save the schema for an editor or CI",
    "swamp repo schema get > swamp-yaml.schema.json",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "repo",
      "schema",
      "get",
    ]);
    const lctx = createLibSwampContext({ logger: ctx.logger });
    await consumeStream(
      repoSchema(lctx),
      createRepoSchemaRenderer(ctx.outputMode).handlers(),
    );
  });

export const repoSchemaCommand = new Command()
  .name("schema")
  .description("Repository configuration schema commands")
  .action(groupCommandAction)
  .command("get", repoSchemaGetCommand);
