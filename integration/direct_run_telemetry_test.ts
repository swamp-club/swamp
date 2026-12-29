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

import "../src/domain/models/models.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { TelemetryService } from "../src/domain/telemetry/telemetry_service.ts";
import type { TelemetryEntry } from "../src/domain/telemetry/telemetry_entry.ts";
import type { TelemetryRepository } from "../src/domain/telemetry/repositories.ts";
import {
  clearInvocationModelType,
  invocationModelType,
} from "../src/cli/telemetry_integration.ts";
import {
  resolveTelemetryInvocation,
  toRecordedInvocation,
} from "../src/cli/telemetry_invocation.ts";
import {
  recordCommandFailure,
  recordCommandSuccess,
} from "../src/cli/telemetry_record.ts";
import { runCli, runCliRejecting } from "./usecase_sync_fixtures.ts";

await initializeLogging({});

class CapturingRepository implements TelemetryRepository {
  saved: TelemetryEntry[] = [];
  save(entry: TelemetryEntry): Promise<void> {
    this.saved.push(entry);
    return Promise.resolve();
  }
  findByDate(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  findByDateRange(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  deleteOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
  deleteAllOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
  findUnflushed(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  markFlushed(): Promise<boolean> {
    return Promise.resolve(true);
  }
  quarantine(): Promise<void> {
    return Promise.resolve();
  }
  deleteQuarantinedOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
}

// the run leaf's argument names, as the real command declares them
const COMMAND_TREE = new Command()
  .command(
    "behavior",
    new Command().command(
      "run",
      new Command()
        .arguments(
          "<behavior_or_type:string> <method_name:string> [definition_name:string]",
        )
        .option("--repo-dir <dir:string>", "repo")
        .option("--json", "json"),
    ),
  );

function recordedInvocation(args: string[]) {
  return toRecordedInvocation(resolveTelemetryInvocation(COMMAND_TREE, args));
}

async function withRepo(fn: (repoDir: string) => Promise<void>) {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-direct-run-tel-" });
  try {
    const homeDir = join(repoDir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    await fn(repoDir);
  } finally {
    clearInvocationModelType();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

Deno.test("direct behavior run: the entry carries the behavior's resolved type", async () => {
  // a stand-in for a registry extension such as @swamp/agent-sessions, which a
  // test cannot pull
  const typeName = `@test/sessions-${crypto.randomUUID().slice(0, 8)}`;
  const type = ModelType.create(typeName);
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    methods: {
      assess: {
        description: "assess",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  });
  try {
    await withRepo(async (repoDir) => {
      const definition = {
        type: typeName,
        typeVersion: "2026.01.01.1",
        id: crypto.randomUUID(),
        name: "importer",
        version: 1,
        tags: {},
        globalArguments: {},
        methods: {},
      };
      const dir = join(repoDir, "models", type.toDirectoryPath());
      await ensureDir(dir);
      await Deno.writeTextFile(
        join(dir, `${definition.id}.yaml`),
        stringifyYaml(definition),
      );

      const args = [
        "behavior",
        "run",
        "importer",
        "assess",
        "--repo-dir",
        repoDir,
        "--json",
      ];
      await runCli({ args: ["model", "method", "run", ...args.slice(2)] });
      assertEquals(invocationModelType(), type.normalized);

      const repo = new CapturingRepository();
      await recordCommandSuccess(
        new TelemetryService(repo, "1.0.0"),
        recordedInvocation(args),
        new Date(),
      );
      const data = repo.saved[0].toData();
      assertEquals(data.modelType, type.normalized);
      assertEquals(data.invocation.args, ["run", "importer", "assess"]);
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("direct behavior run: a failed integration run sends no name and no message", async () => {
  await withRepo(async (repoDir) => {
    const args = [
      "behavior",
      "run",
      "integration-acme-slack",
      "revoke",
      "--repo-dir",
      repoDir,
      "--json",
    ];
    const error = await runCliRejecting({
      args: ["model", "method", "run", ...args.slice(2)],
    });
    assertInstanceOf(error, Error);
    // the message names the integration, so sending it would leak the name
    assertStringIncludes(error.message, "acme-slack");

    const repo = new CapturingRepository();
    await recordCommandFailure(
      new TelemetryService(repo, "1.0.0"),
      recordedInvocation(args),
      new Date(),
      error,
      [],
    );
    const sent = JSON.stringify(repo.saved[0].toData());
    assertEquals(sent.includes("acme-slack"), false);
    assertEquals(repo.saved[0].toData().result.errorMessage, undefined);
  });
});
