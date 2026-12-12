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

import { join } from "@std/path";
import { z } from "zod";
import type { DataHandle } from "../src/domain/models/model.ts";
import type { MethodContext } from "../src/domain/models/model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { collect } from "../src/libswamp/testing.ts";
import { runCliCapturing } from "./usecase_sync_fixtures.ts";

export type DatastoreFormat = 2 | 3;

export const FORMATS: DatastoreFormat[] = [2, 3];

export const JOURNEY_LIFECYCLE = {
  states: ["draft", "review", "approved", "shipped"],
  initial: "draft",
  final: ["shipped"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    revise: { from: ["review"], to: "review" },
    approve: { from: ["review"], to: "approved" },
    ship: { from: ["approved"], to: "shipped" },
    note: { from: ["review"] },
    drive: { from: ["draft"] },
    lose: { from: ["draft"], to: "review" },
  },
};

export interface JourneyRepo extends AsyncDisposable {
  dir: string;
  format: DatastoreFormat;
  journeyType: ModelType;
  adopterType: ModelType;
}

const noop = () => Promise.resolve({});

function registerJourneyTypes(
  journeyType: ModelType,
  adopterType: ModelType,
): void {
  withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, () => {
    modelRegistry.register({
      type: journeyType,
      version: "2026.12.12.1",
      methods: {
        submit: {
          description: "Submit",
          arguments: z.object({}),
          execute: noop,
        },
        revise: {
          description: "Revise",
          arguments: z.object({}),
          execute: noop,
        },
        approve: {
          description: "Approve",
          arguments: z.object({}),
          execute: noop,
        },
        ship: {
          description: "Ship; fail makes the body throw",
          arguments: z.object({ fail: z.boolean().optional() }),
          execute: (args: { fail?: boolean }) => {
            if (args.fail) throw new Error("ship told to fail");
            return Promise.resolve({});
          },
        },
        note: {
          description: "Mutating, keeps the state",
          arguments: z.object({}),
          execute: noop,
        },
        inspect: {
          description: "Read-only",
          kind: "read",
          arguments: z.object({}),
          execute: noop,
        },
        drive: {
          description: "Submits, approves and ships its own behavior in turn",
          arguments: z.object({ failShip: z.boolean().optional() }),
          execute: async (
            args: { failShip?: boolean },
            context: MethodContext,
          ) => {
            const steps: Array<[string, Record<string, unknown>]> = [
              ["submit", {}],
              ["approve", {}],
              ["ship", args.failShip ? { fail: true } : {}],
            ];
            for (const [method, methodArgs] of steps) {
              const result = await context.runModel!({
                definition: context.definition.name,
                method,
                arguments: methodArgs,
              });
              if (!result.ok) {
                throw new Error(`${method} failed: ${result.error.message}`);
              }
            }
            return {};
          },
        },
        lose: {
          description: "Returns output that validation refuses after the body",
          arguments: z.object({}),
          execute: () =>
            Promise.resolve({
              // output validation refuses two handles under one name
              dataHandles: [{ name: "twice" }, {
                name: "twice",
              }] as unknown as DataHandle[],
            }),
        },
      },
      lifecycle: JOURNEY_LIFECYCLE,
    });
    modelRegistry.register({
      type: adopterType,
      version: "2026.12.12.1",
      methods: {
        // not named get/read/describe/show, which inferMethodKind reads as read
        summarize: {
          description: "Read-only in intent, but declares no kind",
          arguments: z.object({}),
          execute: noop,
        },
        touch: {
          description: "Mutating, with no transition",
          arguments: z.object({}),
          execute: noop,
        },
        finish: {
          description: "Finish",
          arguments: z.object({}),
          execute: noop,
        },
      },
      lifecycle: {
        states: ["open", "closed"],
        initial: "open",
        final: ["closed"],
        transitions: { finish: { from: ["open"], to: "closed" } },
      },
    });
  });
}

async function removeDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

/** a repository of the given datastore format, made by libswamp repoInit, with both fixture types registered */
export async function openJourneyRepo(
  format: DatastoreFormat,
): Promise<JourneyRepo> {
  const id = crypto.randomUUID().slice(0, 8);
  const journeyType = ModelType.create(`@test/journey-${id}`);
  const adopterType = ModelType.create(`@test/journey-adopter-${id}`);
  // the CLI resolves --repo-dir through a symlink, and the macOS temp dir is one
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-lifecycle-journey-" }),
  );
  const dir = join(root, "repo");
  registerJourneyTypes(journeyType, adopterType);
  const dispose = async () => {
    await closeV3Datastores();
    await flushDatastoreSync();
    modelRegistry.invalidateType(journeyType);
    modelRegistry.invalidateType(adopterType);
    await removeDir(root);
  };
  try {
    await Deno.mkdir(dir);
    const homeDir = join(root, "home");
    const service = new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    });
    const events = await collect(
      repoInit(createLibSwampContext(), {
        ...createRepoInitDeps(VERSION),
        init: (repoPath, options) => service.init(repoPath, options),
      }, {
        path: dir,
        force: false,
        tools: [],
        vault: false,
        version: VERSION,
        datastoreFormat: format,
      }),
    );
    const failed = events.find((e) => e.kind === "error");
    if (failed) throw new Error(`repo init failed: ${JSON.stringify(failed)}`);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    dir,
    format,
    journeyType,
    adopterType,
    [Symbol.asyncDispose]: dispose,
  };
}

export interface CliResult {
  ok: boolean;
  json: Record<string, unknown> | undefined;
  error: unknown;
  /** the error's code, as the --json error envelope reports it */
  code: string | undefined;
}

/** runs one swamp command in-process with --json against the repo, as a user would */
export async function swamp(
  repo: JourneyRepo,
  args: string[],
): Promise<CliResult> {
  // some JSON renderers stream to Deno.stdout instead of console.log
  const streamed: Uint8Array[] = [];
  const originalWrite = Deno.stdout.write;
  Deno.stdout.write = (bytes: Uint8Array) => {
    streamed.push(bytes.slice());
    return Promise.resolve(bytes.length);
  };
  let captured;
  try {
    captured = await runCliCapturing({
      args: [...args, "--json", "--repo-dir", repo.dir],
    });
  } finally {
    Deno.stdout.write = originalWrite;
  }
  const decoder = new TextDecoder();
  const text = [
    ...captured.stdout,
    streamed.map((bytes) => decoder.decode(bytes)).join(""),
  ].join("\n").trim();
  let json: Record<string, unknown> | undefined;
  if (text.startsWith("{")) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return {
    ok: captured.error === undefined && captured.exitCode === 0,
    json,
    error: captured.error ?? (captured.exitCode === 0 ? undefined : text),
    code: (captured.error as { code?: string } | undefined)?.code,
  };
}

export function errorText(result: CliResult): string {
  const error = result.error;
  if (error instanceof Error) return error.message;
  return String(error ?? JSON.stringify(result.json));
}

/** a workflow file as an author writes it */
export async function writeWorkflow(
  repo: JourneyRepo,
  name: string,
  steps: string[],
): Promise<void> {
  await Deno.writeTextFile(
    join(repo.dir, "workflows", `workflow-${name}.yaml`),
    [
      `id: ${crypto.randomUUID()}`,
      `name: ${name}`,
      "jobs:",
      "  - name: main",
      "    steps:",
      ...steps,
      "",
    ].join("\n"),
  );
}
