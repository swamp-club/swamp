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

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import "../src/domain/models/models.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { handleConnection } from "../src/serve/connection.ts";
import type { ServeRepo } from "./serve_request_harness.ts";
import {
  createServeCtx,
  grant,
  withServeRepo,
} from "./serve_request_harness.ts";
import {
  type CapturedCli,
  runCliCapturing,
  UNSET_ENV,
} from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";

await initializeLogging({});

const ROBIN: Principal = { kind: "user", id: "robin" };

interface Drafter {
  repo: ServeRepo;
  runs: string[];
  create: (args: string[], answer?: string) => Promise<Result>;
  stored: (name?: string) => Promise<string | undefined>;
}

interface Result extends CapturedCli {
  text: string;
  stderr: string;
  message: string;
}

/** the methods count their runs */
async function withDrafterType(
  fn: (type: ModelType, runs: string[]) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `test/drafter-${crypto.randomUUID().slice(0, 8)}`,
  );
  const runs: string[] = [];
  const draft = (limit: number) => ({
    workflow: {
      name: "another-name",
      trigger: { schedule: "0 9 * * *" },
      jobs: [{
        name: "main",
        steps: [{
          name: "look",
          task: {
            type: "behavior",
            behavior: "helper",
            methodName: "draft",
            inputs: { limit },
          },
        }],
      }],
    },
    warnings: ["Every server is assumed to be listed"],
  });
  const method = (
    name: string,
    kind: "read" | "update" | undefined,
    resources: number,
    vary = false,
  ) => ({
    description: name,
    ...(kind ? { kind } : {}),
    arguments: z.object({ limit: z.number().default(1) }),
    execute: async (
      args: { limit: number },
      // deno-lint-ignore no-explicit-any
      context: any,
    ) => {
      runs.push(name);
      const dataHandles = [];
      for (let i = 0; i < resources; i++) {
        dataHandles.push(
          await context.writeResource(
            "draft",
            `draft-${i}`,
            draft(vary ? runs.length : args.limit),
          ),
        );
      }
      return { dataHandles };
    },
  });
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    resources: {
      draft: {
        description: "a workflow draft",
        schema: z.object({
          workflow: z.record(z.string(), z.unknown()),
          warnings: z.array(z.string()),
        }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
      marked: {
        description: "a workflow draft with a sensitive field",
        schema: z.object({
          workflow: z.object({
            description: z.string().meta({ sensitive: true }),
          }).passthrough(),
          warnings: z.array(z.string()),
        }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      draft: method("draft", "read", 1),
      get: method("get", undefined, 1),
      save: method("save", "update", 1),
      two: method("two", "read", 2),
      none: method("none", "read", 0),
      unstable: method("unstable", "read", 1, true),
      secret: {
        ...method("secret", "read", 0),
        execute: async (
          args: { limit: number },
          // deno-lint-ignore no-explicit-any
          context: any,
        ) => {
          const { workflow, warnings } = draft(args.limit);
          const data = { ...workflow, description: "hunter2" };
          const handle = await context.writeResource("marked", "marked", {
            workflow: data,
            warnings,
          });
          return { dataHandles: [handle] };
        },
      },
      fail: {
        ...method("fail", "read", 0),
        execute: () => Promise.reject(new Error("the disk API is down")),
      },
    },
  });
  try {
    await fn(type, runs);
  } finally {
    modelRegistry.invalidateType(type);
  }
}

/** a repository with the behavior `helper` */
async function withDrafter(
  fn: (drafter: Drafter) => Promise<void>,
): Promise<void> {
  await withDrafterType(async (type, runs) => {
    await withServeRepo(async (repo) => {
      await repo.repoContext.definitionRepo.save(
        type,
        Definition.create({ name: "helper", globalArguments: {}, tags: {} }),
      );
      await fn({
        repo,
        runs,
        create: (args, answer) =>
          cli(["workflow", "create", "low-disk", ...args], answer),
        stored: async (name = "low-disk") => {
          const found = await repo.repoContext.workflowRepo.findByName(name);
          return found === null ? undefined : `${found.id}`;
        },
      });
    });
  });
}

/** an answer makes stdin a terminal; without one it is none */
async function cli(args: string[], answer?: string): Promise<Result> {
  const { write } = Deno.stderr;
  const { read, isTerminal } = Deno.stdin;
  const written: string[] = [];
  Deno.stderr.write = (data: Uint8Array) => {
    written.push(new TextDecoder().decode(data));
    return Promise.resolve(data.length);
  };
  Deno.stdin.isTerminal = () => answer !== undefined;
  Deno.stdin.read = (buffer: Uint8Array) => {
    const line = new TextEncoder().encode(`${answer}\n`);
    buffer.set(line);
    return Promise.resolve(line.length);
  };
  try {
    const captured = await runCliCapturing({ args });
    return {
      ...captured,
      text: stripAnsiCode(captured.stdout.join("\n")),
      stderr: stripAnsiCode(written.join("")),
      message: captured.error instanceof Error ? captured.error.message : "",
    };
  } finally {
    Deno.stderr.write = write;
    Deno.stdin.read = read;
    Deno.stdin.isTerminal = isTerminal;
  }
}

const FROM = ["--from", "helper.draft"];

function inRepo({ repo }: Drafter, args: readonly string[]): string[] {
  return [...args, "--repo-dir", repo.repoDir];
}

Deno.test("workflow create --from: shows the draft on stderr, asks, and saves after a yes", async () => {
  await withDrafter(async (d) => {
    const declined = await d.create(inRepo(d, FROM), "");
    assertEquals(declined.error, undefined);
    assertEquals(declined.text, "Not saved.");
    assertEquals(await d.stored(), undefined);
    const question = declined.stderr.indexOf("Save this workflow as");
    const notice = declined.stderr.indexOf("It runs by itself, on a schedule");
    assert(0 < notice && notice < question, declined.stderr);
    for (const shown of ["helper.draft", "Every server", "0 9 * * *"]) {
      assertStringIncludes(declined.stderr, shown);
    }

    const saved = await d.create(inRepo(d, FROM), "y");
    assertEquals(saved.error, undefined);
    assertStringIncludes(saved.text, "Created: low-disk");
    assert(!saved.text.includes("0 9 * * *"), "the review is on stderr only");
    assert(await d.stored());
    assertEquals(await d.stored("another-name"), undefined);
  });
});

Deno.test("workflow create --from: with no terminal it shows the draft and the command that saves it, and exits 1", async () => {
  await withDrafter(async (d) => {
    const shown = await d.create(
      inRepo(d, [...FROM, "--input", "limit=7"]),
    );
    assertEquals(shown.exitCode, 1);
    assertEquals(await d.stored(), undefined);
    const command = shown.text.split("\n").at(-1)!.trim();
    assertStringIncludes(command, "--input limit=7");

    const saved = await cli(command.split(" ").slice(1));
    assertEquals(saved.error, undefined);
    assertEquals(saved.exitCode, 0);
    assert(await d.stored());
  });
});

Deno.test("workflow create --from --json: never asks, and saves only with the digest it gave", async () => {
  await withDrafter(async (d) => {
    const args = inRepo(d, [...FROM, "--json"]);
    const shown = await d.create(args, "y");
    assertEquals(shown.exitCode, 0);
    assertEquals(shown.stderr, "");
    const draft = JSON.parse(shown.text);
    assertEquals(draft.saved, false);
    assertEquals(draft.warnings, ["Every server is assumed to be listed"]);
    assertEquals(
      draft.notices.map(({ code }: { code: string }) => code),
      ["schedule"],
    );
    assertEquals(await d.stored(), undefined);

    for (
      const stale of [
        ["--digest", "0".repeat(64)],
        ["--digest", draft.digest, "--input", "limit=2"],
      ]
    ) {
      const refused = await d.create([...args, ...stale]);
      assertStringIncludes(refused.message, "nothing was saved");
      assertEquals(await d.stored(), undefined);
    }

    const saved = await d.create([...args, "--digest", draft.digest]);
    assertEquals(saved.error, undefined);
    assertEquals(JSON.parse(saved.text).name, "low-disk");
    const id = await d.stored();
    assertEquals(JSON.parse(saved.text).id, id);

    const again = await d.create([...args, "--digest", draft.digest]);
    assertStringIncludes(again.message, "already exists");
    assertEquals(await d.stored(), id);
  });
});

Deno.test("workflow create --from: a draft that changes on every run is never saved by its digest", async () => {
  await withDrafter(async (d) => {
    const args = inRepo(d, ["--from", "helper.unstable", "--json"]);
    const { digest } = JSON.parse((await d.create(args)).text);
    const refused = await d.create([...args, "--digest", digest]);
    assertStringIncludes(refused.message, "nothing was saved");
    assertEquals(await d.stored(), undefined);
  });
});

Deno.test("workflow create --from: runs only a method that declares itself read or list", async () => {
  await withDrafter(async (d) => {
    for (
      const [from, reason] of [
        ["helper.get", "declares no kind"],
        ["helper.save", "is 'update'"],
        ["helper.missing", "Unknown method"],
        ["nobody.draft", "not found"],
        ["@test/drafter.draft", "not a type"],
        ["draft", "<behavior>.<method>"],
        ["helper.", "<behavior>.<method>"],
      ]
    ) {
      const refused = await d.create(inRepo(d, ["--from", from]), "y");
      assertStringIncludes(refused.message, reason, from);
    }
    const badName = await cli(
      ["workflow", "create", "../up", ...inRepo(d, FROM)],
      "y",
    );
    assertStringIncludes(badName.message, "Invalid workflow name");
    assertEquals(d.runs, []);
  });
});

Deno.test("workflow create --from: a failed run, no resource and two resources give no draft", async () => {
  await withDrafter(async (d) => {
    for (
      const [from, reason] of [
        ["helper.fail", "the disk API is down"],
        ["helper.none", "It gave 0"],
        ["helper.two", "It gave 2"],
      ]
    ) {
      const refused = await d.create(inRepo(d, ["--from", from]), "y");
      assertStringIncludes(refused.message, reason, from);
      assertEquals(await d.stored(), undefined);
    }
  });
});

Deno.test("workflow create --from: a field the method marks sensitive is shown and saved as a vault read, with a notice", async () => {
  await withDrafter(async (d) => {
    const vault = await cli(
      inRepo(d, ["vault", "create", "local_encryption", "keys", "--json"]),
    );
    assertEquals(vault.message, "");
    const shown = await d.create(
      inRepo(d, ["--from", "helper.secret", "--json"]),
    );
    assertEquals(shown.message, "");
    assert(!shown.text.includes("hunter2"));
    const { workflow, notices } = JSON.parse(shown.text);
    assertStringIncludes(workflow.description, "vault.get(");
    assertEquals(
      notices.map(({ code }: { code: string }) => code),
      ["schedule", "vault"],
    );
  });
});

Deno.test("workflow create --from: on a format 3 datastore with managed config, the run and the workflow reach another checkout", async () => {
  await withDrafterType(async (type, runs) => {
    await withV3RowRepos({ managedConfig: true }, async (repos) => {
      const on = async (repoDir: string, args: string[], answer?: string) => {
        try {
          return await withMockedEnv(
            UNSET_ENV,
            () => cli([...args, "--repo-dir", repoDir], answer),
          );
        } finally {
          await closeV3Datastores();
        }
      };
      const made = await on(
        repos.repoA,
        ["model", "create", type.normalized, "helper"],
      );
      assertEquals(made.message, "");
      const create = ["workflow", "create", "low-disk", ...FROM];
      const saved = await on(repos.repoA, create, "y");
      assertEquals(saved.message, "");
      assertEquals(runs, ["draft"]);

      const got = await on(
        repos.repoB,
        ["workflow", "get", "low-disk", "--json"],
      );
      assertEquals(got.message, "");
      assertEquals(JSON.parse(got.text).name, "low-disk");
      const again = await on(repos.repoB, create, "y");
      assertStringIncludes(again.message, "already exists");
    });
  });
});

Deno.test("workflow create: --input and --digest need --from", async () => {
  await withDrafter(async (d) => {
    for (const option of [["--input", "a=b"], ["--digest", "abc"]]) {
      const refused = await d.create(inRepo(d, option));
      assertStringIncludes(refused.message, "--from");
      assertEquals(await d.stored(), undefined);
    }
  });
});

const ALL: readonly (readonly [Grant["actions"][number], string, string])[] = [
  ["read", "model", "helper"],
  ["run", "model", "helper"],
  ["write", "workflow", "low-disk"],
];

/** serve answers for one named person, whose grants name what they cover */
async function withServer(
  d: Drafter,
  rights: typeof ALL,
  fn: (server: string) => Promise<void>,
): Promise<void> {
  const ctx = createServeCtx(
    d.repo,
    rights.map(([action, kind, pattern]) =>
      grant({
        subject: { kind: "user", name: ROBIN.id },
        actions: [action],
        resource: { kind: kind as Grant["resource"]["kind"], pattern },
      })
    ),
  );
  // a socket's events run outside the test's async context, and so would read
  // the developer's own config dir
  const inTest = AsyncLocalStorage.snapshot();
  const http = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (request) => {
      const { socket, response } = Deno.upgradeWebSocket(request);
      handleConnection(socket, ctx, ROBIN);
      const onMessage = socket.onmessage!;
      socket.onmessage = (event) => inTest(() => onMessage.call(socket, event));
      return response;
    },
  );
  try {
    await fn(`ws://127.0.0.1:${http.addr.port}`);
  } finally {
    await http.shutdown();
  }
}

Deno.test("workflow create --from --server: one who may read, run and write saves the same draft as a local checkout", async () => {
  await withDrafter(async (d) => {
    const local = JSON.parse(
      (await d.create(inRepo(d, [...FROM, "--json"]))).text,
    );
    await withServer(d, ALL, async (server) => {
      const args = [...FROM, "--server", server];
      const shown = await d.create([...args, "--json"]);
      assertEquals(shown.message, "");
      assertEquals(JSON.parse(shown.text).digest, local.digest);
      assertEquals(await d.stored(), undefined);

      const saved = await d.create(args, "y");
      assertEquals(saved.message, "");
      assertStringIncludes(saved.text, "Created: low-disk");
      assert(await d.stored());
    });
  });
});

for (const [missing, kind] of ALL) {
  Deno.test(`workflow create --from --server: without ${missing} it names what is missing and saves nothing`, async () => {
    await withDrafter(async (d) => {
      const rights = ALL.filter(([action]) => action !== missing);
      await withServer(d, rights, async (server) => {
        const refused = await d.create([...FROM, "--server", server], "y");
        assertNotEquals(refused.error, undefined);
        assertStringIncludes(refused.message, missing);
        assertStringIncludes(refused.message, kind);
        assertEquals(await d.stored(), undefined);
        assertEquals(d.runs.length, missing === "write" ? 1 : 0);
      });
    });
  });
}

Deno.test("workflow create --from --server: an older serve is refused before the method runs", async () => {
  await withDrafter(async (d) => {
    const asked: string[] = [];
    const http = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (request) => {
        const { socket, response } = Deno.upgradeWebSocket(request);
        socket.onmessage = (event) => {
          const { id, type } = JSON.parse(event.data as string);
          asked.push(type);
          socket.send(JSON.stringify({
            type,
            id,
            payload: { version: "1", capabilities: ["definition-tags"] },
          }));
        };
        return response;
      },
    );
    try {
      const refused = await d.create([
        ...FROM,
        "--server",
        `ws://127.0.0.1:${http.addr.port}`,
      ], "y");
      assertStringIncludes(refused.message, "Nothing was run");
      assertEquals(asked, ["server.version"]);
    } finally {
      await http.shutdown();
    }
  });
});
