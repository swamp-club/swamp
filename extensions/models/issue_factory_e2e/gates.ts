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
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import type { FakeIssue } from "../_lib/fake_swamp_club_test_helper.ts";
import {
  type Answer,
  type Factory,
  heldToTheFakeLab,
  type Input,
  other,
  Repo,
  several,
  type Today,
  type Trouble,
} from "./harness.ts";

type Step = [method: string, input: Input, expected: "ok" | "refused"];

/** Stand for the number of the issue the steps run on, and the one beside it. */
const SELF = -1;
const OTHER = -2;
/** Not a step: the Lab's issue changes, as it can when somebody edits it. */
const lab = (issue: number, change: Partial<FakeIssue>): Step => [
  "lab",
  { issue, change },
  "ok",
];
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
/** The fake gh has: 1 merged, 2 with a failed check, 3 held, 4 open. */
const pull = (n: number) => ({
  url: `https://github.com/swamp-club/swamp/pull/${n}`,
});
const url = pull(1);
const outcome = {
  originalProblem: "p",
  deliveredOutcome: "d",
  outcomeMet: true,
};

const withOther = {
  ...outcome,
  linkedOutcomes: [{
    issueNumber: OTHER,
    deliveredOutcome: "also",
    outcomeMet: false,
  }],
};
const resolution = {
  resolutions: [{ findingId: "ADV-1", resolutionNote: "done" }],
};
const because = { justifications: [{ order: 1, justification: "because" }] };
const failed = (commit: string) => ({
  workflowRunId: "r",
  ...at(commit),
  failureReason: "f",
});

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
    no("link_issue", { issueNumber: 99999 }),
    lab(OTHER, { status: "closed" }),
    ok("link_issue", { issueNumber: OTHER, reason: "same cause" }),
    ok("link_issue", { issueNumber: OTHER }),
    no("link_issue", { issueNumber: OTHER, relationship: "duplicate_of" }),
    no("unlink_issue", { issueNumber: 99999, reason: "r" }),
    no("mark_duplicate", { of: SELF, reason: "r" }),
    no("mark_duplicate", { of: OTHER, reason: "r" }),
    ok("triage", triage),
    no("triage", triage),
    ok("unlink_issue", { issueNumber: OTHER, reason: "r" }),
    ok("link_issue", { issueNumber: OTHER, relationship: "duplicate_of" }),
    ok("plan", plan()),
    ok("unlink_issue", { issueNumber: OTHER, reason: "r" }),
  ],
  "a security issue is carried only with another": [
    ok("start"),
    lab(OTHER, { type: "security" }),
    no("link_issue", { issueNumber: OTHER }),
    lab(OTHER, { type: "bug" }),
    ok("link_issue", { issueNumber: OTHER }),
    no("triage", { ...triage, type: "security" }),
    ok("triage", {
      ...triage,
      type: "bug",
      isRegression: true,
      regressionIntroducedIn: "1",
      regressionEvidence: "e",
      regressionCounterEvidence: "c",
      regressionVerdict: "downgraded",
      regressionVerdictReasoning: "r",
    }),
  ],
  "a duplicate of a shipped issue": [
    ok("start"),
    no("mark_duplicate", { of: 99999, reason: "r" }),
    no("mark_duplicate", { of: OTHER, reason: "r" }),
    lab(OTHER, { status: "closed" }),
    no("mark_duplicate", { of: OTHER, reason: "r" }),
    lab(OTHER, { status: "shipped", githubPrUrl: "not an address" }),
    ok("mark_duplicate", { of: OTHER, reason: "r", prUrl: url.url }),
    ok("notify"),
    ok("summarize", outcome),
  ],
  "an issue of the team, closed without a pull request": [
    ok("start"),
    lab(SELF, { authorUsername: "team", authorId: "user-team" }),
    ok("fast_forward", { summary: "D", steps: [], testingStrategy: "t" }),
    ok("verify", at("c1")),
    ok("verification_passed", checks("c1")),
    ok("code_conformance_review", code()),
    ok("complete"),
    ok("notify"),
    ok("summarize", { ...outcome, outcomeMet: false }),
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
  "a watch that ends in a merge, with another issue": [
    ok("start"),
    ok("link_issue", { issueNumber: OTHER }),
    ...reviewed.slice(1),
    no("watch_pr", { ...withOther, timeoutMinutes: 0.001 }),
    ok("link_pr", pull(4)),
    no("watch_pr", { ...outcome, timeoutMinutes: 0.001 }),
    ok("watch_pr", { ...withOther, timeoutMinutes: 0.001 }),
    ok("link_pr", pull(3)),
    ok("watch_pr", withOther),
    ok("link_pr", pull(2)),
    ok("watch_pr", withOther),
    ok("link_pr", { url: "https://example.com/1" }),
    no("watch_pr", withOther),
    ok("link_pr", url),
    ok("watch_pr", withOther),
  ],
  "thanks for two authors": [
    ok("start"),
    ok("link_issue", { issueNumber: OTHER }),
    ...reviewed.slice(1),
    ok("link_pr", url),
    ok("pr_merged", { mergedAt: "2027-01-01T00:00:00Z" }),
    ok("notify", { message: "Thank you", force: true }),
    no("summarize", outcome),
    ok("summarize", withOther),
  ],
};

interface Difference {
  step: string;
  expected: string;
  today: string;
  factory: string;
}

/** Puts the real numbers in, and the issue in the attestation. */
function numbered(given: Input, number: number): Input {
  const text = JSON.stringify(given)
    .replaceAll(/(?<=:)-1(?=[,}])/g, String(number))
    .replaceAll(/(?<=:)-2(?=[,}])/g, String(other(number)))
    .replaceAll('\\"branch\\":\\"b\\"', `\\"branch\\":\\"${number}\\"`);
  return JSON.parse(text);
}

/** What a step stores that is new here, on both sides. */
const stored: Record<string, [today: string, factory: string]> = {
  start: ["context-main", "swampContext"],
  watch_pr: ["prWatch-main", "swampPrWatch"],
  link_issue: ["linkedIssues-main", "swampLinkedIssues"],
  unlink_issue: ["linkedIssues-main", "swampLinkedIssues"],
  mark_duplicate: ["duplicate-main", "swampDuplicate"],
};
const withoutTimes = (data: Input | null) =>
  JSON.stringify(data, Object.keys(flat(data)).toSorted())
    .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME");
function flat(value: unknown, found: Input = {}): Input {
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      found[key] = true;
      flat(inner, found);
    }
  }
  return found;
}
/** The kit counts plan versions on after a restart, and today's begins again. */
const withoutVersions = (call: string) =>
  call.replaceAll(/\bv\d+\b/g, "v").replaceAll(/ersion":\d+/g, 'ersion":0');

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
  const restarted = steps.filter(([method]) => method === "start").length > 1;
  for (const [i, [method, given, expected]] of steps.entries()) {
    const found = await differenceIn(
      today,
      factory,
      [method, numbered(given, number), expected],
      restarted,
    );
    // Past the first difference the two sides are in different places.
    if (found) return { step: `${i + 1}. ${method}`, expected, ...found };
  }
}

async function differenceIn(
  today: Today,
  factory: Factory,
  [method, input, expected]: Step,
  restarted = false,
): Promise<{ today: string; factory: string } | undefined> {
  if (method === "lab") {
    const { issue, change } = input as { issue: number; change: Input };
    for (const side of [today, factory]) side.inLab(issue, change);
    return;
  }
  const [there, here] = await Promise.all([
    today.step(method, input),
    factory.step(method, input),
  ]);
  const wanted = expected === "ok";
  if (there.ok !== wanted || here.ok !== wanted || there.phase !== here.phase) {
    return { today: told(there), factory: told(here) };
  }
  const calls = [today, factory].map((side) =>
    side.newCalls().map((c) => restarted ? withoutVersions(c) : c)
  );
  const at = calls[0].findIndex((call, i) => call !== calls[1][i]);
  if (at >= 0 || calls[0].length !== calls[1].length) {
    const first = at >= 0 ? at : calls[0].length;
    return {
      today: `call ${first + 1}: ${calls[0][first]}`,
      factory: `call ${first + 1}: ${calls[1][first]}`,
    };
  }
  if (method in stored) {
    const [old, own] = (await Promise.all([
      today.data(stored[method][0]),
      factory.data(stored[method][1]),
    ])).map(withoutTimes);
    if (old !== own) return { today: old, factory: own };
  }
}
const told = ({ ok, phase, error }: Answer) => `${ok} ${phase} ${error ?? ""}`;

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

const otherPlan = { body: "Other", steps: [{ id: "s", text: "x" }] };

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
    write: (factory) => factory.direct("plan", "write", otherPlan),
    shut: no("implement"),
  },
  "another plan, which the conformance review is then about": {
    before: [...verifying, ok("verification_passed", checks("c1"))],
    write: async (factory) => {
      await factory.direct("plan", "write", otherPlan);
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
    write: (factory) => factory.direct("plan", "write", otherPlan),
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

/** Where each step that fills a ledger leads, and must not when the Lab refused it. */
const opensGate: Record<string, string> = {
  adversarial_review: "approve",
  resolve_findings: "approve",
  code_conformance_review: "link_pr",
  justify_deviations: "link_pr",
};

/** Every step that talks to the Lab, so that it can go wrong in each. */
const inTrouble: Record<string, Step[]> = {
  "from start to done": [
    ok("start"),
    ok("link_issue", { issueNumber: OTHER }),
    ok("triage", triage),
    ok("plan", plan()),
    ok("iterate", { ...plan("Second"), feedback: "f" }),
    ok("adversarial_review", finding("high")),
    ok("resolve_findings", resolution),
    ok("approve"),
    ok("implement"),
    ok("verify", at("c1")),
    ok("verification_failed", failed("c1")),
    ok("verify", at("c1")),
    ok("verification_passed", checks("c1")),
    ok("code_conformance_review", code("deviated")),
    ok("justify_deviations", because),
    ok("post_attestation", attestation("c1")),
    ok("link_pr", url),
    ok("pr_failed", { reason: "ci" }),
    ok("link_pr", url),
    ok("pr_merged"),
    ok("skip_notify"),
    ok("summarize", withOther),
  ],
  "without a pull request": [
    ok("start"),
    ok("fast_forward", { summary: "D", steps: [], testingStrategy: "t" }),
    ok("link_issue", { issueNumber: OTHER }),
    ok("unlink_issue", { issueNumber: OTHER, reason: "r" }),
    ok("verify", at("c1")),
    ok("verification_passed", checks("c1")),
    ok("code_conformance_review", code()),
    ok("complete"),
  ],
  "a duplicate": [
    ok("start"),
    lab(OTHER, { status: "shipped", githubPrUrl: url.url }),
    ok("mark_duplicate", { of: OTHER, reason: "r" }),
  ],
};

/** Each step runs in trouble first. What fails then must leave nothing, and run again. */
async function troubled(repo: Repo, trouble: Trouble, steps: Step[]) {
  const number = repo.next();
  const factory = await repo.factory(number);
  const today = await repo.today(number);
  const ledgers = () =>
    Promise.all([
      factory.ledger("plan"),
      factory.ledger("findings"),
      factory.data("subject-plan"),
      factory.data("subject-conformance"),
    ]);
  let refused = 0;
  for (const [method, given, expected] of steps) {
    const step: Step = [method, numbered(given, number), expected];
    const where = `${trouble}: ${method}`;
    // Today's fast_forward cannot run again once its entry was refused.
    if (
      method === "lab" || (method === "fast_forward" && trouble === "entries")
    ) {
      assertEquals(await differenceIn(today, factory, step), undefined, where);
      continue;
    }
    const before = await ledgers();
    const [there, here] = await Promise.all(
      [today, factory].map((side) =>
        side.during(trouble, () => side.step(method, step[1]))
      ),
    );
    assertEquals([here.ok, here.phase], [there.ok, there.phase], where);
    assertEquals(factory.newCalls(), today.newCalls(), where);
    if (here.ok) continue;
    refused++;
    assertEquals(await ledgers(), before, where);
    if (method in opensGate) {
      const gate = opensGate[method];
      const input = gate === "link_pr" ? url : {};
      assertEquals((await factory.step(gate, input)).ok, false, where);
    }
    assertEquals(await differenceIn(today, factory, step), undefined, where);
  }
  assert(refused > 0, `${trouble} refuses something`);
}

Deno.test("issue factory: a step whose entry the Lab refuses leaves nothing, and runs again", async () => {
  await using repo = await Repo.create(withoutWait);
  await several(
    Object.values(inTrouble),
    (steps) => troubled(repo, "entries", steps),
  );
  const factory = await repo.factory();
  await walk(factory, planned.slice(0, 1));
  const again = ok("fast_forward", {
    summary: "D",
    steps: [],
    testingStrategy: "t",
  });
  const first = await factory.during(
    "entries",
    () => factory.step(again[0], again[1]),
  );
  assertEquals([first.ok, first.phase], [false, "triaging"]);
  await walk(factory, [again]);
});

Deno.test("issue factory: a step whose change the Lab refuses leaves nothing, and runs again", async () => {
  await using repo = await Repo.create(withoutWait);
  await several(
    Object.values(inTrouble),
    (steps) => troubled(repo, "changes", steps),
  );
});

Deno.test("issue factory: both sides do the same while the Lab is down", async () => {
  await using repo = await Repo.create(withoutWait);
  await troubled(repo, "down", inTrouble["from start to done"]);
});

Deno.test("issue factory: the skill's own commands take a checkout without the kit to triage", async () => {
  const skill = await Deno.readTextFile(
    new URL(
      "../../../.claude/skills/issue-lifecycle/SKILL.md",
      import.meta.url,
    ),
  );
  const [, query] = /^swamp data query '([^']+)'/m.exec(skill)!;
  const [, install] = /^swamp (extension install)$/m.exec(skill)!;
  await using repo = await Repo.create(undefined, { kit: false });
  const factory = await repo.factory();
  const pins = `${repo.dir}/extensions/models/upstream_extensions.json`;
  const pinned = await Deno.readTextFile(pins);
  const versions = Object.entries(
    JSON.parse(pinned) as Record<string, { version: string }>,
  );
  const manifest = (name: string) =>
    `${repo.dir}/.swamp/pulled-extensions/${name}/manifest.yaml`;
  const installs = async () => {
    const { success, text } = await repo.swamp(install.split(" "));
    assert(success, text);
    for (const [name, { version }] of versions) {
      const found = await Deno.readTextFile(manifest(name));
      assertStringIncludes(found, version, name);
    }
    assertEquals(await Deno.readTextFile(pins), pinned);
  };

  const { stdout } = await repo.swamp([
    "data",
    "query",
    query.replace("<N>", String(factory.number)),
    "--json",
  ]);
  assertEquals(JSON.parse(stdout).results, []);
  await installs();
  await walk(factory, [ok("start"), ok("triage", triage)]);

  // An older kit is still there after the pinned version changed.
  const older = manifest("@swamp/factory/plan");
  await Deno.chmod(older, 0o644);
  await Deno.writeTextFile(
    older,
    (await Deno.readTextFile(older)).replace(
      /^version: .*$/m,
      'version: "2026.12.30.1"',
    ),
  );
  const old = await repo.run(factory.name, "show");
  assert(old.success, old.text);
  assertStringIncludes(old.text, "do not match the lockfile version");
  await walk(factory, [ok("plan", plan())]);
  await installs();
  const { text } = await repo.run(factory.name, "show");
  assert(!text.includes("do not match the lockfile version"), text);
});

Deno.test("issue factory: the harness stops at any new way to the real Lab", () => {
  const ways = [
    "const key = Deno.env.get('SWAMP_API_KEY');",
    "const key = Deno.env.get(name);",
    "const all = Deno.env.toObject();",
    'const all = Deno["env"];',
    "const { env } = Deno;",
    "import { homedir } from 'node:os';",
    "const file = `${dir}/auth.json`;",
    "const LAB = 'https://swamp-club.com';",
    "const LAB = `https://swamp-club.com/api`;",
    "await globalThis.fetch(url);",
  ];
  for (const file of ["_lib/new_file.ts", "issue_factory_methods.ts"]) {
    for (const way of ways) {
      assertThrows(
        () => heldToTheFakeLab(file, `const a = 1;\n${way}\n`),
        Error,
        "may find the real Lab",
        way,
      );
    }
  }
  assertThrows(
    () => heldToTheFakeLab("_lib/swamp_club.ts", "const moved = true;"),
    Error,
    "no longer has",
  );
});

// Swamp refuses this itself. The process relies on it.
Deno.test("issue factory: an issue is on one of the two lifecycles, never on both", async () => {
  await using repo = await Repo.create();
  const [old, own] = [repo.next(), repo.next()];
  const today = await repo.today(old, `issue-${old}`);
  assertEquals((await today.step("start")).ok, true);
  const late = await repo.factory(old);
  const refused = await late.step("start");
  assertEquals(refused.ok, false);
  assertStringIncludes(
    refused.error ?? "",
    "exists with type '@swamp/issue-lifecycle'",
  );
  assertEquals(late.newCalls(), []);
  assertEquals((await today.step("triage", triage)).ok, true);

  await walk(await repo.factory(own), [ok("start")]);
  await assertRejects(
    () => repo.today(own, `issue-${own}`),
    Error,
    "already exists",
  );
});

Deno.test("issue factory: notify fails on a refused entry only while nobody was thanked", async () => {
  await using repo = await Repo.create(withoutWait);
  const team = { authorUsername: "team", authorId: "user-team" };
  const unknown = { authorUsername: undefined, authorId: undefined };
  const cases: {
    author?: Partial<FakeIssue>;
    linked?: true;
    thanked: number[];
  }[] = [
    { thanked: [SELF] },
    { author: team, thanked: [] },
    { author: unknown, thanked: [] },
    { author: team, linked: true, thanked: [OTHER] },
  ];
  await several(cases, async ({ author, linked, thanked }) => {
    const factory = await repo.factory();
    const { number } = factory;
    if (author) factory.inLab(number, author);
    const link = ok("link_issue", { issueNumber: other(number) });
    await walk(factory, [
      reviewed[0],
      ...(linked ? [link] : []),
      ...reviewed.slice(1),
      ok("complete"),
    ]);
    const thanks = () =>
      factory.lab.lab.ripples.map(({ issue }) => issue)
        .filter((issue) => [number, other(number)].includes(issue));
    const wanted = thanked.map((n) => n === SELF ? number : other(number));
    const { ok: went, phase } = await factory.during(
      "entries",
      () => factory.step("notify"),
    );
    assertEquals(
      [went, phase, thanks()],
      wanted.length > 0
        ? [true, "summarizing", wanted]
        : [false, "notify", wanted],
    );
    if (!went) await walk(factory, [ok("notify")]);
    assertEquals(thanks(), wanted);
  });
});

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
