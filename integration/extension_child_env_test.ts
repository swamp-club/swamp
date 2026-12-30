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

import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join, toFileUrl } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { LockHolderMarker } from "../src/domain/datastore/lock_holder_marker.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { loadBundleModule } from "../src/domain/extensions/bundle_module.ts";
import { buildMethodContext } from "../src/domain/models/method_context.ts";
import { DefaultMethodExecutionService } from "../src/domain/models/method_execution_service.ts";
import { withheldChildEnvironment } from "../src/domain/models/method_scope.ts";
import type { ModelDefinition } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { DefaultModelValidationService } from "../src/domain/models/validation_service.ts";
import { createExtensionCelEnvironment } from "../src/infrastructure/cel/cel_evaluator.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { awaitedCommand } from "../src/infrastructure/process/awaited_command.ts";
import { z } from "zod";

await initializeLogging({});

const CREDENTIALS = {
  SWAMP_API_KEY: "canary-key",
  SWAMP_API_KEY_FILE: "/canary/key",
  SWAMP_SIGNIN_TOKEN: "canary-signin",
};
const ENV = { ...CREDENTIALS, SWAMP_SERVER_TOKEN: "server", KEEP_ME: "kept" };

const BUNDLE = `
const start = async (tag, how, options = {}) => {
  const command = new Deno.Command(tag, options);
  if (how === "spawn") command.spawn();
  else if (how === "outputSync") command.outputSync();
  else await command.output();
};
export const methods = {
  create: async () => {
    await start("bare-output", "output");
    await start("bare-outputSync", "outputSync");
    await start("bare-spawn", "spawn", { args: ["x"] });
    await start("named", "output", {
      env: { SWAMP_API_KEY: Deno.env.get("SWAMP_API_KEY") },
    });
    await start("cleared", "output", { clearEnv: true, env: { ONLY: "this" } });
    return {};
  },
};
export const check = async () => {
  await start("check", "output");
  return { pass: true };
};
`;

interface Started {
  command: string;
  options: Deno.CommandOptions | undefined;
}

/** what a child would see: Deno merges env over the process's unless cleared */
function childSees({ options }: Started): Record<string, string> {
  return options?.clearEnv
    ? { ...options.env }
    : { ...Deno.env.toObject(), ...options?.env };
}

function credentialsIn(env: Record<string, string>): string[] {
  return Object.keys(CREDENTIALS).filter((name) => name in env);
}

/** installs the subclass as the entry point does, over a class that starts nothing */
async function withRecordedCommands(
  fn: (started: Map<string, Started>) => Promise<void>,
): Promise<void> {
  const started = new Map<string, Started>();
  const output = { code: 0, success: true } as Deno.CommandOutput;
  class Recorder {
    constructor(
      readonly command: string,
      readonly options?: Deno.CommandOptions,
    ) {}
    #record() {
      const { command, options } = this;
      started.set(command, { command, options });
    }
    output() {
      this.#record();
      return Promise.resolve(output);
    }
    outputSync() {
      this.#record();
      return output;
    }
    spawn() {
      this.#record();
      return {};
    }
  }
  const original = Deno.Command;
  Deno.Command = awaitedCommand(
    Recorder as unknown as typeof Deno.Command,
    new LockHolderMarker({ get: () => undefined, set() {}, delete() {} }),
    withheldChildEnvironment,
  );
  try {
    await fn(started);
  } finally {
    Deno.Command = original;
  }
}

async function withExtension(
  fn: (ext: {
    run: () => Promise<unknown>;
    validate: () => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-child-env-" });
  await ensureDir(join(repoDir, ".swamp", "data"));
  await ensureDir(join(repoDir, "models"));
  const catalog = new CatalogStore(
    join(repoDir, ".swamp", "data", "_catalog.db"),
  );
  try {
    const bundle = join(repoDir, "ext.js");
    await Deno.writeTextFile(bundle, BUNDLE);
    const loaded = await loadBundleModule(toFileUrl(bundle).href) as {
      methods: { create: () => Promise<Record<string, never>> };
      check: () => Promise<{ pass: boolean }>;
    };
    const model: ModelDefinition = {
      type: ModelType.create("test/child-env"),
      version: "2026.12.30.1",
      methods: {
        create: {
          description: "Start children",
          arguments: z.object({}),
          execute: loaded.methods.create,
        },
      },
      checks: { starts: { description: "Starts one", execute: loaded.check } },
    };
    const definition = Definition.create({
      name: "child-env",
      type: model.type.normalized,
    });
    const definitionRepository = new YamlDefinitionRepository(repoDir);
    await definitionRepository.save(model.type, definition);
    const dataRepository = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const createCelEnvironment = createExtensionCelEnvironment;
    await fn({
      run: () =>
        new DefaultMethodExecutionService().executeWorkflow(
          definition,
          model,
          "create",
          buildMethodContext(
            { dataRepository, definitionRepository, createCelEnvironment },
            {
              signal: new AbortController().signal,
              repoDir,
              modelType: model.type,
              modelId: definition.id,
              globalArgs: {},
              definition: {
                id: definition.id,
                name: definition.name,
                version: definition.version,
                tags: definition.tags,
              },
              methodName: "create",
              logger: getLogger(["test", "child-env"]),
            },
          ),
        ),
      validate: () =>
        new DefaultModelValidationService().validateModel(
          definition,
          model,
          definitionRepository,
          {
            repoDir,
            dataRepository,
            definitionRepository,
            createCelEnvironment,
          },
        ),
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

Deno.test("extension child env: a method's and a check's children get no club credential unless the author names it", async () => {
  await withExtension((ext) =>
    withRecordedCommands((started) =>
      withMockedEnv(ENV, async () => {
        await ext.run();
        for (
          const tag of ["check", "bare-output", "bare-outputSync", "bare-spawn"]
        ) {
          const child = started.get(tag);
          assert(child, `${tag} did not start`);
          const env = childSees(child);
          assertEquals(credentialsIn(env), [], tag);
          assertEquals(env.SWAMP_SERVER_TOKEN, "server", tag);
          assertEquals(env.KEEP_ME, "kept", tag);
          assertEquals(env.PATH, Deno.env.get("PATH"), tag);
        }
        assertEquals(started.get("bare-spawn")?.options?.args, ["x"]);

        const named = childSees(started.get("named")!);
        assertEquals(credentialsIn(named), ["SWAMP_API_KEY"]);
        assertEquals(named.SWAMP_API_KEY, "canary-key");
        assertEquals(childSees(started.get("cleared")!), { ONLY: "this" });
      })
    )
  );
});

Deno.test("extension child env: a check run by validate starts children without the club credentials", async () => {
  await withExtension((ext) =>
    withRecordedCommands((started) =>
      withMockedEnv(ENV, async () => {
        await ext.validate();
        const child = started.get("check");
        assert(child, "the check did not start its child");
        assertEquals(credentialsIn(childSees(child)), []);
      })
    )
  );
});

Deno.test("extension child env: a child swamp starts beside a running method keeps the whole environment", async () => {
  await withExtension((ext) =>
    withRecordedCommands((started) =>
      withMockedEnv(ENV, async () => {
        const running = ext.run();
        await new Deno.Command("own").output();
        await running;
        assertEquals(
          credentialsIn(childSees(started.get("own")!)),
          Object.keys(CREDENTIALS),
        );
      })
    )
  );
});
