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

import { assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { modelSearchAction } from "../src/cli/commands/model_search.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { setRefusedDefinitions } from "../src/infrastructure/persistence/refused_definitions.ts";
import { captureLog } from "../src/presentation/renderers/search_list_test_helpers.ts";
import {
  initializeTestRepo,
  runCliCommand,
  withTerminalStdin,
} from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const TYPE = "@test/auto-search-item";

/** `lose` ends the process inside the method, as a killed run does */
const EXTENSION = `import { z } from "npm:zod@4";
const method = (description, execute) => ({
  description,
  arguments: z.object({}),
  execute,
});
export const model = {
  type: "${TYPE}",
  version: "2026.12.29.1",
  methods: {
    open: method("Open", async () => ({ dataHandles: [] })),
    lose: method("Lose", async () => Deno.exit(9)),
  },
  lifecycle: {
    states: ["new", "open", "done"],
    initial: "new",
    final: ["done"],
    transitions: {
      open: { from: ["new"], to: "open" },
      lose: { from: ["open"], to: "done" },
    },
  },
};
`;

interface Search {
  results: Array<{
    name: string;
    autoCreated?: true;
    lifecycle?: {
      state: string | null;
      reason?: string;
      pending?: Record<string, string>;
    };
  }>;
  warnings?: Array<Record<string, unknown>>;
  includesAuto?: true;
}

Deno.test("behavior search: behaviors made by running a type are found by state and with --auto, and types not installed are named", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_auto_search_" }),
  );
  const swamp = (...args: string[]) => runCliCommand(args, repoDir);
  const search = async (...args: string[]): Promise<Search> => {
    const run = await swamp("behavior", "search", ...args, "--json");
    assertEquals(run.code, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  try {
    await initializeTestRepo(repoDir);
    const extension = join(repoDir, "extensions", "models", "item.ts");
    await ensureDir(join(repoDir, "extensions", "models"));
    await Deno.writeTextFile(extension, EXTENSION);
    for (const name of ["item-1", "item-2"]) {
      const run = await swamp("behavior", "run", TYPE, "open", name, "--json");
      assertEquals(run.code, 0, run.stderr);
    }
    const lost = await swamp("behavior", "run", TYPE, "lose", "item-2");
    assertEquals(lost.code, 9, lost.stderr);

    const [open, unknown, plain, auto] = await Promise.all([
      search("--state", "open"),
      search("--state", "unknown"),
      search("item"),
      search("item-1", "--auto"),
    ]);

    assertEquals(
      open.results.map((r) => [r.name, r.autoCreated, r.lifecycle?.state]),
      [["item-1", true, "open"]],
    );
    assertEquals(open.warnings ?? [], []);

    assertEquals(unknown.results.map((r) => r.name), ["item-2"]);
    const { startedAt, ...pending } = unknown.results[0].lifecycle?.pending ??
      {};
    assertEquals(pending, { method: "lose", from: "open", to: "done" });
    assertEquals(Number.isNaN(Date.parse(startedAt)), false);

    assertEquals([plain.results, plain.includesAuto], [[], undefined]);
    assertEquals(auto.results.map((r) => r.name), ["item-1"]);

    await Deno.remove(extension);
    const gone = await search("--state", "open");
    assertEquals(gone.results, []);
    assertEquals(
      gone.warnings?.filter((w) => w.code === "types_not_installed")
        .map((w) => w.types),
      [[TYPE]],
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("behavior search: plain search in log mode says auto-definitions were left out, with results or without, and never with --auto or --state", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_auto_search_note_" }),
  );
  const note =
    "Not searched: behaviors created by running a type; --auto includes them";
  try {
    await initializeTestRepo(repoDir);
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    const shell = ModelType.create("command/shell");
    await repoContext.definitionRepo.save(
      shell,
      Definition.create({ name: "by-hand" }),
    );
    await repoContext.autoDefinitionRepo.save(
      shell,
      Definition.create({ name: "by-a-run" }),
    );
    repoContext.catalogStore.close();
    const search = (options: Record<string, unknown>, query?: string) =>
      withMockedEnv(
        {
          SWAMP_CONFIG_DIR: join(repoDir, "config"),
          SWAMP_SERVE_URL: undefined,
          SWAMP_SERVER_URL: undefined,
        },
        () =>
          captureLog(() =>
            withTerminalStdin(() =>
              modelSearchAction({ repoDir, ...options }, query, "behavior")
            )
          ),
      );

    assertEquals(await search({}), [
      "by-hand (command/shell)",
      "",
      "behaviors: 1",
      note,
    ]);
    assertEquals(await search({}, "nothing-like-it"), [
      "No matching behaviors found",
      note,
    ]);
    assertEquals(await search({ auto: true }, "by-a-run"), [
      "by-a-run (command/shell) (auto)",
      "",
      "behaviors: 1",
    ]);
    assertEquals((await search({ state: "draft" })).includes(note), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("behavior search: a folder of a type not installed whose files no listing accepts raises no types_not_installed warning", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_auto_search_folder_" }),
  );
  try {
    await initializeTestRepo(repoDir);
    const typeDir = join(repoDir, ".swamp", "auto-definitions", "@test/gone");
    await ensureDir(typeDir);
    const file = join(typeDir, "item.yaml");
    const typesNamed = async () => {
      const lines = await withMockedEnv(
        {
          SWAMP_CONFIG_DIR: join(repoDir, "config"),
          SWAMP_SERVE_URL: undefined,
          SWAMP_SERVER_URL: undefined,
        },
        () =>
          captureLog(() =>
            modelSearchAction({ repoDir, json: true, state: "draft" })
          ),
      );
      const { warnings = [] }: Search = JSON.parse(lines.join("\n"));
      return warnings.flatMap((w) => w.types ?? []);
    };

    await Deno.writeTextFile(file, "id: [");
    assertEquals(await typesNamed(), []);
    const id = crypto.randomUUID();
    await Deno.writeTextFile(file, `id: ${id}\nname: item\nversion: 1\n`);
    assertEquals(await typesNamed(), ["@test/gone"]);
    // what a create refused for its name left
    const refuse = (ids: string[]) =>
      setRefusedDefinitions(repoDir, "", {
        ids: new Set(ids),
        withoutData: new Set(),
      });
    refuse([id]);
    try {
      assertEquals(await typesNamed(), []);
    } finally {
      refuse([]);
    }
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
