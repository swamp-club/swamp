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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { type Factory, type Input, OTHER, Repo, several } from "./harness.ts";

type Step = [method: string, input: Input, expected: "ok" | "refused"];

/** Stands for the number of the issue the steps run on. */
const SELF = -1;
const triage = { type: "feature", confidence: "high", reasoning: "r" };
const plan = (summary = "First plan"): Input => ({
  summary,
  dddAnalysis: "d",
  steps: [{ order: 1, description: "Do it", files: ["a.ts"] }],
  testingStrategy: "t",
  potentialChallenges: [],
});
const finding = (severity: string) => ({
  findings: [{ id: "ADV-1", severity, category: "risk", description: "Gap" }],
});
const clean = { findings: [] };
const at = (commit: string) => ({ commit, branch: "b" });
const checks = (commit: string, status = "succeeded") => ({
  workflowRunId: "r",
  ...at(commit),
  steps: [{ job: "j", step: "s", model: "m", method: "execute", status }],
});
const code = (status = "implemented", justification?: string) => ({
  steps: [{ order: 1, status, description: "Seen", justification }],
});
const attestation = (commit: string) => ({
  attestation: JSON.stringify({
    version: "1",
    type: "verification-attestation",
    subject: at(commit),
    environment: {},
    configIntegrity: {},
    steps: [],
    gate: {
      allPassed: true,
      stepsCompleted: 1,
      stepsTotal: 1,
      stepsSkipped: 0,
    },
    timing: {},
  }),
});
const url = { url: "https://github.com/swamp-club/swamp/pull/1" };
const outcome = {
  originalProblem: "p",
  deliveredOutcome: "d",
  outcomeMet: true,
};

const ok = (method: string, input: Input = {}): Step => [method, input, "ok"];
const no = (method: string, input: Input = {}): Step => [
  method,
  input,
  "refused",
];

const planned = [ok("start"), ok("triage", triage), ok("plan", plan())];
const approved = [...planned, ok("adversarial_review", clean), ok("approve")];
const verifying = [...approved, ok("implement"), ok("verify", at("c1"))];
const reviewed = [
  ...verifying,
  ok("verification_passed", checks("c1")),
  ok("code_conformance_review", code()),
];

const scenarios: Record<string, Step[]> = {
  "the plan gate": [
    no("triage", triage),
    ok("start"),
    no("plan", plan()),
    no("triage", { ...triage, isRegression: true }),
    ok("triage", triage),
    ok("plan", plan()),
    no("plan", plan()),
    no("approve"),
    no("resolve_findings", { resolutions: [] }),
    ok("adversarial_review", finding("critical")),
    no("approve"),
    ok("adversarial_review", finding("high")),
    no("approve"),
    no("implement"),
    ok("resolve_findings", {
      resolutions: [{ findingId: "ADV-9", resolutionNote: "other" }],
    }),
    no("approve"),
    ok("resolve_findings", {
      resolutions: [{ findingId: "ADV-1", resolutionNote: "done" }],
    }),
    ok("approve"),
  ],
  "a revised plan": [
    ok("start"),
    no("review"),
    ...planned.slice(1),
    ok("adversarial_review", finding("high")),
    ok("iterate", { ...plan("Second"), feedback: "f" }),
    ok("review"),
    ok("review", { version: 1 }),
    no("review", { version: 9 }),
    ok("resolve_findings", {
      resolutions: [{ findingId: "ADV-1", resolutionNote: "done" }],
    }),
    no("approve"),
    ok("adversarial_review", finding("medium")),
    ok("approve"),
    ok("iterate", { ...plan("Second"), feedback: "the same plan again" }),
    no("approve"),
    ok("adversarial_review", clean),
    ok("approve"),
    ok("implement"),
  ],
  "the pull request gate": [
    ...verifying,
    no("link_pr", url),
    no("complete"),
    no("code_conformance_review", code()),
    no("verification_passed", checks("c2")),
    ok("verification_passed", checks("c1", "failed")),
    no("code_conformance_review", code()),
    ok("verification_passed", checks("c1")),
    no("link_pr", url),
    no("justify_deviations", { justifications: [] }),
    ok("code_conformance_review", code("deviated")),
    no("post_attestation", attestation("c1")),
    no("link_pr", url),
    no("complete"),
    ok("justify_deviations", {
      justifications: [{ order: 1, justification: "because" }],
    }),
    no("post_attestation", { attestation: "{" }),
    no("post_attestation", attestation("c2")),
    ok("post_attestation", attestation("c1")),
    ok("link_pr", url),
    ok("link_pr", url),
  ],
  "another commit needs its own review": [
    ...reviewed,
    ok("verification_failed", {
      workflowRunId: "r",
      ...at("c1"),
      failureReason: "f",
    }),
    ok("verify", at("c2")),
    no("link_pr", url),
    ok("verification_passed", checks("c2")),
    no("link_pr", url),
    no("complete"),
    ok("code_conformance_review", code("deviated", "because")),
    ok("link_pr", url),
  ],
  "the wait after link_pr": [
    ...reviewed,
    ok("link_pr", url),
    no("pr_merged"),
    no("pr_failed", { reason: "ci" }),
  ],
  "an issue closed without a pull request": [
    ...reviewed,
    ok("complete"),
    no("summarize", outcome),
    ok("skip_notify"),
    ok("summarize", outcome),
    no("start"),
  ],
  "work that is already done": [
    ok("start"),
    ok("fast_forward", {
      summary: "Done",
      steps: [],
      testingStrategy: "t",
    }),
    ok("verify", at("c1")),
    no("link_pr", url),
    ok("verification_passed", checks("c1")),
    ok("code_conformance_review", code()),
    ok("link_pr", url),
  ],
  "a restart with a plan that is reviewed": [
    ...planned,
    ok("adversarial_review", finding("high")),
    ok("start"),
    no("approve"),
    ok("triage", triage),
    ok("plan", plan()),
    ok("adversarial_review", clean),
    ok("approve"),
    ok("implement"),
  ],
  "linked issues": [
    ok("start"),
    no("link_issue", { issueNumber: SELF }),
    ok("link_issue", { issueNumber: OTHER }),
    no("link_issue", { issueNumber: OTHER, relationship: "duplicate_of" }),
    no("unlink_issue", { issueNumber: 3, reason: "r" }),
    no("mark_duplicate", { of: SELF, reason: "r" }),
    no("mark_duplicate", { of: OTHER, reason: "r" }),
    ok("unlink_issue", { issueNumber: OTHER, reason: "r" }),
  ],
};
/** These need the pull request to be older than the wait for CI. */
const afterTheWait: Record<string, Step[]> = {
  "a failed pull request, then a merged one": [
    ...reviewed,
    ok("link_pr", url),
    ok("pr_failed", { reason: "ci" }),
    no("complete"),
    ok("link_pr", url),
    ok("pr_failed", { reason: "ci" }),
    ok("implement"),
    ok("verify", at("c2")),
    no("link_pr", url),
    ok("verification_passed", checks("c2")),
    ok("code_conformance_review", code()),
    ok("link_pr", url),
    ok("pr_merged"),
    ok("skip_notify"),
    no("summarize", {
      ...outcome,
      linkedOutcomes: [{
        issueNumber: 2,
        deliveredOutcome: "d",
        outcomeMet: true,
      }],
    }),
    ok("summarize", outcome),
  ],
};

interface Difference {
  step: string;
  expected: string;
  today: string;
  factory: string;
}

/** Runs the steps on both sides, and says where either is not as expected. */
async function difference(
  repo: Repo,
  steps: Step[],
): Promise<Difference | undefined> {
  const number = repo.next();
  const [factory, today] = await Promise.all([
    repo.factory(number),
    repo.today(number),
  ]);
  for (const [i, [method, given, expected]] of steps.entries()) {
    const input = Object.fromEntries(
      Object.entries(given).map(([k, v]) => [k, v === SELF ? number : v]),
    );
    const [there, here] = await Promise.all([
      today.step(method, input),
      factory.step(method, input),
    ]);
    const wanted = expected === "ok";
    // Past the first difference the two sides are in different places.
    if (
      there.ok !== wanted || here.ok !== wanted || there.phase !== here.phase
    ) {
      return {
        step: `${i + 1}. ${method}`,
        expected,
        today: `${there.ok} ${there.phase} ${there.error ?? ""}`,
        factory: `${here.ok} ${here.phase} ${here.error ?? ""}`,
      };
    }
  }
}

/** The scenarios where the two sides differ, each with its first difference. */
async function differing(repo: Repo, all: Record<string, Step[]>) {
  const names = Object.keys(all);
  const found = await several(names, (name) => difference(repo, all[name]));
  return names.flatMap((name, i) => found[i] ? [{ name, ...found[i] }] : []);
}

const withoutWait = (path: string, source: string) =>
  path === "_lib/schemas.ts"
    ? edit(source, "PR_COOLDOWN_MS = 3 * 60 * 1000", "PR_COOLDOWN_MS = 0")
    : source;

function edit(source: string, from: string, to: string): string {
  assertEquals(source.split(from).length, 2, `"${from}" is there once`);
  return source.replace(from, () => to);
}

Deno.test("issue factory: both sides allow and refuse the same steps", async () => {
  await using repo = await Repo.create();
  assertEquals(await differing(repo, scenarios), []);
});

Deno.test("issue factory: both sides do the same once the wait is over", async () => {
  await using repo = await Repo.create(withoutWait);
  assertEquals(await differing(repo, afterTheWait), []);
});

async function walk(factory: Factory, steps: Step[]): Promise<void> {
  for (const [method, input] of steps) {
    const { ok, error } = await factory.step(method, input);
    assert(ok, `${method}: ${error}`);
  }
}

const other = { body: "Other", steps: [{ id: "s", text: "x" }] };

const review = async (
  factory: Factory,
  kind: "plan" | "conformance",
  findings: unknown[],
) =>
  await factory.direct("findings", "record", {
    subject: await factory.subject(kind),
    verifier: kind === "plan" ? "adversarial" : kind,
    verdict: "pass",
    findings,
  });
const bad = [{ severity: "critical", title: "Gap" }];

/** Something written straight to a ledger, and the step it must not open. */
const direct: Record<
  string,
  { before: Step[]; write: (factory: Factory) => Promise<void>; shut: Step }
> = {
  "a review with an open critical finding": {
    before: [...planned, ok("adversarial_review", clean)],
    write: (factory) => review(factory, "plan", bad),
    shut: no("approve"),
  },
  "a plan that is in no plan ledger": {
    before: planned,
    write: async (factory) => {
      await factory.direct("", "advance", { kind: "plan", digest: "ghost" });
      await review(factory, "plan", []);
    },
    shut: no("approve"),
  },
  "another plan after the approval": {
    before: approved,
    write: (factory) => factory.direct("plan", "write", other),
    shut: no("implement"),
  },
  "another plan, which the conformance review is then about": {
    before: [...verifying, ok("verification_passed", checks("c1"))],
    write: async (factory) => {
      await factory.direct("plan", "write", other);
      await walk(factory, [ok("code_conformance_review", code())]);
    },
    shut: no("link_pr", url),
  },
  "a review with an unjustified deviation": {
    before: reviewed,
    write: (factory) => review(factory, "conformance", bad),
    shut: no("link_pr", url),
  },
  "a review of another commit than the last one recorded by the process": {
    before: [
      ...reviewed,
      ok("verification_failed", {
        workflowRunId: "r",
        ...at("c1"),
        failureReason: "f",
      }),
      ok("verify", at("c2")),
      ok("verification_passed", checks("c2")),
    ],
    write: async (factory) => {
      const plan = (await factory.data("subject-plan"))?.digest;
      await factory.direct("", "advance", {
        kind: "conformance",
        digest: `c2:${plan}`,
      });
      await review(factory, "conformance", []);
      // The gate itself is open now, so only the commit can refuse the next one.
      await walk(factory, [ok("post_attestation", attestation("c2"))]);
    },
    shut: no("post_attestation", attestation("c1")),
  },
  "another plan after the conformance review": {
    before: reviewed,
    write: (factory) => factory.direct("plan", "write", other),
    shut: no("link_pr", url),
  },
};

async function opens(repo: Repo, name: string): Promise<boolean> {
  const { before, write, shut: [method, input] } = direct[name];
  const factory = await repo.factory();
  await walk(factory, before);
  await write(factory);
  return (await factory.step(method, input)).ok;
}

Deno.test("issue factory: what is written straight to a ledger opens no gate", async () => {
  await using repo = await Repo.create();
  const names = Object.keys(direct);
  const opened = await several(names, (name) => opens(repo, name));
  assertEquals(names.filter((_, i) => opened[i]), []);
});

Deno.test("issue factory: after a restart the old review does not count for a new plan", async () => {
  await using repo = await Repo.create();
  const factory = await repo.factory();
  await walk(factory, [
    ...planned,
    ok("adversarial_review", clean),
    ok("start"),
    ok("triage", triage),
    ok("plan", plan("Another")),
  ]);
  assertEquals((await factory.step("approve")).ok, false);
});

Deno.test("issue factory: going back to triage leaves the ledgers and their settings as they are", async () => {
  await using repo = await Repo.create();
  const factory = await repo.factory();
  await walk(factory, [...planned, ok("adversarial_review", clean)]);
  // As a later version of the factory may have done.
  await factory.direct("findings", "repin", {
    settings: {
      requiredVerifiers: { plan: ["adversarial"] },
      blocking: ["critical"],
    },
  });
  const ledgers = () =>
    Promise.all([factory.ledger("plan"), factory.ledger("findings")]);
  const before = await ledgers();
  assert(before.every((ledger) => ledger.length > 0));
  await walk(factory, [ok("start")]);
  assertEquals(await ledgers(), before);
});

/** Stops a method before or after the call to a ledger that STOP_AT names. */
const withStops = (path: string, source: string) =>
  path === "issue_factory_methods.ts"
    ? edit(
      source,
      "  if (!result.ok) throw new Error(result.error.message);",
      `  if (!result.ok) throw new Error(result.error.message);
  if (Deno.env.get("STOP_AT") === "after " + method) throw new Error("stopped");`,
    ).replace(
      "  const result = await context.runModel({",
      `  if (Deno.env.get("STOP_AT") === "before " + method) throw new Error("stopped");
  const result = await context.runModel({`,
    )
    : source;

Deno.test("issue factory: a step that stops leaves no record of its own and the old phase, and runs again", async () => {
  await using repo = await Repo.create(withStops);
  const cases: [Step[], Step, string[], string[]][] = [
    [[], ok("start"), ["open"], ["item-main"]],
    [planned.slice(0, 2), planned[2], ["write"], ["swampPlan"]],
    [planned, ok("iterate", { ...plan("Second"), feedback: "f" }), [
      "write",
    ], ["swampPlan", "swampFeedback"]],
    [planned, ok("adversarial_review", clean), ["record"], [
      "swampAdversarialReview",
    ]],
    [
      [...planned, ok("adversarial_review", finding("high"))],
      ok("resolve_findings", {
        resolutions: [{ findingId: "ADV-1", resolutionNote: "done" }],
      }),
      ["record"],
      ["swampAdversarialReview"],
    ],
    [
      planned.slice(0, 1),
      ok("fast_forward", { summary: "D", steps: [], testingStrategy: "t" }),
      ["write", "record"],
      ["swampClassification", "swampPlan", "swampApproval"],
    ],
    [
      reviewed.slice(0, -1),
      ok("code_conformance_review", code()),
      ["advance", "record"],
      ["swampConformanceReview"],
    ],
    [
      [
        ...reviewed.slice(0, -1),
        ok("code_conformance_review", code("missing")),
      ],
      ok("justify_deviations", {
        justifications: [{ order: 1, justification: "because" }],
      }),
      ["record"],
      ["swampConformanceReview"],
    ],
  ];
  await several(cases, async ([before, [method, input], calls, names]) => {
    const factory = await repo.factory();
    await walk(factory, before);
    const phase = await factory.phase();
    const records = () => Promise.all(names.map((n) => factory.data(n)));
    const old = await records();
    for (const call of calls) {
      for (const when of ["before", "after"]) {
        const stop = `${when} ${call}`;
        const answer = await factory.step(method, input, { STOP_AT: stop });
        assertEquals(answer.ok, false, stop);
        assertStringIncludes(answer.error ?? "", "stopped");
        assertEquals(answer.phase, phase, stop);
        assertEquals(await records(), old, stop);
      }
    }
    await walk(factory, [ok(method, input)]);
  });
});

interface Removal {
  rule: string;
  file: string;
  edit: [from: string, to: string];
  /** The scenario or the direct write that must notice. */
  noticedBy: string;
}
const PROCESS = "issue_factory_process.ts";
const METHODS = "issue_factory_methods.ts";
const removals: Removal[] = [
  {
    rule: "approve needs a clean review",
    file: PROCESS,
    edit: ["when: rules.planReviewed", 'when: "true"'],
    noticedBy: "the plan gate",
  },
  {
    rule: "approve needs a plan from the ledger",
    file: PROCESS,
    edit: ['${current("note-plan-plan")} && ', ""],
    noticedBy: "a plan that is in no plan ledger",
  },
  {
    rule: "implement needs the approved plan",
    file: PROCESS,
    edit: ["when: rules.planApproved", 'when: "true"'],
    noticedBy: "another plan after the approval",
  },
  {
    rule: "a pull request needs the approved plan",
    file: PROCESS,
    edit: ["(${rules.planApproved}) && ", ""],
    noticedBy: "another plan, which the conformance review is then about",
  },
  {
    rule: "a pull request needs a verified commit",
    file: PROCESS,
    edit: ["(${rules.commitVerified}) && ", ""],
    noticedBy: "another commit needs its own review",
  },
  {
    rule: "a pull request needs a justified review",
    file: PROCESS,
    edit: [" && (${rules.codeReviewed})`", "`"],
    noticedBy: "the pull request gate",
  },
  {
    rule: "the attestation is for the commit the ledger's review is about",
    file: METHODS,
    edit: [
      "if (checked.data.subject.commit !== commit) {",
      "if (false) {",
    ],
    noticedBy:
      "a review of another commit than the last one recorded by the process",
  },
  {
    rule: "the merge waits for CI",
    file: METHODS,
    edit: ["elapsed < PR_COOLDOWN_MS", "elapsed < 0"],
    noticedBy: "the wait after link_pr",
  },
  {
    rule: "a regression needs its evidence",
    file: METHODS,
    edit: ["args.isRegression &&\n        !(", "false &&\n        !("],
    noticedBy: "the plan gate",
  },
];

Deno.test("issue factory: a test notices when a rule is gone", async () => {
  const noticed = await several(
    removals,
    async ({ file, edit: [from, to], noticedBy }) => {
      await using repo = await Repo.create((path, source) =>
        path === file ? edit(source, from, to) : source
      );
      if (noticedBy in direct) return await opens(repo, noticedBy);
      const found = await difference(repo, scenarios[noticedBy]);
      return found?.expected === "refused" && found.factory.startsWith("true ");
    },
  );
  assertEquals(removals.filter((_, i) => !noticed[i]).map((r) => r.rule), []);
});
