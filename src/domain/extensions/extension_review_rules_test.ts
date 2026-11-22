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
import { join, SEPARATOR } from "@std/path";
import {
  applicableDimensions,
  buildReviewReportSkeleton,
  checkReviewRules,
  DEFAULT_REVIEW_RULES,
  evaluateReviewReport,
  evaluateReviewRules,
  type ExtensionContentKind,
  type ExtensionReviewReport,
  isBlockingSeverity,
  parseReviewReport,
  REVIEW_VERDICT_VALUES,
  type ReviewDimension,
  reviewReportPath,
  type ReviewRule,
  type ReviewRulesIo,
  type ReviewSource,
} from "./extension_review_rules.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";

function source(overrides: Partial<ReviewSource>): ReviewSource {
  return {
    path: "/ext/models/thing.ts",
    kind: "model",
    content: "",
    isEntryPoint: true,
    hasSiblingTest: true,
    ...overrides,
  };
}

Deno.test("isBlockingSeverity: critical and high block, others do not", () => {
  assertEquals(isBlockingSeverity("critical"), true);
  assertEquals(isBlockingSeverity("high"), true);
  assertEquals(isBlockingSeverity("medium"), false);
  assertEquals(isBlockingSeverity("low"), false);
});

Deno.test("evaluateReviewRules: clean source produces no findings", () => {
  const result = evaluateReviewRules([
    source({
      content: "export const model = z.object({ id: z.string() });",
    }),
  ]);
  assertEquals(result.errors, []);
  assertEquals(result.warnings, []);
  assertEquals(result.passed, true);
});

Deno.test("evaluateReviewRules: partitions critical/high into errors, medium/low into warnings", () => {
  const rules: ReviewRule[] = [
    {
      id: "always-high",
      dimension: "Test",
      severity: "high",
      appliesTo: ["model"],
      detect: () => ["boom"],
    },
    {
      id: "always-low",
      dimension: "Test",
      severity: "low",
      appliesTo: ["model"],
      detect: () => ["meh"],
    },
  ];
  const result = evaluateReviewRules([source({})], rules);
  assertEquals(result.errors.length, 1);
  assertEquals(result.errors[0].ruleId, "always-high");
  assertEquals(result.warnings.length, 1);
  assertEquals(result.warnings[0].ruleId, "always-low");
  assertEquals(result.passed, false);
});

Deno.test("evaluateReviewRules: rule only runs against its declared kinds", () => {
  const rules: ReviewRule[] = [
    {
      id: "vault-only",
      dimension: "Test",
      severity: "low",
      appliesTo: ["vault"],
      detect: () => ["fired"],
    },
  ];
  const onModel = evaluateReviewRules([source({ kind: "model" })], rules);
  assertEquals(onModel.warnings.length, 0);
  const onVault = evaluateReviewRules([source({ kind: "vault" })], rules);
  assertEquals(onVault.warnings.length, 1);
});

Deno.test("schema-strictness: flags empty-object passthrough as a warning, not an error", () => {
  const result = evaluateReviewRules([
    source({ content: "schema: z.object({}).passthrough()," }),
  ]);
  assertEquals(result.errors, []);
  assertEquals(result.warnings.length, 1);
  assertEquals(result.warnings[0].ruleId, "schema-strictness");
  assertEquals(result.passed, true);
});

Deno.test("schema-strictness: does not flag passthrough with declared properties", () => {
  const result = evaluateReviewRules([
    source({
      content: "schema: z.object({ VpcId: z.string() }).passthrough(),",
    }),
  ]);
  assertEquals(result.warnings.length, 0);
});

Deno.test("schema-strictness: ignores commented-out passthrough", () => {
  const result = evaluateReviewRules([
    source({ content: "// schema: z.object({}).passthrough()," }),
  ]);
  assertEquals(result.warnings.length, 0);
});

Deno.test("credentials-sensitive-field: the finding carries the line it fires on and its remediation", () => {
  const result = evaluateReviewRules([
    source({
      content:
        "const S = z.object({\n  name: z.string(),\n  apiKey: z.string(),\n});\n",
    }),
  ]);
  const finding = result.warnings.find((w) =>
    w.ruleId === "credentials-sensitive-field"
  );
  assertEquals(finding?.line, 3);
  assertEquals(typeof finding?.remediation, "string");
});

Deno.test("schema-strictness: the finding carries the line it fires on", () => {
  const result = evaluateReviewRules([
    source({
      content: "const a = 1;\nconst S = z.object({}).passthrough();\n",
    }),
  ]);
  const finding = result.warnings.find((w) => w.ruleId === "schema-strictness");
  assertEquals(finding?.line, 2);
});

Deno.test("credentials-sensitive-field: warns on unmarked secret field", () => {
  const result = evaluateReviewRules([
    source({
      kind: "vault",
      content: "  apiToken: z.string(),",
    }),
  ]);
  assertEquals(result.warnings.length, 1);
  assertEquals(result.warnings[0].ruleId, "credentials-sensitive-field");
});

Deno.test("credentials-sensitive-field: no warning when marked sensitive", () => {
  const result = evaluateReviewRules([
    source({
      kind: "vault",
      content: "  apiToken: z.string().meta({ sensitive: true }),",
    }),
  ]);
  assertEquals(result.warnings.length, 0);
});

Deno.test("credentials-sensitive-field: no warning when .meta({ sensitive: true }) is on a continuation line", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: `  oauthToken: z.string()
    .startsWith("sk-ant", "must start with sk-ant")
    .meta({ sensitive: true })
    .describe("Claude Code OAuth token"),`,
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: warns on multi-line chain without sensitive", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: `  apiKey: z.string()
    .min(1)
    .describe("The API key"),`,
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    1,
  );
});

Deno.test("credentials-sensitive-field: only warns on the unmarked field when mixed", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: `  oauthToken: z.string()
    .meta({ sensitive: true }),
  secretKey: z.string()
    .min(1)
    .describe("not marked"),`,
    }),
  ]);
  const findings = result.warnings.filter((w) =>
    w.ruleId === "credentials-sensitive-field"
  );
  assertEquals(findings.length, 1);
  assert(findings[0].message.includes("secretKey"));
});

Deno.test("credentials-sensitive-field: lookahead stops at closing brace", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: `  password: z.string(),
});
const other = z.object({}).meta({ sensitive: true });`,
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    1,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.number() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  tokens: z.number().nullable(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.boolean() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  hasApiToken: z.boolean(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.literal() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: '  credentialsScope: z.literal("deferred-to-capture"),',
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.enum() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: '  tokenStatus: z.enum(["active", "revoked"]),',
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.array() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  tokenTypes: z.array(z.string()),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for schema/type-alias declaration", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "export const CredentialsSchema = z.object({",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: still warns on z.string() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  apiToken: z.string(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    1,
  );
});

Deno.test("credentials-sensitive-field: no warning for z.coerce.number() token count", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content:
        "        inputTokens: z.coerce.number().int().nonnegative().optional(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: no warning for coerced numeric, date, or boolean types", () => {
  for (const type of ["number", "bigint", "boolean", "date"]) {
    const result = evaluateReviewRules([
      source({
        kind: "model",
        content: `  apiTokenValue: z.coerce.${type}(),`,
      }),
    ]);
    assertEquals(
      result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
        .length,
      0,
      `z.coerce.${type}() should not be flagged`,
    );
  }
});

Deno.test("credentials-sensitive-field: no warning for zod 4 numeric and date types", () => {
  for (
    const type of [
      "int",
      "int32",
      "uint32",
      "int64",
      "uint64",
      "float32",
      "float64",
      "bigint",
      "date",
    ]
  ) {
    const result = evaluateReviewRules([
      source({
        kind: "model",
        content: `  maxTokens: z.${type}(),`,
      }),
    ]);
    assertEquals(
      result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
        .length,
      0,
      `z.${type}() should not be flagged`,
    );
  }
});

Deno.test("credentials-sensitive-field: still warns on z.coerce.string() with sensitive name", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  apiToken: z.coerce.string(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    1,
  );
});

Deno.test("credentials-sensitive-field: still warns when an exempt type follows an identifier ending in z", () => {
  const result = evaluateReviewRules([
    source({
      kind: "model",
      content: "  apiToken: biz.date(),",
    }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "credentials-sensitive-field")
      .length,
    1,
  );
});

Deno.test("testing-completeness: warns when entry point lacks a sibling test", () => {
  const result = evaluateReviewRules([
    source({ isEntryPoint: true, hasSiblingTest: false, content: "" }),
  ]);
  const ids = result.warnings.map((w) => w.ruleId);
  assert(ids.includes("testing-completeness"));
});

Deno.test("testing-completeness: no warning for non-entry-point files", () => {
  const result = evaluateReviewRules([
    source({ isEntryPoint: false, hasSiblingTest: false, content: "" }),
  ]);
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "testing-completeness").length,
    0,
  );
});

Deno.test("checkReviewRules: reads content, computes sibling test, skips test files", async () => {
  const fileContents: Record<string, string> = {
    "/ext/models/thing.ts": "schema: z.object({}).passthrough(),",
    "/ext/models/thing_test.ts": "Deno.test(...)",
  };
  const io: ReviewRulesIo = {
    readTextFile: (path) => Promise.resolve(fileContents[path] ?? ""),
    fileExists: (path) => Promise.resolve(path in fileContents),
  };
  const result = await checkReviewRules(
    {
      files: [
        { path: "/ext/models/thing.ts", kind: "model", isEntryPoint: true },
        {
          path: "/ext/models/thing_test.ts",
          kind: "model",
          isEntryPoint: false,
        },
      ],
    },
    DEFAULT_REVIEW_RULES,
    io,
  );
  const ids = result.warnings.map((w) => w.ruleId);
  assert(ids.includes("schema-strictness"));
  assertEquals(ids.includes("testing-completeness"), false);
});

Deno.test("checkReviewRules: skips non-ts files and unreadable files", async () => {
  const io: ReviewRulesIo = {
    readTextFile: (path) => {
      if (path.endsWith("missing.ts")) return Promise.reject(new Error("nope"));
      return Promise.resolve("");
    },
    fileExists: () => Promise.resolve(false),
  };
  const result = await checkReviewRules(
    {
      files: [
        {
          path: "/ext/reports/report.yaml",
          kind: "report",
          isEntryPoint: true,
        },
        { path: "/ext/models/missing.ts", kind: "model", isEntryPoint: true },
      ],
    },
    DEFAULT_REVIEW_RULES,
    io,
  );
  assertEquals(result.errors, []);
});

Deno.test("checkReviewRules: entry point without sibling test warns", async () => {
  const io: ReviewRulesIo = {
    readTextFile: () => Promise.resolve("export const x = 1;"),
    fileExists: () => Promise.resolve(false),
  };
  const result = await checkReviewRules(
    {
      files: [{ path: "/ext/vaults/v.ts", kind: "vault", isEntryPoint: true }],
    },
    DEFAULT_REVIEW_RULES,
    io,
  );
  const ids = result.warnings.map((w) => w.ruleId);
  assert(ids.includes("testing-completeness"));
});

Deno.test("applicableDimensions: universal always present; type-specific gated by kind", () => {
  const modelOnly = applicableDimensions(["model"]).map((d) => d.id);
  assert(modelOnly.includes("credentials-secrets"));
  assert(modelOnly.includes("published-surface-hygiene"));
  assert(modelOnly.includes("schema-strictness"));
  assertEquals(modelOnly.includes("vault-getname"), false);
  const vaultOnly = applicableDimensions(["vault"]).map((d) => d.id);
  assert(vaultOnly.includes("vault-getname"));
  assert(vaultOnly.includes("published-surface-hygiene"));
  assertEquals(vaultOnly.includes("schema-strictness"), false);
});

Deno.test("reviewReportPath: deterministic and hash-bound", () => {
  const a = reviewReportPath("@acme/thing", "abcdef0123456789aa", "/tmp");
  const b = reviewReportPath("@acme/thing", "abcdef0123456789aa", "/tmp");
  assertEquals(a, b);
  const c = reviewReportPath("@acme/thing", "ffffffffffffffffbb", "/tmp");
  assert(a !== c);
});

Deno.test("reviewReportPath: explicit baseTmpDir takes precedence over env var", () => {
  withMockedEnv(
    { SWAMP_EXTENSION_REVIEW_DIR: join(SEPARATOR, "ci", "reviews") },
    () => {
      const p = reviewReportPath(
        "@acme/thing",
        "abc123",
        join(SEPARATOR, "explicit"),
      );
      const expected = join(SEPARATOR, "explicit", "swamp-extension-review");
      assert(p.startsWith(expected));
    },
  );
});

Deno.test("reviewReportPath: SWAMP_EXTENSION_REVIEW_DIR used when no explicit baseTmpDir", () => {
  const reviewDir = join(SEPARATOR, "ci", "reviews");
  withMockedEnv({ SWAMP_EXTENSION_REVIEW_DIR: reviewDir }, () => {
    const p = reviewReportPath("@acme/thing", "abc123");
    const expected = join(reviewDir, "swamp-extension-review");
    assert(p.startsWith(expected));
  });
});

Deno.test("reviewReportPath: falls back to OS temp when env var is unset", () => {
  const ciDir = join(SEPARATOR, "ci");
  withMockedEnv({ SWAMP_EXTENSION_REVIEW_DIR: undefined }, () => {
    const p = reviewReportPath("@acme/thing", "abc123");
    assert(!p.startsWith(ciDir));
  });
});

Deno.test("parseReviewReport: returns null on non-JSON input", () => {
  assertEquals(parseReviewReport("not json"), null);
});

Deno.test("parseReviewReport: returns errors on valid JSON with invalid shape", () => {
  const result = parseReviewReport('{"extension":"x"}');
  assert(result !== null);
  assert(!result.ok);
  assert(result.errors.length > 0);
});

Deno.test("parseReviewReport: returns errors on invalid verdict values", () => {
  const result = parseReviewReport(
    JSON.stringify({
      extension: "@a/b",
      version: "1",
      reviewedAt: "now",
      dimensions: [{ id: "credentials-secrets", verdict: "fail" }],
    }),
  );
  assert(result !== null);
  assert(!result.ok);
  assert(result.errors.some((e) => e.includes("dimensions.0.verdict")));
});

Deno.test("parseReviewReport: returns report on valid input", () => {
  const result = parseReviewReport(
    JSON.stringify({
      extension: "@a/b",
      version: "1",
      reviewedAt: "now",
      dimensions: [{ id: "credentials-secrets", verdict: "pass" }],
    }),
  );
  assert(result !== null);
  assert(result.ok);
  assertEquals(result.report.extension, "@a/b");
});

function reportCtx(
  report: ExtensionReviewReport | null,
  dims: ReviewDimension[],
  parseErrors?: string[],
) {
  return {
    report,
    reportPath: "/tmp/review.json",
    extensionName: "@a/b",
    extensionVersion: "1",
    applicableDimensions: dims,
    skeleton: buildReviewReportSkeleton("@a/b", "1", dims),
    parseErrors,
  };
}

Deno.test("evaluateReviewReport: missing report is a warning (prompt), never a hard block", () => {
  const findings = evaluateReviewReport(
    reportCtx(null, applicableDimensions(["model"])),
  );
  assertEquals(findings.length, 1);
  assertEquals(findings[0].severity, "medium");
  assertEquals(findings[0].file, "/tmp/review.json");
  assertEquals(findings[0].message.includes("\n"), false);
  assert(!findings[0].message.includes("{"));
  assertEquals(
    findings[0].skeleton,
    buildReviewReportSkeleton("@a/b", "1", applicableDimensions(["model"])),
  );
});

Deno.test("evaluateReviewReport: parse errors surface explicit message with allowed values", () => {
  const parseErrors = [
    "dimensions.0.verdict: Invalid enum value. Expected 'pass' | 'issue' | 'na' | 'pending', received 'fail'",
  ];
  const findings = evaluateReviewReport(
    reportCtx(null, applicableDimensions(["model"]), parseErrors),
  );
  assertEquals(findings.length, 1);
  assertEquals(findings[0].severity, "medium");
  assert(findings[0].message.includes("invalid content"));
  for (const v of REVIEW_VERDICT_VALUES) {
    assert(
      findings[0].message.includes(v),
      `Expected message to include "${v}"`,
    );
  }
  assertEquals(findings[0].skeleton, undefined);
});

Deno.test("evaluateReviewReport: name/version mismatch warns (e.g. manual version bump)", () => {
  const report: ExtensionReviewReport = {
    extension: "@a/b",
    version: "9",
    reviewedAt: "now",
    dimensions: [],
  };
  const findings = evaluateReviewReport(reportCtx(report, []));
  assert(findings.length > 0);
  assertEquals(findings.every((f) => f.severity === "medium"), true);
});

Deno.test("evaluateReviewReport: pending verdicts warn, issue warns, all-pass is clean", () => {
  const dims = applicableDimensions(["vault"]);
  const pendingReport: ExtensionReviewReport = {
    extension: "@a/b",
    version: "1",
    reviewedAt: "now",
    dimensions: dims.map((d, i) => ({
      id: d.id,
      verdict: i === 0 ? ("pending" as const) : ("pass" as const),
    })),
  };
  const pendingFindings = evaluateReviewReport(reportCtx(pendingReport, dims));
  assert(pendingFindings.length > 0);
  assertEquals(pendingFindings.every((f) => f.severity === "medium"), true);

  const passReport: ExtensionReviewReport = {
    extension: "@a/b",
    version: "1",
    reviewedAt: "now",
    dimensions: dims.map((d, i) => ({
      id: d.id,
      verdict: i === 0 ? ("issue" as const) : ("pass" as const),
      note: i === 0 ? "needs work" : undefined,
    })),
  };
  const passFindings = evaluateReviewReport(reportCtx(passReport, dims));
  assertEquals(passFindings.length, 1);
  assertEquals(passFindings[0].severity, "medium");
  assertEquals(passFindings[0].ruleId, "adversarial-review-dimension-issue");
  assert(passFindings[0].ruleId !== "adversarial-review-report");

  const cleanReport: ExtensionReviewReport = {
    extension: "@a/b",
    version: "1",
    reviewedAt: "now",
    dimensions: dims.map((d) => ({ id: d.id, verdict: "pass" as const })),
  };
  assertEquals(evaluateReviewReport(reportCtx(cleanReport, dims)).length, 0);
});

Deno.test("evaluateReviewReport: a completed review with an issue verdict is distinguishable from a missing/stale review", () => {
  const dims = applicableDimensions(["vault"]);
  const report: ExtensionReviewReport = {
    extension: "@a/b",
    version: "1",
    reviewedAt: "now",
    dimensions: dims.map((d, i) => ({
      id: d.id,
      verdict: i === 0 ? ("issue" as const) : ("pass" as const),
      note: i === 0 ? "delete swallows 404" : undefined,
    })),
  };
  const findings = evaluateReviewReport(reportCtx(report, dims));

  assert(findings.every((f) => f.ruleId !== "adversarial-review-report"));
  assertEquals(findings.length, 1);
  assertEquals(findings[0].ruleId, "adversarial-review-dimension-issue");
  assertStringIncludes(findings[0].message, "delete swallows 404");
});

Deno.test("buildReviewReportSkeleton: returns the report object with every dimension pending", () => {
  const dims = applicableDimensions(["model"]);
  const skeleton = buildReviewReportSkeleton("@a/b", "2026.10.07.1", dims);
  assertEquals(skeleton.extension, "@a/b");
  assertEquals(skeleton.version, "2026.10.07.1");
  assertEquals(skeleton.reviewedAt, "<ISO-8601 timestamp>");
  assertEquals(
    skeleton.dimensions,
    dims.map((d) => ({ id: d.id, verdict: "pending", note: "" })),
  );
});

Deno.test("checkReviewRules: validates report when a report request is supplied", async () => {
  const dims = applicableDimensions(["model"]);
  const skeleton = buildReviewReportSkeleton("@a/b", "1", dims);
  const io: ReviewRulesIo = {
    readTextFile: () => Promise.reject(new Error("missing")),
    fileExists: () => Promise.resolve(true),
  };
  const result = await checkReviewRules(
    {
      files: [],
      report: {
        reportPath: "/tmp/review.json",
        extensionName: "@a/b",
        extensionVersion: "1",
        applicableDimensions: dims,
        skeleton,
      },
    },
    DEFAULT_REVIEW_RULES,
    io,
  );
  assertEquals(result.passed, true);
  assert(result.warnings.some((w) => w.ruleId === "adversarial-review-report"));
});

function sensitiveFindings(
  content: string,
  kind: ExtensionContentKind = "model",
) {
  return evaluateReviewRules([source({ kind, content })]).warnings.filter((
    w,
  ) => w.ruleId === "credentials-sensitive-field");
}

Deno.test("credentials-sensitive-field: corpus identifiers that name a reference to a secret do not warn", () => {
  const vectors: Array<[string, string]> = [
    ["secretName (kubernetes ingress.ts)", "  secretName: z.string(),"],
    [
      "TokenReference required (amplifyuibuilder form.ts)",
      "      TokenReference: z.string(),",
    ],
    [
      "TokenReference optional (amplifyuibuilder form.ts)",
      "      TokenReference: z.string().optional(),",
    ],
    [
      "credential_id (digitalocean action_gateway_connection.ts)",
      "      credential_id: z.string().optional(),",
    ],
    [
      "credentialRef (digitalocean action_gateway_mcp_server.ts)",
      "  credentialRef: z.string().optional(),",
    ],
    [
      "oauth_token_url (digitalocean action_gateway_mcp_server.ts)",
      "  oauth_token_url: z.string().optional(),",
    ],
    [
      "s3AccessKeyId (tailscale log_stream.ts)",
      "  s3AccessKeyId: z.string().optional(),",
    ],
    [
      "nextToken with multi-line describe (bedrock knowledge_base.ts)",
      `        nextToken: z.string().describe(
          "Pagination token from a previous retrieve call",
        ).optional(),`,
    ],
    ["pageToken", "  pageToken: z.string().optional(),"],
    ["nextPageToken", "  nextPageToken: z.string().optional(),"],
    ["ClientToken (AWS idempotency token)", "  ClientToken: z.string(),"],
    ["syncToken", "  syncToken: z.string().optional(),"],
    ["secretVersion (GCP resource name)", "  secretVersion: z.string(),"],
    ["passwordSecretVersion", "  passwordSecretVersion: z.string(),"],
    ["tokenEndpoint", "  tokenEndpoint: z.string(),"],
    ["gcpSecretManagerSecretUri", "  gcpSecretManagerSecretUri: z.string(),"],
    ["acsTokenLink", "  acsTokenLink: z.string(),"],
    ["accessKeyId", "  accessKeyId: z.string().optional(),"],
    ["APIKeyId (consecutive capitals)", "  APIKeyId: z.string(),"],
    ["HANASecretName (consecutive capitals)", "  HANASecretName: z.string(),"],
    ["SecretArn", "  SecretArn: z.string(),"],
    ["secretType", "  secretType: z.string(),"],
    ["credential_kind", "  credential_kind: z.string().optional(),"],
    [
      "credentialRefSource (digitalocean action_gateway_mcp_server.ts)",
      "  credentialRefSource: z.string().optional(),",
    ],
    ["tokenCount", "  tokenCount: z.string(),"],
    ["tokenTtl", "  tokenTtl: z.string(),"],
    ["passwordExpirationTimeout", "  passwordExpirationTimeout: z.string(),"],
    ["accessTokenExpireTime", "  accessTokenExpireTime: z.string(),"],
    [
      "describe text mentioning a token (digitalocean)",
      '  name: z.string().describe("The secret name, or the token to use"),',
    ],
  ];
  for (const [name, content] of vectors) {
    assertEquals(
      sensitiveFindings(content).length,
      0,
      `${name} should not warn`,
    );
  }
});

Deno.test("credentials-sensitive-field: identifiers that name a secret value still warn", () => {
  const vectors: Array<[string, string]> = [
    ["apiKey", "  apiKey: z.string(),"],
    [
      "api_key (digitalocean app_platform.ts)",
      "  api_key: z.string().optional(),",
    ],
    ["quoted dashed key", '  "api-key": z.string(),'],
    [
      "password (digitalocean app_platform.ts)",
      "  password: z.string().optional(),",
    ],
    ["token (digitalocean app_platform.ts)", "  token: z.string().optional(),"],
    ["secret", "  secret: z.string(),"],
    ["secrets (plural)", "  secrets: z.string(),"],
    ["credentials (plural)", "  credentials: z.string(),"],
    ["clientSecret", "  clientSecret: z.string(),"],
    ["ClientSecret (capitalised)", "  ClientSecret: z.string(),"],
    [
      "oauth2ClientSecret (digit boundary)",
      "  oauth2ClientSecret: z.string(),",
    ],
    ["privateKey", "  privateKey: z.string(),"],
    ["private_key", "  private_key: z.string().optional(),"],
    ["secretAccessKey", "  secretAccessKey: z.string(),"],
    [
      "registry_credentials (digitalocean app_platform.ts)",
      "  registry_credentials: z.string().optional(),",
    ],
    ["credentialsJson", "  credentialsJson: z.string(),"],
    ["MasterUserPassword", "  MasterUserPassword: z.string(),"],
    ["accessToken", "  accessToken: z.string(),"],
    [
      "secretAccessKeySecret (stem-terminal)",
      "  secretAccessKeySecret: z.string(),",
    ],
    ["clientsecret (joined lowercase)", "  clientsecret: z.string(),"],
    ["dbpassword (joined lowercase)", "  dbpassword: z.string(),"],
    ["authtoken (joined lowercase)", "  authtoken: z.string().optional(),"],
    ["quoted key with a dot", '  "auth.token": z.string(),'],
    ["quoted key with a space", '  "api token": z.string(),'],
    ["leading underscore", "  _token: z.string(),"],
    ["leading dollar", "  $token: z.string(),"],
    ["const declaration", "const apiKey = z.string();"],
    ["exported const declaration", "export const apiKey = z.string();"],
    ["class field", "  private apiKey = z.string();"],
    ["static readonly class field", "  static readonly token = z.string();"],
    ["typed declaration", "const apiKey: z.ZodString = z.string();"],
    [
      "describe text does not mark sensitive",
      '  apiKey: z.string().describe("sensitive"),',
    ],
    [
      "sensitive: false does not mark sensitive",
      "  apiKey: z.string().meta({ sensitive: false }),",
    ],
  ];
  for (const [name, content] of vectors) {
    assertEquals(sensitiveFindings(content).length, 1, `${name} should warn`);
  }
});

Deno.test("credentials-sensitive-field: a line with a reference key and a secret key warns once, for the secret key", () => {
  const findings = sensitiveFindings(
    "  secretName: z.string(), apiKey: z.string(),",
  );
  assertEquals(findings.length, 1);
  assert(findings[0].message.includes("apiKey"));
  assertEquals(
    sensitiveFindings("  secretName: z.string(), tokenCount: z.string(),")
      .length,
    0,
  );
});

Deno.test("credentials-sensitive-field: every .meta({ sensitive: true }) form suppresses", () => {
  const vectors: Array<[string, string]> = [
    ["spaced", "  apiKey: z.string().meta({ sensitive: true }),"],
    ["compact", "  apiKey: z.string().meta({sensitive:true}),"],
    [
      "sensitive after another key",
      '  apiKey: z.string().meta({ description: "x", sensitive: true }),',
    ],
    [
      "sensitive before another key on a continuation line",
      `  apiKey: z.string()
    .meta({ sensitive: true, description: "x" }),`,
    ],
    [
      "nested object before the key",
      "  apiKey: z.string().meta({ examples: { a: 1 }, sensitive: true }),",
    ],
    ["quoted key", '  apiKey: z.string().meta({ "sensitive": true }),'],
    [
      "registry form",
      "  apiKey: z.string().register(z.globalRegistry, { sensitive: true }),",
    ],
  ];
  for (const [name, content] of vectors) {
    assertEquals(
      sensitiveFindings(content).length,
      0,
      `${name} should not warn`,
    );
  }
});

function schemaModule(fields: string): string {
  return `import { z } from "npm:zod@4";\n\nexport const GlobalArgs = z.object({\n${fields}\n});\n`;
}

function wrappedApiKey(entry: string): string {
  return schemaModule(`  apiKey: z.string().meta({
${entry}    description:
      "The API key issued to the game owner, found under the game admin page.",
  }),`);
}

Deno.test("credentials-sensitive-field: a .meta object wrapped by deno fmt is marked", () => {
  assertEquals(sensitiveFindings(wrappedApiKey("    sensitive: true,\n")), []);
});

Deno.test("credentials-sensitive-field: a wrapped .meta object without the entry warns on the field line", () => {
  const findings = sensitiveFindings(wrappedApiKey(""));
  assertEquals(findings.length, 1);
  assertEquals(findings[0].line, 4);
});

Deno.test("credentials-sensitive-field: a wrapped sensitive: false warns", () => {
  assertEquals(
    sensitiveFindings(wrappedApiKey("    sensitive: false,\n")).length,
    1,
  );
});

Deno.test("credentials-sensitive-field: a wrapped quoted sensitive key is marked", () => {
  assertEquals(
    sensitiveFindings(wrappedApiKey('    "sensitive": true,\n')),
    [],
  );
});

Deno.test("credentials-sensitive-field: a cast sensitive: true as const on a continuation line is marked", () => {
  const content = schemaModule(`  apiKey: z.string()
    .meta({ sensitive: true as const }),`);
  assertEquals(sensitiveFindings(content), []);
});

Deno.test("credentials-sensitive-field: a marked field does not hide an unmarked one on the same line", () => {
  const content = `import { z } from "npm:zod@4";
const Base = z.object({});
export const GlobalArgs = Base.extend({ password: z.string(), apiKey: z.string().meta({
  sensitive: true,
}) });
`;
  const findings = sensitiveFindings(content);
  assertEquals(findings.length, 1);
  assertEquals(findings[0].line, 3);
});

Deno.test("credentials-sensitive-field: a destructured or shorthand name on the field line does not hide a continuation marker", () => {
  const destructured = schemaModule(
    `  apiKey: z.string().transform(({ token }) => token)
    .meta({ sensitive: true }),`,
  );
  const shorthand = `import { z } from "npm:zod@4";
const apiKey = "";
const Base = z.object({});
export const GlobalArgs = Base.extend({ apiKey, password: z.string()
  .meta({ sensitive: true }) });
`;
  assertEquals(sensitiveFindings(destructured), []);
  assertEquals(sensitiveFindings(shorthand), []);
});

Deno.test("credentials-sensitive-field: a secret-named key that is not a schema does not hide a continuation marker", () => {
  const callbackObject = schemaModule(
    `  credentials: z.string().transform((s) => ({ token: s }))
    .meta({ sensitive: true }),`,
  );
  const callbackConst = schemaModule(
    `  credentials: z.string().transform((v) => { const secret = v.trim(); return secret; })
    .meta({ sensitive: true }),`,
  );
  const variableValue = `import { z } from "npm:zod@4";
const apiKeySchema = z.string().meta({ sensitive: true });
const Base = z.object({});
export const GlobalArgs = Base.extend({ apiKey: apiKeySchema, password: z.string()
  .meta({ sensitive: true }) });
`;
  const logicalValue = `import { z } from "npm:zod@4";
const fallback = undefined;
export const GlobalArgs = z.object({
  apiKey: fallback ?? z.string()
    .meta({ sensitive: true }),
});
`;
  assertEquals(sensitiveFindings(callbackObject), []);
  assertEquals(sensitiveFindings(callbackConst), []);
  assertEquals(sensitiveFindings(variableValue), []);
  assertEquals(sensitiveFindings(logicalValue), []);
});

Deno.test("credentials-sensitive-field: a class field with a wrapped marker is marked, and without one warns", () => {
  const field = (entry: string) =>
    `import { z } from "npm:zod@4";
export class Args {
  private apiKey = z.string().meta({
${entry}    description: "The API key issued to the game owner.",
  });
}
`;
  assertEquals(sensitiveFindings(field("    sensitive: true,\n")), []);
  assertEquals(sensitiveFindings(field("")).length, 1);
});

Deno.test("credentials-sensitive-field: a wrapped register entry is marked", () => {
  const content = schemaModule(
    `  apiKey: z.string().register(z.globalRegistry, {
    description: "The API key issued to the game owner.",
    sensitive: true,
  }),`,
  );
  assertEquals(sensitiveFindings(content), []);
});

Deno.test("credentials-sensitive-field: a wrapped .meta object followed by a describe call is marked", () => {
  const content = schemaModule(`  apiKey: z.string().meta({
    sensitive: true,
    title: "API key",
  }).describe("The API key issued to the game owner."),`);
  assertEquals(sensitiveFindings(content), []);
});

Deno.test("credentials-sensitive-field: a marked sibling field does not mark an unmarked one", () => {
  const content = schemaModule(`  apiKey: z.string(),
  region: z.string().meta({
    sensitive: true,
  }),`);
  const findings = sensitiveFindings(content);
  assertEquals(findings.length, 1);
  assertEquals(findings[0].line, 4);
});

// The object opens on the field line; z.object( there would skip the line.
Deno.test("credentials-sensitive-field: an inline object's marked sibling does not mark the field", () => {
  const content = `import { z } from "npm:zod@4";
const Base = z.object({});
export const GlobalArgs = Base.extend({ apiKey: z.string(),
  region: z.string().meta({
    sensitive: true,
  }),
});
`;
  assertEquals(sensitiveFindings(content).length, 1);
});

Deno.test("credentials-sensitive-field: a nested field's metadata does not mark the field holding it", () => {
  const content = schemaModule(`  credential: z.union([
    z.string(),
    z.object({
      password: z.string().meta({ sensitive: true }),
    }),
  ]),`);
  const findings = sensitiveFindings(content);
  assertEquals(findings.length, 1);
  assertEquals(findings[0].line, 4);
});

Deno.test("credentials-sensitive-field: sensitive: true in string or comment text on later lines does not count", () => {
  const inDescription = schemaModule(`  apiKey: z.string().meta({
    description:
      "Set sensitive: true on any field that holds this value.",
  }),`);
  const inComment = schemaModule(`  apiKey: z.string().meta({
    // sensitive: true
    title: "API key",
  }),`);
  const inDescribe = schemaModule(`  apiKey: z.string()
    .min(1)
    .describe("sensitive: true"),`);
  assertEquals(sensitiveFindings(inDescription).length, 1);
  assertEquals(sensitiveFindings(inComment).length, 1);
  assertEquals(sensitiveFindings(inDescribe).length, 1);
});

Deno.test("credentials-sensitive-field: a wrapped marker on a const declaration is marked", () => {
  const content = `import { z } from "npm:zod@4";
export const apiToken = z.string().meta({
  sensitive: true,
  description: "The token issued to the game owner.",
});
`;
  assertEquals(sensitiveFindings(content), []);
});

Deno.test("credentials-sensitive-field: a .tsx source with a wrapped marker is marked", () => {
  const content = wrappedApiKey("    sensitive: true,\n") +
    "export const View = () => <div>{GlobalArgs.description}</div>;\n";
  const findings = evaluateReviewRules([
    source({ path: "/ext/models/thing.tsx", content }),
  ]).warnings.filter((w) => w.ruleId === "credentials-sensitive-field");
  assertEquals(findings, []);
});

Deno.test("credentials-sensitive-field: a source that does not parse falls back to continuation lines", () => {
  const marked = `  apiKey: z.string(
    .meta({ sensitive: true }),`;
  const wrapped = `  apiKey: z.string(.meta({
    sensitive: true,
  }),`;
  assertEquals(sensitiveFindings(marked), []);
  assertEquals(sensitiveFindings(wrapped).length, 1);
});

Deno.test("checkReviewRules: the missing-report finding carries the catalog remediation", async () => {
  const dims = applicableDimensions(["model"]);
  const result = await checkReviewRules(
    {
      files: [],
      report: {
        reportPath: "/nowhere/report.json",
        extensionName: "@a/b",
        extensionVersion: "1",
        applicableDimensions: dims,
        skeleton: buildReviewReportSkeleton("@a/b", "1", dims),
      },
    },
    DEFAULT_REVIEW_RULES,
    {
      readTextFile: () => Promise.reject(new Error("missing")),
      fileExists: () => Promise.resolve(false),
    },
  );
  const missing = result.warnings.find((w) =>
    w.ruleId === "adversarial-review-report"
  );
  assertEquals(typeof missing?.remediation, "string");
});

function previousReportRequest(dims: ReviewDimension[]) {
  return {
    reportPath: "/reviews/b-new.json",
    previousReportPath: "/reviews/b-old.json",
    extensionName: "@a/b",
    extensionVersion: "1",
    applicableDimensions: dims,
    skeleton: buildReviewReportSkeleton("@a/b", "1", dims),
  };
}

Deno.test("evaluateReviewReport: a review under the previous hash is named, and the finding stays a warning", () => {
  const dims = applicableDimensions(["model"]);
  const findings = evaluateReviewReport({
    ...previousReportRequest(dims),
    report: null,
  });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].ruleId, "adversarial-review-report");
  assertEquals(findings[0].severity, "medium");
  assertEquals(findings[0].file, "/reviews/b-new.json");
  assertEquals(findings[0].previousReportPath, "/reviews/b-old.json");
  assertStringIncludes(findings[0].message, "/reviews/b-old.json");
  assertStringIncludes(
    findings[0].message,
    "Rename that file to /reviews/b-new.json",
  );
  assertEquals(findings[0].message.includes("\n"), false);
  assertEquals(
    findings[0].skeleton,
    buildReviewReportSkeleton("@a/b", "1", dims),
  );
});

Deno.test("checkReviewRules: an existing previous report is named but never read and never satisfies the gate", async () => {
  const dims = applicableDimensions(["model"]);
  const read: string[] = [];
  const result = await checkReviewRules(
    { files: [], report: previousReportRequest(dims) },
    DEFAULT_REVIEW_RULES,
    {
      readTextFile: (path) => {
        read.push(path);
        return Promise.reject(new Error("missing"));
      },
      fileExists: (path) => Promise.resolve(path === "/reviews/b-old.json"),
    },
  );
  assertEquals(read, ["/reviews/b-new.json"]);
  const missing = result.warnings.filter((w) =>
    w.ruleId === "adversarial-review-report"
  );
  assertEquals(missing.length, 1);
  assertEquals(missing[0].previousReportPath, "/reviews/b-old.json");
  assertEquals(typeof missing[0].remediation, "string");
});

Deno.test("checkReviewRules: no file at the previous report path gives the plain missing-report warning", async () => {
  const dims = applicableDimensions(["model"]);
  const result = await checkReviewRules(
    { files: [], report: previousReportRequest(dims) },
    DEFAULT_REVIEW_RULES,
    {
      readTextFile: () => Promise.reject(new Error("missing")),
      fileExists: () => Promise.resolve(false),
    },
  );
  const missing = result.warnings.filter((w) =>
    w.ruleId === "adversarial-review-report"
  );
  assertEquals(missing.length, 1);
  assertEquals(missing[0].previousReportPath, undefined);
  assertStringIncludes(
    missing[0].message,
    "No adversarial review recorded for the current code",
  );
});

Deno.test("checkReviewRules: a report at the current path wins over a previous one", async () => {
  const dims = applicableDimensions(["model"]);
  const report = JSON.stringify({
    extension: "@a/b",
    version: "1",
    reviewedAt: "now",
    dimensions: dims.map((d) => ({ id: d.id, verdict: "pass" })),
  });
  const result = await checkReviewRules(
    { files: [], report: previousReportRequest(dims) },
    DEFAULT_REVIEW_RULES,
    {
      readTextFile: (path) =>
        path === "/reviews/b-new.json"
          ? Promise.resolve(report)
          : Promise.reject(new Error("missing")),
      fileExists: () => Promise.resolve(true),
    },
  );
  assertEquals(
    result.warnings.filter((w) => w.ruleId === "adversarial-review-report"),
    [],
  );
});
