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
import { z } from "zod";
import { modelSearchAction } from "../src/cli/commands/model_search.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  writeLifecycleIntent,
  writeLifecycleRecord,
} from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { setRefusedDefinitions } from "../src/infrastructure/persistence/refused_definitions.ts";
import { captureLog } from "../src/presentation/renderers/search_list_test_helpers.ts";
import { initializeTestRepo, withTerminalStdin } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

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

async function searchJson(
  repoDir: string,
  options: Record<string, unknown>,
  query?: string,
): Promise<Search> {
  const lines = await withMockedEnv(
    {
      SWAMP_CONFIG_DIR: join(repoDir, "config"),
      SWAMP_SERVE_URL: undefined,
      SWAMP_SERVER_URL: undefined,
    },
    () =>
      captureLog(() =>
        modelSearchAction(
          { repoDir, json: true, ...options },
          query,
          "behavior",
        )
      ),
  );
  return JSON.parse(lines.join("\n"));
}

function registerItemType(type: ModelType): void {
  const method = {
    description: "Move the item on",
    arguments: z.object({}),
    execute: () => Promise.resolve({}),
  };
  modelRegistry.register({
    type,
    version: "2026.12.29.1",
    methods: { open: method, ship: method },
    lifecycle: {
      states: ["new", "open", "done"],
      initial: "new",
      final: ["done"],
      transitions: {
        open: { from: ["new"], to: "open" },
        ship: { from: ["open"], to: "done" },
      },
    },
  });
}

Deno.test("behavior search: behaviors made by running a type are found by state and with --auto, and types not installed are named", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_auto_search_" }),
  );
  const type = ModelType.create(
    `@test/auto-item-${crypto.randomUUID().slice(0, 8)}`,
  );
  const startedAt = "2026-12-29T00:00:00.000Z";
  registerItemType(type);
  try {
    await initializeTestRepo(repoDir);
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    for (const name of ["item-1", "item-2"]) {
      const definition = Definition.create({ name });
      await repoContext.autoDefinitionRepo.save(type, definition);
      const key = {
        repo: repoContext.unifiedDataRepo,
        type,
        modelId: definition.id,
        behaviorName: name,
      };
      await writeLifecycleRecord(key, {
        state: "open",
        previousState: "new",
        method: "open",
        lifecycleOwner: type.normalized,
        transitionedAt: startedAt,
        runId: "run-1",
      });
      if (name === "item-1") continue;
      // what a run killed inside its method leaves
      await writeLifecycleIntent(key, {
        runId: "run-2",
        method: "ship",
        from: "open",
        to: "done",
        startedAt,
        settled: false,
      });
    }
    repoContext.catalogStore.close();

    const open = await searchJson(repoDir, { state: "open" });
    assertEquals(
      open.results.map((r) => [r.name, r.autoCreated, r.lifecycle?.state]),
      [["item-1", true, "open"]],
    );
    assertEquals(open.warnings ?? [], []);

    const unknown = await searchJson(repoDir, { state: "unknown" });
    assertEquals(unknown.results.map((r) => [r.name, r.lifecycle]), [
      ["item-2", {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: { method: "ship", from: "open", to: "done", startedAt },
      }],
    ]);

    const plain = await searchJson(repoDir, {}, "item");
    assertEquals([plain.results, plain.includesAuto], [[], undefined]);
    const auto = await searchJson(repoDir, { auto: true }, "item-1");
    assertEquals(auto.results.map((r) => r.name), ["item-1"]);

    modelRegistry.invalidateType(type);
    const gone = await searchJson(repoDir, { state: "open" });
    assertEquals(gone.results, []);
    assertEquals(
      gone.warnings?.filter((w) => w.code === "types_not_installed")
        .map((w) => w.types),
      [[type.normalized]],
    );
  } finally {
    modelRegistry.invalidateType(type);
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
      const { warnings = [] } = await searchJson(repoDir, { state: "draft" });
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
