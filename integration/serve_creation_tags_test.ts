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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import "../src/domain/models/models.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const EXPLICIT = { tagRequiresExplicitGrant: true };

const WRITER = grant({ actions: ["read", "write", "run"] });
const WORKFLOW_WRITER = grant({
  actions: ["read", "write", "run"],
  resource: { kind: "workflow", pattern: "*" },
});
const TAGGER = grant({ actions: ["tag"] });
const OWN_TEAM_ONLY = grant({
  actions: ["tag"],
  condition: 'tags.team == "team-a"',
});
const OWN_TEAM_OR_NONE = grant({
  actions: ["tag"],
  condition: '!("team" in tags) || tags.team == "team-a"',
});

const request = (type: string, payload: Record<string, unknown>) => ({
  type,
  id: crypto.randomUUID(),
  payload,
});

// a refusal decided during the run arrives as the run's error event
function code(frames: Frame[]): string | undefined {
  for (const frame of frames) {
    const event = frame.event as
      | { kind?: string; error?: { code?: string } }
      | undefined;
    if (event?.kind === "error") return event.error?.code;
  }
  return errorFrame(frames)?.error?.code;
}

async function storedTags(repo: ServeRepo, name: string) {
  return (await repo.repoContext.definitionRepo.findByNameGlobal(name))
    ?.definition.tags;
}

const createRequest = (
  repo: ServeRepo,
  name: string,
  tags?: Record<string, string>,
) =>
  request("model.create", {
    typeArg: repo.modelType.normalized,
    name,
    ...(tags ? { tags } : {}),
  });

const runRequest = (
  repo: ServeRepo,
  name: string,
  definitionTags?: Record<string, string>,
) =>
  request("model.method.run", {
    modelIdOrName: name,
    definitionName: name,
    typeArg: repo.modelType.normalized,
    methodName: "noop",
    inputs: {},
    ...(definitionTags ? { definitionTags } : {}),
  });

for (
  const [path, build, detached] of [
    ["model.create", createRequest, false],
    ["a direct run", runRequest, false],
    ["a detached direct run", runRequest, true],
  ] as const
) {
  Deno.test(`serve creation tags: ${path} with tags needs tag on the behavior without and with them`, async () => {
    await withServeRepo(async (repo) => {
      const send = (
        grants: Grant[],
        name: string,
        tags: Record<string, string> | undefined,
        options: { tagRequiresExplicitGrant?: boolean } = EXPLICIT,
      ) =>
        sendRequest(
          createServeCtx(repo, grants, { ...options, detached }),
          build(repo, name, tags),
          undefined,
          { awaitRuns: detached },
        );
      const teamA = { team: "team-a" };

      assertEquals(code(await send([WRITER], "a", teamA)), "unauthorized");
      assertEquals(
        code(await send([WRITER, OWN_TEAM_ONLY], "a", teamA)),
        "unauthorized",
      );
      assertEquals(
        code(await send([WRITER, OWN_TEAM_OR_NONE], "a", { team: "team-b" })),
        "unauthorized",
      );
      assertEquals(await storedTags(repo, "a"), undefined);

      assertEquals(
        code(await send([WRITER, OWN_TEAM_OR_NONE], "a", teamA)),
        undefined,
      );
      assertEquals(await storedTags(repo, "a"), teamA);

      // untagged creation needs no tag, and write implies tag by default
      assertEquals(code(await send([WRITER], "b", undefined)), undefined);
      assertEquals(await storedTags(repo, "b"), {});
      assertEquals(code(await send([WRITER], "c", teamA, {})), undefined);
      assertEquals(await storedTags(repo, "c"), teamA);
    });
  });

  Deno.test(`serve creation tags: ${path} is judged on the tags it would set`, async () => {
    await withServeRepo(async (repo) => {
      const denied = grant({
        effect: "deny",
        actions: ["write"],
        condition: 'tags.env == "prod"',
      });
      const ctx = createServeCtx(repo, [WRITER, TAGGER, denied], { detached });
      const refused = await sendRequest(
        ctx,
        build(repo, "a", { env: "prod" }),
        undefined,
        { awaitRuns: detached },
      );
      assertEquals(code(refused), "unauthorized");
      assertEquals(await storedTags(repo, "a"), undefined);
    });
  });

  Deno.test(`serve creation tags: ${path} refuses a reserved tag a client sends unchecked`, async () => {
    await withServeRepo(async (repo) => {
      const frames = await sendRequest(
        createServeCtx(repo, [WRITER, TAGGER], { detached }),
        build(repo, "a", { specName: "x" }),
        undefined,
        { awaitRuns: detached },
      );
      assertStringIncludes(JSON.stringify(frames), "is reserved");
      assertEquals(await storedTags(repo, "a"), undefined);
    });
  });
}

Deno.test("serve creation tags: a direct run of an existing behavior leaves its tags and needs no tag", async () => {
  await withServeRepo(async (repo) => {
    await saveModel(repo, "existing", { team: "team-b" });
    const frames = await sendRequest(
      createServeCtx(repo, [WRITER], EXPLICIT),
      runRequest(repo, "existing", { team: "team-a" }),
    );
    assertEquals(code(frames), undefined);
    assertEquals(await storedTags(repo, "existing"), { team: "team-b" });
    assertStringIncludes(
      JSON.stringify(frames),
      "definition_tags_not_applied",
    );
  });
});

Deno.test("serve creation tags: tags on a run that names no type are refused, not ignored", async () => {
  await withServeRepo(async (repo) => {
    await saveModel(repo, "existing");
    const frames = await sendRequest(
      createServeCtx(repo, [WRITER, TAGGER], EXPLICIT),
      request("model.method.run", {
        modelIdOrName: "existing",
        methodName: "noop",
        inputs: {},
        definitionTags: { team: "team-a" },
      }),
    );
    assertEquals(code(frames), "validation_failed");
    assertStringIncludes(JSON.stringify(frames), "need a type");
  });
});

Deno.test("serve creation tags: a workflow edit that sets definitionTags on a step needs tag; computed ones need it on every behavior, not admin", async () => {
  await withServeRepo(async (repo) => {
    const seed = await saveModel(repo, "seed");
    const workflow = await saveWorkflow(repo, "intake", seed);
    const edit = async (
      grants: Grant[],
      definitionTags: Record<string, string> | undefined,
    ) => {
      const data = JSON.parse(JSON.stringify(workflow.toData()));
      data.jobs[0].steps = [{
        name: "create-item",
        task: {
          type: "model_method",
          modelType: repo.modelType.normalized,
          modelName: "item-1",
          methodName: "noop",
          ...(definitionTags ? { definitionTags } : {}),
        },
      }];
      const frames = await sendRequest(
        createServeCtx(repo, [WORKFLOW_WRITER, ...grants], EXPLICIT),
        request("workflow.edit", {
          workflowIdOrName: workflow.name,
          content: stringifyYaml(data),
        }),
      );
      return errorFrame(frames)?.error;
    };
    const literal = { team: "team-a" };
    const computed = { team: "${{ inputs.team }}" };

    const refused = await edit([WRITER], literal);
    assertEquals(refused?.code, "unauthorized");
    assertStringIncludes(refused?.message ?? "", "sets definition tags");
    assertEquals(
      (await edit([WRITER, OWN_TEAM_OR_NONE], { team: "team-b" }))?.code,
      "unauthorized",
    );
    assertEquals(
      (await edit([WRITER, OWN_TEAM_OR_NONE], computed))?.code,
      "unauthorized",
    );
    assertEquals(await edit([WRITER, TAGGER], computed), undefined);
    assertEquals(await edit([WRITER, OWN_TEAM_OR_NONE], literal), undefined);
    assertEquals(await edit([WRITER], undefined), undefined);
    // tags an author picks do not satisfy a run grant on their own
    const ownRuns = [
      grant({ actions: ["read", "write"] }),
      grant({
        actions: ["run"],
        condition:
          `name == "${repo.modelType.normalized}" || ("team" in tags && tags.team == "team-a")`,
      }),
    ];
    assertEquals(
      (await edit([...ownRuns, TAGGER], literal))?.code,
      "unauthorized",
    );
    // a stored step whose tags change is checked again
    assertEquals((await edit([WRITER], literal))?.code, "unauthorized");
  });
});
