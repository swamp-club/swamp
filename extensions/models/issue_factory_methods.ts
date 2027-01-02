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

import { z } from "zod";
import { assertGitHubPullUrl } from "./_lib/github_pr.ts";
import { assertLinkedOutcomes } from "./_lib/linked_issues.ts";
import {
  AdversarialReviewSchema,
  AttestationSchema,
  ClassificationSchema,
  CodeConformanceReviewSchema,
  DuplicateSchema,
  FeedbackSchema,
  type LinkedIssueData,
  LinkedIssueSchema,
  LinkedOutcomeSchema,
  LinkRelationship,
  type PlanData,
  PlanSchema,
  PlanStepSchema,
  PR_COOLDOWN_MS,
  PullRequestSchema,
  StepVerificationSchema,
  SummarySchema,
  VerificationResultSchema,
} from "./_lib/schemas.ts";

type Handle = { name: string };
interface Context {
  definition: { name: string };
  logger: { info: (msg: string, props: Record<string, unknown>) => void };
  lifecycle?: { state: string };
  readResource: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  runModel?: (
    options: ({ definition: string } | { modelType: string; name: string }) & {
      method: string;
      arguments?: Record<string, unknown>;
    },
  ) => Promise<{ ok: true } | { ok: false; error: { message: string } }>;
}

// The Lab supplies titles and authors. Nothing here calls it, so those are absent.
const CarriedIssuesSchema = z.object({
  issues: z.array(LinkedIssueSchema.partial({ title: true })),
  updatedAt: z.string(),
});
const MarkedDuplicateSchema = DuplicateSchema.partial({ canonicalTitle: true });
const ReviewedPlanSchema = AdversarialReviewSchema.extend({
  subject: z.string(),
});
const ReviewedCodeSchema = CodeConformanceReviewSchema.extend({
  subject: z.string(),
});

const records = {
  swampClassification: {
    description: "Issue triage classification",
    schema: ClassificationSchema,
  },
  swampPlan: {
    description: "The plan as written, under its version number",
    schema: PlanSchema,
  },
  swampFeedback: {
    description: "Human feedback on a plan, one version per round",
    schema: FeedbackSchema.extend({ allFeedback: z.array(z.string()) }),
  },
  swampAdversarialReview: {
    description: "The latest adversarial review, and the plan it is about",
    schema: ReviewedPlanSchema,
  },
  swampApproval: {
    description: "The digest of the approved plan",
    schema: z.object({ plan: z.string(), at: z.string() }),
  },
  swampCommit: {
    description: "The commit that verify started on",
    schema: z.object({ commit: z.string(), branch: z.string() }),
  },
  swampVerificationResult: {
    description: "The verification checklist and its result",
    schema: VerificationResultSchema,
  },
  swampConformanceReview: {
    description: "The latest code conformance review, and what it is about",
    schema: ReviewedCodeSchema,
  },
  swampPullRequest: {
    description: "The pull request linked last",
    schema: PullRequestSchema,
  },
  swampLinkedIssues: {
    description: "Issues carried with this one",
    schema: CarriedIssuesSchema,
  },
  swampDuplicate: {
    description: "The shipped issue this one duplicates",
    schema: MarkedDuplicateSchema,
  },
  swampSummary: {
    description: "The original problem and the delivered outcome",
    schema: SummarySchema,
  },
};
type RecordName = keyof typeof records;
type Stored<N extends RecordName> = z.infer<typeof records[N]["schema"]>;

const now = () => new Date().toISOString();

async function read<N extends RecordName>(
  context: Context,
  name: N,
  version?: number,
): Promise<Stored<N> | null> {
  const found = await context.readResource(name, version);
  return found ? records[name].schema.parse(found) as Stored<N> : null;
}

const write = <N extends RecordName>(
  context: Context,
  name: N,
  data: Stored<N>,
) => context.writeResource(name, name, data as Record<string, unknown>);

/** With a type, the behavior is created when it is not there yet. */
async function run(
  context: Context,
  behavior: string,
  method: string,
  args: Record<string, unknown>,
  modelType?: string,
): Promise<void> {
  if (!context.runModel) {
    throw new Error(
      `${behavior} cannot be reached from a remote worker. Run this locally.`,
    );
  }
  const result = await context.runModel({
    ...(modelType ? { modelType, name: behavior } : { definition: behavior }),
    method,
    arguments: args,
  });
  if (!result.ok) throw new Error(result.error.message);
}

const SubjectSchema = z.object({ subject: z.string(), digest: z.string() });
async function subjectOf(context: Context, kind: "plan" | "conformance") {
  const found = await context.readResource(`subject-${kind}`);
  if (!found) throw new Error(`The item has no current ${kind}.`);
  return SubjectSchema.parse(found);
}

/** Whether a review is still about what the item has now. The ledger takes no other. */
async function isCurrent(
  context: Context,
  kind: "plan" | "conformance",
  review: { subject: string },
) {
  return (await subjectOf(context, kind)).subject === review.subject;
}

const issueNumberOf = (context: Context) =>
  Number(/^issue-(\d+)$/.exec(context.definition.name)?.[1]);

/** The version is part of the text, so the same plan written again is a new one to review. */
function planDocument(plan: PlanData) {
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
  const body = [
    `Plan version ${plan.version}`,
    plan.summary,
    `## Design\n\n${plan.dddAnalysis}`,
    `## Testing\n\n${plan.testingStrategy}`,
    ...(plan.potentialChallenges.length
      ? [`## Challenges\n\n${list(plan.potentialChallenges)}`]
      : []),
  ].join("\n\n");
  const steps = plan.steps.map((step, i) => ({
    id: `step-${i + 1}`,
    text: [
      `(${step.order}) ${step.description}`,
      ...(step.files.length ? [`Files: ${step.files.join(", ")}`] : []),
      ...(step.risks ? [`Risks: ${step.risks}`] : []),
    ].join("\n"),
  }));
  return {
    body,
    steps: steps.length ? steps : [{ id: "none", text: "No steps" }],
  };
}

async function newPlan(
  context: Context,
  args: Omit<PlanData, "version" | "feedbackIncorporated" | "generatedAt">,
  feedbackIncorporated: string[] = [],
): Promise<{ plan: PlanData; handle: Handle }> {
  const plan: PlanData = {
    version: ((await read(context, "swampPlan"))?.version ?? 0) + 1,
    summary: args.summary,
    dddAnalysis: args.dddAnalysis,
    steps: args.steps,
    testingStrategy: args.testingStrategy,
    potentialChallenges: args.potentialChallenges,
    feedbackIncorporated,
    generatedAt: now(),
  };
  return { plan, handle: await write(context, "swampPlan", plan) };
}

const savePlan = (context: Context, plan: PlanData) =>
  run(context, `${context.definition.name}-plan`, "write", planDocument(plan));

// An empty title is refused by the ledger, and today's model takes one.
const titled = (text: string, fallback: string) =>
  text.split("\n")[0].trim().slice(0, 200) || fallback;

const recordPlanReview = (
  context: Context,
  { subject, findings }: Stored<"swampAdversarialReview">,
) =>
  run(context, `${context.definition.name}-findings`, "record", {
    subject,
    verifier: "adversarial",
    verdict: "pass",
    findings: findings.map((f) => ({
      ...(f.id ? { rule: f.id } : {}),
      severity: f.severity,
      title: titled(f.description, "Finding"),
      detail: f.description,
      tags: [f.category],
      data: {
        resolved: f.resolved,
        ...(f.resolutionNote ? { note: f.resolutionNote } : {}),
      },
    })),
  });

const recordCodeReview = (
  context: Context,
  { subject, steps }: Stored<"swampConformanceReview">,
) =>
  run(context, `${context.definition.name}-findings`, "record", {
    subject,
    verifier: "conformance",
    verdict: "pass",
    findings: steps.filter((s) => s.status !== "implemented").map((s) => ({
      rule: `step-${s.order}`,
      severity: "high",
      title: titled(s.description, s.status),
      detail: s.description,
      tags: [s.status],
      data: {
        resolved: Boolean(s.justification),
        ...(s.justification ? { note: s.justification } : {}),
      },
    })),
  });

const findingsSettings = {
  requiredVerifiers: { plan: ["adversarial"], conformance: ["conformance"] },
  // `resolved` is a mark on the finding, so its severity stays what the review said.
  blocking: [],
  blockWhen:
    'finding.severity in ["critical", "high"] && !("resolved" in finding.data && finding.data.resolved == true)',
};
const planSettings = { requiredSteps: [], approval: "none" };

/** Opens both ledgers and then the item, so a start that stops can run again. */
async function begin(context: Context): Promise<void> {
  const item = context.definition.name;
  for (
    const [ledger, settings] of [
      ["plan", planSettings],
      ["findings", findingsSettings],
    ] as const
  ) {
    await run(
      context,
      `${item}-${ledger}`,
      "open",
      { settings },
      `@swamp/factory/${ledger}`,
    );
  }
  await run(context, item, "open", { title: item });
}

async function verifiedCommit(context: Context): Promise<string> {
  const result = await read(context, "swampVerificationResult");
  if (!result?.allPassed) {
    throw new Error(
      "No passing verification result. Record 'swamp_verification_passed' for the verified commit, or 'swamp_verification_failed' to return to implementing.",
    );
  }
  const started = await read(context, "swampCommit");
  if (started && started.commit !== result.commit) {
    throw new Error(
      `The passing verification result is for ${result.commit}, but verify started on ${started.commit}. Record 'swamp_verification_passed' for ${started.commit}, or 'swamp_verification_failed' to return to implementing.`,
    );
  }
  return result.commit;
}

async function pullRequest(context: Context) {
  const found = await read(context, "swampPullRequest");
  if (!found) throw new Error("No pull request linked. Call link_pr first.");
  return found;
}

/** The pull request, once CI has had its time to run. */
async function settledPullRequest(context: Context) {
  const found = await pullRequest(context);
  const elapsed = Date.now() - Date.parse(found.linkedAt);
  if (elapsed < PR_COOLDOWN_MS) {
    const left = Math.ceil((PR_COOLDOWN_MS - elapsed) / 1000);
    throw new Error(
      `PR was linked ${
        Math.floor(elapsed / 1000)
      }s ago. Wait ${left}s more before checking PR status (3-minute cooldown for CI).`,
    );
  }
  return found;
}

const carriedBy = async (context: Context) =>
  (await read(context, "swampLinkedIssues"))?.issues ?? [];

const assertOutcomes = async (
  context: Context,
  outcomes: { issueNumber: number }[] = [],
) =>
  assertLinkedOutcomes(
    await carriedBy(context) as LinkedIssueData[],
    outcomes,
  );

function method<S extends z.ZodType>(
  description: string,
  schema: S,
  execute: (args: z.infer<S>, context: Context) => Promise<Handle[]>,
  options: { rollbackOnFailure?: true; kind?: "read" } = {
    rollbackOnFailure: true,
  },
) {
  return {
    description,
    ...options,
    arguments: schema,
    execute: async (args: z.infer<S>, context: Context) => ({
      dataHandles: await execute(args, context),
    }),
  };
}

const nothing = z.object({});
const planArguments = z.object({
  summary: z.string(),
  dddAnalysis: z.string(),
  steps: z.array(PlanStepSchema),
  testingStrategy: z.string(),
  potentialChallenges: z.array(z.string()),
});
const outcomeArguments = {
  outcomeMet: z.boolean(),
  linkedOutcomes: z.array(LinkedOutcomeSchema).optional(),
};
const moveOnly = (description: string) =>
  method(description, nothing, () => Promise.resolve([]));

/** What these do outside swamp cannot be taken back, so neither is their record. */
const keepsItsRecord = {};

/** Every method under the name it has today. */
export const methods = {
  start: method(
    "Begin the issue, or go back to triage",
    nothing,
    async (_args, context) => {
      // Once the item is open its ledgers are too, maybe with newer settings.
      if (context.lifecycle?.state === "created") await begin(context);
      return [];
    },
  ),
  review: method(
    "Show a version of the plan, or the current one",
    z.object({ version: z.number().optional() }),
    async ({ version }, context) => {
      const plan = await read(context, "swampPlan", version);
      if (!plan) throw new Error("No plan exists yet. Run 'plan' first.");
      context.logger.info(
        "Plan v{version}:\n{summary}\n\nSteps:\n{steps}\n\nTesting: {testing}",
        {
          version: plan.version,
          summary: plan.summary,
          steps: plan.steps.map((s) => `  ${s.order}. ${s.description}`)
            .join("\n"),
          testing: plan.testingStrategy,
        },
      );
      return [];
    },
    { kind: "read" },
  ),
  triage: method(
    "Record the issue classification",
    ClassificationSchema.omit({ classifiedAt: true }),
    async (args, context) => {
      if (
        args.isRegression &&
        !(args.regressionEvidence && args.regressionCounterEvidence &&
          args.regressionVerdict && args.regressionVerdictReasoning)
      ) {
        throw new Error(
          "Regression classification requires adversarial verification: " +
            "regressionEvidence, regressionCounterEvidence, regressionVerdict, " +
            "and regressionVerdictReasoning are all required when isRegression is true.",
        );
      }
      const downgraded = args.isRegression &&
        args.regressionVerdict === "downgraded";
      return [
        await write(context, "swampClassification", {
          ...args,
          ...(downgraded
            ? { isRegression: false, regressionIntroducedIn: undefined }
            : {}),
          classifiedAt: now(),
        }),
      ];
    },
  ),
  plan: method(
    "Write the first plan",
    planArguments,
    async (args, context) => {
      const { plan, handle } = await newPlan(context, args);
      await savePlan(context, plan);
      return [handle];
    },
  ),
  iterate: method(
    "Revise the plan with feedback",
    planArguments.extend({ feedback: z.string() }),
    async ({ feedback, ...args }, context) => {
      const reviewed = await read(context, "swampPlan");
      const last = await read(context, "swampFeedback");
      const allFeedback = [...(last?.allFeedback ?? []), feedback];
      const feedbackHandle = await write(context, "swampFeedback", {
        round: (last?.round ?? 0) + 1,
        feedback,
        planVersionReviewed: reviewed?.version ?? 0,
        submittedAt: now(),
        allFeedback,
      });
      const { plan, handle } = await newPlan(context, args, allFeedback);
      await savePlan(context, plan);
      return [feedbackHandle, handle];
    },
  ),
  adversarial_review: method(
    "Record the adversarial review of the current plan",
    AdversarialReviewSchema.pick({ findings: true }),
    async ({ findings }, context) => {
      const { subject } = await subjectOf(context, "plan");
      const review = {
        subject,
        planVersion: (await read(context, "swampPlan"))?.version ?? 0,
        findings,
        reviewedAt: now(),
      };
      const handle = await write(context, "swampAdversarialReview", review);
      await recordPlanReview(context, review);
      return [handle];
    },
  ),
  resolve_findings: method(
    "Mark adversarial findings as resolved",
    z.object({
      resolutions: z.array(
        z.object({ findingId: z.string(), resolutionNote: z.string() }),
      ),
    }),
    async ({ resolutions }, context) => {
      const found = await read(context, "swampAdversarialReview");
      if (!found) {
        throw new Error(
          "No adversarial review exists. Run 'swamp_adversarial_review' first.",
        );
      }
      const notes = new Map(
        resolutions.map((r) => [r.findingId, r.resolutionNote]),
      );
      const review = {
        ...found,
        findings: found.findings.map((f) => {
          const resolutionNote = notes.get(f.id);
          return resolutionNote ? { ...f, resolved: true, resolutionNote } : f;
        }),
        reviewedAt: now(),
      };
      const handle = await write(context, "swampAdversarialReview", review);
      if (await isCurrent(context, "plan", review)) {
        await recordPlanReview(context, review);
      }
      return [handle];
    },
  ),
  approve: method(
    "Approve the current plan",
    nothing,
    async (_args, context) => [
      await write(context, "swampApproval", {
        plan: (await subjectOf(context, "plan")).digest,
        at: now(),
      }),
    ],
  ),
  implement: moveOnly("Start the implementation"),
  fast_forward: method(
    "Record work that is already done, and go on to implementing",
    z.object({
      summary: z.string(),
      steps: z.array(PlanStepSchema),
      testingStrategy: z.string(),
    }),
    async (args, context) => {
      const classification = await write(context, "swampClassification", {
        type: "platform",
        confidence: "high",
        reasoning: "Ad-hoc work — retroactive tracking issue created",
        classifiedAt: now(),
      });
      const { plan, handle } = await newPlan(context, {
        ...args,
        dddAnalysis: "Retroactive — work already completed",
        potentialChallenges: [],
      });
      await savePlan(context, plan);
      const { subject, digest } = await subjectOf(context, "plan");
      const review = {
        subject,
        planVersion: plan.version,
        findings: [],
        reviewedAt: now(),
      };
      const handles = [
        classification,
        handle,
        await write(context, "swampAdversarialReview", review),
        await write(context, "swampApproval", { plan: digest, at: now() }),
      ];
      await recordPlanReview(context, review);
      return handles;
    },
  ),
  verify: method(
    "Start the verification of a commit",
    z.object({ commit: z.string(), branch: z.string() }),
    async (args, context) => [await write(context, "swampCommit", args)],
  ),
  verification_passed: method(
    "Record the verification checklist",
    z.object({
      workflowRunId: z.string(),
      commit: z.string(),
      branch: z.string(),
      steps: z.array(
        VerificationResultSchema.shape.steps.element.extend({
          method: z.string().default("execute"),
        }),
      ),
    }),
    async (args, context) => {
      const started = await read(context, "swampCommit");
      if (started && started.commit !== args.commit) {
        throw new Error(
          `verify started on ${started.commit}, not ${args.commit}. Record 'swamp_verification_failed' for ${started.commit}, then 'swamp_verify' the new commit.`,
        );
      }
      const count = (status: string) =>
        args.steps.filter((s) => s.status === status).length;
      return [
        await write(context, "swampVerificationResult", {
          ...args,
          allPassed: count("failed") === 0,
          stepsCompleted: count("succeeded"),
          stepsTotal: args.steps.length,
          stepsSkipped: count("skipped"),
          stepsFailed: count("failed"),
          verifiedAt: now(),
        }),
      ];
    },
  ),
  verification_failed: method(
    "Go back to implementing after a failed verification",
    z.object({
      workflowRunId: z.string(),
      commit: z.string(),
      branch: z.string(),
      failureReason: z.string(),
    }),
    () => Promise.resolve([]),
  ),
  code_conformance_review: method(
    "Record how the verified commit compares with the approved plan",
    z.object({ steps: z.array(StepVerificationSchema) }),
    async ({ steps }, context) => {
      const commit = await verifiedCommit(context);
      const plan = await subjectOf(context, "plan");
      await run(context, context.definition.name, "advance", {
        kind: "conformance",
        digest: `${commit}:${plan.digest}`,
      });
      const review = {
        subject: (await subjectOf(context, "conformance")).subject,
        planVersion: (await read(context, "swampPlan"))?.version ?? 0,
        commit,
        steps,
        reviewedAt: now(),
      };
      const handle = await write(context, "swampConformanceReview", review);
      await recordCodeReview(context, review);
      return [handle];
    },
  ),
  justify_deviations: method(
    "Say why the code differs from the plan",
    z.object({
      justifications: z.array(
        z.object({ order: z.number(), justification: z.string() }),
      ),
    }),
    async ({ justifications }, context) => {
      const found = await read(context, "swampConformanceReview");
      if (!found) {
        throw new Error(
          "No code conformance review exists. Run 'swamp_code_conformance_review' first.",
        );
      }
      const reasons = new Map(
        justifications.map((j) => [j.order, j.justification]),
      );
      const review = {
        ...found,
        steps: found.steps.map((s) => {
          const justification = reasons.get(s.order);
          return justification ? { ...s, justification } : s;
        }),
        reviewedAt: now(),
      };
      const handle = await write(context, "swampConformanceReview", review);
      if (await isCurrent(context, "conformance", review)) {
        await recordCodeReview(context, review);
      }
      return [handle];
    },
  ),
  post_attestation: method(
    "Check the attestation against the reviewed commit. It is not posted",
    z.object({ attestation: z.string().min(1) }),
    async ({ attestation }, context) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(attestation);
      } catch {
        throw new Error("attestation input is not valid JSON");
      }
      const checked = AttestationSchema.safeParse(parsed);
      if (!checked.success) {
        throw new Error(
          `attestation does not match AttestationSchema:\n${
            z.prettifyError(checked.error)
          }`,
        );
      }
      // The gate ties the ledger's review to this commit. The item's own review
      // record can be of an older one when the ledger was written directly.
      const commit = await verifiedCommit(context);
      if (checked.data.subject.commit !== commit) {
        throw new Error(
          `The attestation is for ${checked.data.subject.commit}, but the code conformance review covers ${commit}.`,
        );
      }
      return [];
    },
    keepsItsRecord,
  ),
  link_pr: method(
    "Link the pull request",
    z.object({ url: z.string().min(1) }),
    async ({ url }, context) => [
      await write(context, "swampPullRequest", {
        url,
        attempt: ((await read(context, "swampPullRequest"))?.attempt ?? 0) + 1,
        linkedAt: now(),
      }),
    ],
  ),
  watch_pr: method(
    "Check that the pull request can be watched. GitHub is not asked",
    z.object({
      originalProblem: z.string().min(1),
      deliveredOutcome: z.string().min(1),
      ...outcomeArguments,
      pollIntervalSeconds: z.number().int().min(5).max(600).optional(),
      timeoutMinutes: z.number().positive().max(24 * 60).optional(),
      holdLabels: z.array(z.string().min(1)).optional(),
    }),
    async ({ linkedOutcomes }, context) => {
      assertGitHubPullUrl((await pullRequest(context)).url);
      await assertOutcomes(context, linkedOutcomes);
      return [];
    },
    keepsItsRecord,
  ),
  pr_merged: method(
    "Record that the pull request was merged",
    z.object({ mergedAt: z.string().optional() }),
    async ({ mergedAt }, context) => {
      const { url, attempt, linkedAt } = await settledPullRequest(context);
      return [
        await write(context, "swampPullRequest", {
          url,
          attempt,
          linkedAt,
          mergedAt: mergedAt ?? now(),
        }),
      ];
    },
  ),
  pr_failed: method(
    "Record that the pull request failed",
    z.object({ reason: z.string().min(1) }),
    async ({ reason }, context) => {
      const { url, attempt, linkedAt } = await settledPullRequest(context);
      return [
        await write(context, "swampPullRequest", {
          url,
          attempt,
          linkedAt,
          failedAt: now(),
          failureReason: reason,
        }),
      ];
    },
  ),
  complete: moveOnly("Close out without a pull request"),
  notify: method(
    "Go on to the summary. Nobody is thanked",
    z.object({
      message: z.string().optional(),
      force: z.boolean().optional(),
    }),
    () => Promise.resolve([]),
    keepsItsRecord,
  ),
  skip_notify: moveOnly("Go on to the summary"),
  summarize: method(
    "Record the original problem and the delivered outcome",
    z.object({
      originalProblem: z.string(),
      deliveredOutcome: z.string(),
      ...outcomeArguments,
    }),
    async ({ linkedOutcomes, ...args }, context) => {
      await assertOutcomes(context, linkedOutcomes);
      return [
        await write(context, "swampSummary", {
          ...args,
          ...(linkedOutcomes?.length ? { linkedOutcomes } : {}),
          summarizedAt: now(),
        }),
      ];
    },
  ),
  link_issue: method(
    "Carry another issue with this one. The Lab is not told",
    z.object({
      issueNumber: z.number().int().positive(),
      relationship: LinkRelationship.default("related_to"),
      reason: z.string().optional(),
    }),
    async (args, context) => {
      const primary = issueNumberOf(context);
      if (args.issueNumber === primary) {
        throw new Error(`Issue #${primary} cannot be linked to itself.`);
      }
      const carried = await carriedBy(context);
      const previous = carried.find((i) => i.issueNumber === args.issueNumber);
      if (previous && previous.relationship !== args.relationship) {
        throw new Error(
          `Issue #${args.issueNumber} is already linked as ${previous.relationship}. Unlink it with swamp_unlink_issue before linking it as ${args.relationship}.`,
        );
      }
      return [
        await write(context, "swampLinkedIssues", {
          issues: [
            ...carried.filter((i) => i !== previous),
            { ...args, linkedAt: now() },
          ],
          updatedAt: now(),
        }),
      ];
    },
  ),
  unlink_issue: method(
    "Stop carrying a linked issue. The Lab is not told",
    z.object({
      issueNumber: z.number().int().positive(),
      reason: z.string().min(1),
    }),
    async ({ issueNumber }, context) => {
      const carried = await carriedBy(context);
      const left = carried.filter((i) => i.issueNumber !== issueNumber);
      if (left.length === carried.length) {
        throw new Error(
          `Issue #${issueNumber} is not linked to #${issueNumberOf(context)}.`,
        );
      }
      return [
        await write(context, "swampLinkedIssues", {
          issues: left,
          updatedAt: now(),
        }),
      ];
    },
  ),
  mark_duplicate: method(
    "Ship this issue as a duplicate. Whether the other one shipped is not checked",
    z.object({
      of: z.number().int().positive(),
      reason: z.string().min(1),
      prUrl: z.url({ protocol: /^https?$/ }).optional(),
    }),
    async ({ of, reason, prUrl }, context) => {
      const issueNumber = issueNumberOf(context);
      if (of === issueNumber) {
        throw new Error(
          `Issue #${issueNumber} cannot be a duplicate of itself.`,
        );
      }
      const carried = await carriedBy(context);
      if (carried.length > 0) {
        throw new Error(
          `Issue #${issueNumber} carries linked issue(s) ${
            carried.map((i) => `#${i.issueNumber}`).join(", ")
          }. Unlink them with swamp_unlink_issue first.`,
        );
      }
      return [
        await write(context, "swampDuplicate", {
          canonicalIssueNumber: of,
          ...(prUrl ? { canonicalPrUrl: prUrl } : {}),
          reason,
          markedAt: now(),
        }),
      ];
    },
  ),
};

export const extension = {
  type: "@swamp/factory/item",
  resources: Object.fromEntries(
    Object.entries(records).map(([name, { description, schema }]) => [name, {
      description,
      schema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    }]),
  ),
  methods: [
    Object.fromEntries(
      Object.entries(methods).map((
        [name, definition],
      ) => [`swamp_${name}`, definition]),
    ),
  ],
};
