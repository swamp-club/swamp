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
import { join } from "@std/path";
import "../src/domain/models/models.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createSyncGate } from "../src/serve/sync_gate.ts";
import { WORKFLOW_DRAFT_MAX_BYTES } from "../src/domain/workflows/workflow_draft.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveData,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const LIST = {
  type: "behavior",
  behavior: "servers",
  methodName: "touch",
};
const draft = (
  task: Record<string, unknown> = LIST,
  rest: Record<string, unknown> = {},
) => ({
  jobs: [{ name: "main", steps: [{ name: "look", task }] }],
  ...rest,
});

const reads = (pattern: string) =>
  `\${{ data.latest("${pattern}", "state").attributes.value }}`;

/** what one named person may do; nothing is granted on a wildcard */
type Right = readonly [
  Grant["actions"][number],
  Grant["resource"]["kind"],
  string,
];
const ALL: readonly Right[] = [
  ["write", "workflow", "low-disk"],
  ["run", "model", "servers"],
  ["read", "data", "servers"],
];
const without = (kind: string) => ALL.filter(([, k]) => k !== kind);

async function asPerson(
  rights: readonly Right[],
  fn: (
    create: (
      workflow: Record<string, unknown>,
      name?: string,
    ) => Promise<string>,
    repo: ServeRepo,
  ) => Promise<void>,
  context: Partial<ConnectionContext["repoContext"]> = {},
  options: Parameters<typeof createServeCtx>[2] = {},
): Promise<void> {
  const person: Principal = { kind: "user", id: "robin" };
  const grants = rights.map(([action, kind, pattern]) =>
    grant({
      subject: { kind: "user", name: person.id },
      actions: [action],
      resource: { kind, pattern },
    })
  );
  await withServeRepo(async (repo) => {
    for (const name of ["servers", "payroll"]) {
      await saveData(repo, await saveModel(repo, name), "state");
    }
    const ctx = createServeCtx(repo, grants, options);
    Object.assign(ctx, { repoContext: { ...ctx.repoContext, ...context } });
    await fn(async (workflow, name = "low-disk") => {
      const frames = await sendRequest(ctx, {
        type: "workflow.create_from_draft",
        id: crypto.randomUUID(),
        payload: { name, workflow },
      }, person);
      assertEquals(frames.length, 1);
      const error = errorFrame(frames)?.error;
      assert(!error?.message.includes(repo.repoDir), error?.message);
      return error?.code ?? frames[0].type;
    }, repo);
  });
}

const stored = (repo: ServeRepo, name = "low-disk") =>
  repo.repoContext.workflowRepo.findByName(name);

Deno.test("workflow.create_from_draft: one who may do it all saves the draft, under the request's name and a new id", async () => {
  await asPerson(ALL, async (create, repo) => {
    const id = crypto.randomUUID();
    const sent = draft({ ...LIST, inputs: { from: reads("servers") } }, {
      id,
      name: "payroll-report",
      description: "Servers low on disk",
    });
    assertEquals(await create(sent), "workflow.create_from_draft");
    const saved = await stored(repo);
    assertEquals(saved?.description, "Servers low on disk");
    assert(`${saved?.id}` !== id);
    assertEquals(saved?.jobs[0].steps[0].name, "look");
    assertEquals(await stored(repo, "payroll-report"), null);
  });
});

for (
  const [what, rights, workflow] of [
    ["write on the workflow", without("workflow"), draft()],
    ["run on the step's behavior", without("model"), draft()],
    [
      "run on a behavior an expression runs",
      ALL,
      draft({
        type: "assert",
        message: "ok",
        expr: 'model.method("payroll", "touch", {}) != null',
      }),
    ],
    [
      "read on the data an input reads",
      ALL,
      draft({ ...LIST, inputs: { from: reads("payroll") } }),
    ],
    [
      "run on a nested workflow",
      ALL,
      draft({ type: "workflow", workflowIdOrName: "payroll-run" }),
    ],
    [
      "admin for a behavior chosen at run time",
      ALL,
      draft({ ...LIST, behavior: "${{ inputs.which }}" }),
    ],
  ] as const
) {
  Deno.test(`workflow.create_from_draft: without ${what} it is refused and nothing is saved`, async () => {
    await asPerson(rights, async (create, repo) => {
      assertEquals(await create(workflow), "unauthorized");
      assertEquals(await stored(repo), null);
    });
  });
}

Deno.test("workflow.create_from_draft: tags need tag on the workflow", async () => {
  const tagged = draft(LIST, { tags: { team: "ops" } });
  const explicit = { tagRequiresExplicitGrant: true };
  await asPerson(
    ALL,
    async (create, repo) => {
      assertEquals(await create(tagged), "unauthorized");
      assertEquals(await stored(repo), null);
    },
    {},
    explicit,
  );
  await asPerson(
    [...ALL, ["tag", "workflow", "low-disk"]],
    async (create, repo) => {
      assertEquals(await create(tagged), "workflow.create_from_draft");
      assertEquals((await stored(repo))?.tags, { team: "ops" });
    },
    {},
    explicit,
  );
});

Deno.test("workflow.create_from_draft: a short retention needs admin where members forward records", async () => {
  const short = draft(LIST, { garbageCollection: "1m" });
  const forwards = { takesForwardedRunRecords: true };
  await asPerson(ALL, async (create, repo) => {
    assertEquals(await create(short), "unauthorized");
    assertEquals(await stored(repo), null);
  }, forwards);
  await asPerson(
    [...ALL, ["admin", "workflow", "low-disk"]],
    async (create) => {
      assertEquals(await create(short), "workflow.create_from_draft");
    },
    forwards,
  );
});

Deno.test("workflow.create_from_draft: without write, the answer is the same for a free name, a taken one, a broken file and a bad draft", async () => {
  await asPerson(
    [["write", "workflow", "other"], ...without("workflow")],
    async (create, repo) => {
      assertEquals(
        await create(draft(), "other"),
        "workflow.create_from_draft",
      );
      const taken = await stored(repo, "other");
      assert(taken);
      const dir = join(repo.repoDir, "workflows");
      await Deno.copyFile(
        join(dir, "workflow-other.yaml"),
        join(dir, "workflow-taken.yaml"),
      );
      await Deno.writeTextFile(join(dir, "workflow-broken.yaml"), "name: [");
      for (const name of ["free", "taken", "broken"]) {
        for (const workflow of [draft(), { nonsense: true }]) {
          assertEquals(await create(workflow, name), "unauthorized", name);
        }
      }
    },
  );
});

Deno.test("workflow.create_from_draft: a taken name, a bad draft and one that is too large save nothing", async () => {
  await asPerson(ALL, async (create, repo) => {
    assertEquals(await create({ jobs: [] }), "invalid_workflow_draft");
    assertEquals(
      await create(draft(LIST, { trigger: { timezon: "UTC" } })),
      "invalid_workflow_draft",
    );
    assertEquals(
      await create(
        draft(LIST, { description: "x".repeat(WORKFLOW_DRAFT_MAX_BYTES) }),
      ),
      "invalid_workflow_draft",
    );
    assertEquals(await stored(repo), null);

    assertEquals(await create(draft()), "workflow.create_from_draft");
    const first = (await stored(repo))?.id;
    assertEquals(
      await create(draft(LIST, { description: "second" })),
      "workflow_create_failed",
    );
    assertEquals((await stored(repo))?.id, first);
    assertEquals((await stored(repo))?.description, undefined);
  });
});

Deno.test("workflow.create_from_draft: two at once with no sync gate give one success and one refusal", async () => {
  await asPerson(ALL, async (create) => {
    const answers = await Promise.all([create(draft()), create(draft())]);
    assertEquals(answers.sort(), [
      "workflow.create_from_draft",
      "workflow_create_failed",
    ]);
  });
});

Deno.test("workflow.create_from_draft: two at once of a scoped name, whose files never collide, are kept apart by the sync gate", async () => {
  const scoped = "@acme/low-disk";
  await asPerson(
    [...without("workflow"), ["write", "workflow", scoped]],
    async (create) => {
      const answers = await Promise.all([
        create(draft(), scoped),
        create(draft(), scoped),
      ]);
      assertEquals(answers.sort(), [
        "workflow.create_from_draft",
        "workflow_create_failed",
      ]);
    },
    {},
    { syncGate: createSyncGate() },
  );
});
