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
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createTypeDescribeDeps,
  typeDescribe,
} from "../src/libswamp/types/describe.ts";
import {
  type CliResult,
  type DatastoreFormat,
  errorText,
  FORMATS,
  type JourneyRepo,
  openJourneyRepo,
  swamp,
  writeWorkflow,
} from "./lifecycle_journey_fixture.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

interface LifecycleBlock {
  state: string | null;
  since: string | null;
  isFinal: boolean;
  allowedMethods: Array<{ method: string; to: string[] }>;
  pendingTransition?: { method: string; from: string; to: string };
}

interface TransitionRecord {
  state: string;
  previousState: string | null;
  method: string | null;
  runId?: string;
}

const ALLOWED: Record<string, Array<[string, string[]]>> = {
  draft: [["drive", []], ["lose", ["review"]], ["submit", ["review"]]],
  review: [["approve", ["approved"]], ["note", []], ["revise", ["review"]]],
  approved: [["ship", ["shipped"]]],
  shipped: [],
};

function ok(result: CliResult, what: string): CliResult {
  assert(result.ok, `${what} failed: ${errorText(result)}`);
  return result;
}

async function create(repo: JourneyRepo, name: string, adopter = false) {
  const type = adopter ? repo.adopterType : repo.journeyType;
  ok(await swamp(repo, ["model", "create", type.normalized, name]), "create");
}

function run(
  repo: JourneyRepo,
  name: string,
  method: string,
  inputs: string[] = [],
): Promise<CliResult> {
  return swamp(repo, [
    "model",
    "method",
    "run",
    name,
    method,
    ...inputs.flatMap((input) => ["--input", input]),
  ]);
}

async function lifecycleOf(
  repo: JourneyRepo,
  name: string,
): Promise<LifecycleBlock> {
  const got = ok(await swamp(repo, ["model", "get", name]), "behavior get");
  const block = got.json?.lifecycle as LifecycleBlock | undefined;
  assert(block, `behavior get shows no lifecycle block for ${name}`);
  return block;
}

function allowed(block: LifecycleBlock): Array<[string, string[]]> {
  return block.allowedMethods
    .map((m): [string, string[]] => [m.method, m.to])
    .sort(([a], [b]) => a.localeCompare(b));
}

async function assertAt(repo: JourneyRepo, name: string, state: string) {
  const block = await lifecycleOf(repo, name);
  assertEquals(block.state, state);
  assertEquals(block.isFinal, state === "shipped");
  assertEquals(allowed(block), ALLOWED[state], `allowed methods in ${state}`);
}

/** every _lifecycle version, oldest first, read through data versions and data get */
async function records(
  repo: JourneyRepo,
  name: string,
): Promise<TransitionRecord[]> {
  if ((await lifecycleOf(repo, name)).since === null) return [];
  const listed = ok(
    await swamp(repo, ["data", "versions", name, "_lifecycle"]),
    "data versions",
  );
  const versions = (listed.json?.versions as Array<{ version: number }>)
    .map((v) => v.version)
    .sort((a, b) => a - b);
  const out: TransitionRecord[] = [];
  for (const version of versions) {
    const got = ok(
      await swamp(repo, [
        "data",
        "get",
        name,
        "_lifecycle",
        "--version",
        String(version),
      ]),
      "data get",
    );
    out.push(got.json?.content as TransitionRecord);
  }
  return out;
}

function moves(list: TransitionRecord[]): Array<[unknown, unknown, unknown]> {
  return list.map((r) => [r.previousState, r.state, r.method]);
}

function assertCliRefused(result: CliResult, code: string) {
  assert(!result.ok, "expected the run to be refused");
  assertEquals(result.code, code);
}

async function assertRefusalLeavesState(
  repo: JourneyRepo,
  name: string,
  attempt: () => Promise<CliResult>,
  code: string,
) {
  const before = await lifecycleOf(repo, name);
  const recordsBefore = await records(repo, name);
  assertCliRefused(await attempt(), code);
  const after = await lifecycleOf(repo, name);
  assertEquals(
    [after.state, allowed(after)],
    [before.state, allowed(before)],
  );
  assertEquals(await records(repo, name), recordsBefore);
}

for (const format of FORMATS) {
  Deno.test(`lifecycle journeys (format ${format}): a behavior moves from initial to final through behavior run, and behavior get lists exactly the allowed methods at each step`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "j");

    await assertAt(repo, "j", "draft");
    assertEquals((await lifecycleOf(repo, "j")).since, null);
    for (
      const [method, after] of [
        ["submit", "review"],
        ["revise", "review"],
        ["note", "review"],
        ["approve", "approved"],
        ["ship", "shipped"],
      ]
    ) {
      ok(await run(repo, "j", "inspect"), "inspect");
      ok(await run(repo, "j", method), method);
      await assertAt(repo, "j", after);
    }
    ok(await run(repo, "j", "inspect"), "inspect from the final state");

    const history = await records(repo, "j");
    assertEquals(moves(history), [
      ["draft", "review", "submit"],
      ["review", "review", "revise"],
      ["review", "approved", "approve"],
      ["approved", "shipped", "ship"],
    ]);
    assertEquals(new Set(history.map((r) => r.runId)).size, 4);

    await assertRefusalLeavesState(
      repo,
      "j",
      () => run(repo, "j", "submit"),
      "wrong_state",
    );
  });

  Deno.test(`lifecycle journeys (format ${format}): an outer method with no transition drives nested transitions on its own behavior, and each is recorded`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "d");

    ok(await run(repo, "d", "drive"), "drive");

    const history = await records(repo, "d");
    assertEquals(moves(history), [
      ["draft", "review", "submit"],
      ["review", "approved", "approve"],
      ["approved", "shipped", "ship"],
    ]);
    assertEquals(new Set(history.map((r) => r.runId)).size, 3);
    await assertAt(repo, "d", "shipped");
  });

  Deno.test(`lifecycle journeys (format ${format}): when a later nested step fails, the earlier nested transitions survive and the next run is gated on the state they left`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "d");

    assertCliRefused(
      await run(repo, "d", "drive", ["failShip=true"]),
      "method_execution_failed",
    );

    assertEquals(moves(await records(repo, "d")), [
      ["draft", "review", "submit"],
      ["review", "approved", "approve"],
    ]);
    const block = await lifecycleOf(repo, "d");
    assertEquals(block.pendingTransition, undefined);
    await assertAt(repo, "d", "approved");
    await assertRefusalLeavesState(
      repo,
      "d",
      () => run(repo, "d", "submit"),
      "wrong_state",
    );
    ok(await run(repo, "d", "ship"), "ship after the failed drive");
    await assertAt(repo, "d", "shipped");
  });

  Deno.test(`lifecycle journeys (format ${format}): a workflow moves a behavior through a manual approval, and a step run out of order fails with wrong_state in the run record`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "w");
    await writeWorkflow(repo, "release", [
      modelStep("submit", "w", "submit"),
      approvalStep("gate", "submit"),
      modelStep("approve", "w", "approve", "gate"),
      modelStep("ship", "w", "ship", "approve"),
    ]);

    const started = ok(
      await swamp(repo, ["workflow", "run", "release"]),
      "run",
    );
    assertEquals(started.json?.status, "suspended");
    const runId = String(started.json?.id);
    await assertAt(repo, "w", "review");

    ok(
      await swamp(repo, [
        "workflow",
        "approve",
        "release",
        "gate",
        "--run",
        runId,
      ]),
      "approve",
    );
    ok(
      await swamp(repo, ["workflow", "resume", "release", "--run", runId]),
      "resume",
    );
    await assertAt(repo, "w", "shipped");
    assertEquals(moves(await records(repo, "w")), [
      ["draft", "review", "submit"],
      ["review", "approved", "approve"],
      ["approved", "shipped", "ship"],
    ]);

    await create(repo, "x");
    await writeWorkflow(repo, "skip", [modelStep("ship", "x", "ship")]);
    assert(!(await swamp(repo, ["workflow", "run", "skip"])).ok);
    const history = ok(
      await swamp(repo, ["workflow", "history", "get", "skip"]),
      "history get",
    );
    assertEquals(history.json?.status, "failed");
    const jobs = history.json?.jobs as Array<
      { steps: Array<{ name: string; status: string; errorCode?: string }> }
    >;
    const step = jobs[0].steps.find((s) => s.name === "ship");
    assertEquals([step?.status, step?.errorCode], ["failed", "wrong_state"]);
    await assertAt(repo, "x", "draft");
  });

  Deno.test(`lifecycle journeys (format ${format}): a run whose transition is lost is refused until behavior lifecycle set repairs it, and the journey continues`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "r");

    assertCliRefused(await run(repo, "r", "lose"), "method_execution_failed");
    const lost = await lifecycleOf(repo, "r");
    assertEquals([lost.state, lost.since], ["draft", null]);
    assertEquals(
      [
        lost.pendingTransition?.method,
        lost.pendingTransition?.from,
        lost.pendingTransition?.to,
      ],
      ["lose", "draft", "review"],
    );

    await assertRefusalLeavesState(
      repo,
      "r",
      () => run(repo, "r", "submit"),
      "lifecycle_transition_lost",
    );
    assertEquals(
      (await lifecycleOf(repo, "r")).pendingTransition?.method,
      "lose",
    );

    const set = ok(
      await swamp(repo, ["model", "lifecycle", "set", "r", "review"]),
      "lifecycle set",
    );
    assertEquals([set.json?.state, set.json?.previousState], [
      "review",
      "draft",
    ]);
    assertEquals((await lifecycleOf(repo, "r")).pendingTransition, undefined);
    await assertAt(repo, "r", "review");

    ok(await run(repo, "r", "approve"), "approve after the repair");
    ok(await run(repo, "r", "ship"), "ship after the repair");
    await assertAt(repo, "r", "shipped");
    assertEquals(moves(await records(repo, "r")), [
      ["draft", "review", null],
      ["review", "approved", "approve"],
      ["approved", "shipped", "ship"],
    ]);
  });
}

Deno.test("lifecycle journeys: an adopter sees a read-only method without kind read, and a mutating method with no transition, refused from its state, and type describe names both", async () => {
  const format: DatastoreFormat = 3;
  await using repo = await openJourneyRepo(format);
  await create(repo, "ad", true);

  for (const method of ["summarize", "touch"]) {
    await assertRefusalLeavesState(
      repo,
      "ad",
      () => run(repo, "ad", method),
      "wrong_state",
    );
  }
  const adopter = await lifecycleOf(repo, "ad");
  assertEquals([adopter.state, allowed(adopter)], ["open", [[
    "finish",
    ["closed"],
  ]]]);

  const described = await collect(
    typeDescribe(
      createLibSwampContext(),
      createTypeDescribeDeps(),
      repo.adopterType,
    ),
  );
  const completed = described.find((e) => e.kind === "completed");
  assert(completed?.kind === "completed", JSON.stringify(described));
  if (completed.data.lifecycle && "error" in completed.data.lifecycle) {
    throw new Error(completed.data.lifecycle.error);
  }
  assertEquals(
    [...(completed.data.lifecycle?.methodsWithoutTransition ?? [])].sort(),
    ["summarize", "touch"],
  );
});

function modelStep(
  name: string,
  behavior: string,
  method: string,
  after?: string,
): string {
  return [
    `      - name: ${name}`,
    ...dependsOn(after),
    "        task:",
    "          type: model_method",
    `          modelIdOrName: ${behavior}`,
    `          methodName: ${method}`,
  ].join("\n");
}

function approvalStep(name: string, after: string): string {
  return [
    `      - name: ${name}`,
    ...dependsOn(after),
    "        task:",
    "          type: manual_approval",
    "          prompt: ship it?",
  ].join("\n");
}

function dependsOn(after: string | undefined): string[] {
  if (!after) return [];
  return [
    "        dependsOn:",
    `          - step: ${after}`,
    "            condition:",
    "              type: succeeded",
  ];
}

interface SearchedOutput {
  id: string;
  modelName?: string;
  methodName: string;
  status: string;
  errorCode?: string;
}

async function outputsOf(
  repo: JourneyRepo,
  name: string,
): Promise<SearchedOutput[]> {
  const found = ok(
    await swamp(repo, ["model", "output", "search", name]),
    "output search",
  );
  return (found.json?.results as SearchedOutput[]).filter((o) =>
    o.modelName === name
  );
}

for (const format of FORMATS) {
  Deno.test(`lifecycle journeys (format ${format}): a refused run's stored output carries the refusal's code in output search and output get; a failed method body carries none`, async () => {
    await using repo = await openJourneyRepo(format);
    await create(repo, "o");
    ok(await run(repo, "o", "submit"), "submit");
    assertCliRefused(await run(repo, "o", "submit"), "wrong_state");
    assertCliRefused(
      await run(repo, "o", "drive", ["failShip=true"]),
      "wrong_state",
    );

    const refused = (await outputsOf(repo, "o")).filter((o) =>
      o.status === "failed"
    );
    assert(refused.length >= 1, "a refused run stores a failed output");
    for (const output of refused) {
      assertEquals(output.errorCode, "wrong_state", output.methodName);
      const got = ok(
        await swamp(repo, ["model", "output", "get", output.id]),
        "output get",
      );
      assertEquals(
        (got.json?.error as { code?: string } | undefined)?.code,
        "wrong_state",
      );
    }

    await create(repo, "p");
    assertCliRefused(
      await run(repo, "p", "drive", ["failShip=true"]),
      "method_execution_failed",
    );
    const thrown = (await outputsOf(repo, "p")).filter((o) =>
      o.status === "failed" && o.methodName === "drive"
    );
    assert(thrown.length >= 1, "the failed drive stores a failed output");
    for (const output of thrown) {
      assertEquals(output.errorCode, undefined);
    }
  });
}
