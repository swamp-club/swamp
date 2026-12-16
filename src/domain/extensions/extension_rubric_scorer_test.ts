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
import { dirname, join } from "@std/path";
import type { ExtensionManifest } from "./extension_manifest.ts";
import {
  composeLocalScore,
  predictPublishedPrivate,
  type RubricScore,
  type RubricScoreDeps,
  scoreExtensionTarball,
} from "./extension_rubric_scorer.ts";
import {
  type AnalysisFactors,
  computeAnalysisFactors,
  type NotAuditedFix,
  type PrivateSourceStanding,
  RUBRIC_VERSION,
} from "@swamp-club/extension-scoring/rubric";
import archiveVectors from "@swamp-club/extension-scoring/vectors/archive-layout.json" with {
  type: "json",
};

function makeManifest(
  overrides: Partial<ExtensionManifest> = {},
): ExtensionManifest {
  return {
    manifestVersion: 1,
    name: "@example/test",
    version: "2026.01.01.0",
    description: "A test extension",
    license: "MIT",
    repository: "https://github.com/example/test",
    paths: { base: "typedDir" },
    workflows: [],
    models: [],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    skills: [],
    apps: [],
    include: [],
    additionalFiles: [],
    binaries: [],
    platforms: ["linux", "darwin"],
    labels: [],
    releaseNotes: undefined,
    dependencies: [],
    ...overrides,
  };
}

type LocalFactors = AnalysisFactors & {
  dependencyTrustPassed?: boolean;
  dependencyTrustBlockerCount?: number;
  dependencyNotAuditedCount?: number;
  dependencyNotAuditedFixes?: readonly NotAuditedFix[];
  dependencyLooseCount?: number;
  secretSafeDocs?: boolean;
  specScopedQueries?: boolean;
};

function composeScore(
  factors: LocalFactors,
  manifest: ExtensionManifest,
  privateSource?: PrivateSourceStanding,
  docAnalysisError: string | null = null,
): RubricScore {
  const {
    dependencyTrustPassed,
    dependencyTrustBlockerCount,
    dependencyNotAuditedCount,
    dependencyNotAuditedFixes,
    dependencyLooseCount,
    secretSafeDocs,
    specScopedQueries,
    ...analysis
  } = factors;
  return composeLocalScore(analysis, manifest, {
    dependencyTrustBlockerCount: dependencyTrustPassed === false
      ? Math.max(dependencyTrustBlockerCount ?? 0, 1)
      : dependencyTrustBlockerCount ??
        (dependencyTrustPassed ? 0 : undefined),
    dependencyNotAuditedCount,
    dependencyNotAuditedFixes,
    dependencyLooseCount,
    secretSafeDocs,
    specScopedQueries,
    privateSource,
  }, docAnalysisError);
}

Deno.test("RUBRIC_VERSION is 8 (data queries name their spec, swamp-club#5979)", () => {
  assertEquals(RUBRIC_VERSION, 8);
});

function factorsAllEarned(): LocalFactors {
  return {
    hasReadme: true,
    hasReadmeExamples: true,
    allEntrypointsDocs: true,
    percentageDocumentedSymbols: 1,
    allFastCheck: true,
    readmeLength: 800,
    readmeCodeBlockCount: 3,
    hasLicenseFile: true,
    dependencyTrustPassed: true,
    dependencyTrustBlockerCount: 0,
    dependencyNotAuditedCount: 0,
    dependencyNotAuditedFixes: [],
    dependencyLooseCount: 0,
    secretSafeDocs: true,
    specScopedQueries: true,
  };
}

Deno.test("composeScore: perfect extension earns 15/17 (88%, B) and 100% (A) once the registry verifies the repository", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  assertEquals(score.earnedPoints, 15);
  assertEquals(score.maxEarnablePoints, 17);
  assertEquals(score.maxClientEarnablePoints, 15);
  assertEquals(score.provisionalPoints, 2);
  assertEquals(score.percentage, 88);
  assertEquals(score.grade, "B");
  assertEquals(score.ifProvisionalEarned, { percentage: 100, grade: "A" });
  assertEquals(score.allPassed, true);
});

Deno.test("composeScore: nothing provisional has no raise to show", () => {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({ repository: undefined }),
  );
  assertEquals(score.provisionalPoints, 0);
  assertEquals([score.percentage, score.grade], [88, "B"]);
  assertEquals(score.ifProvisionalEarned, null);
});

Deno.test("composeScore: secret-safe-docs is worth 1 point, earned only when the docs are clean", () => {
  const clean = composeScore(factorsAllEarned(), makeManifest());
  const earned = clean.factors.find((f) => f.id === "secret-safe-docs")!;
  assertEquals([earned.maxPoints, earned.earnedPoints], [1, 1]);
  assertEquals(earned.status, "earned");

  const leaky = composeScore(
    { ...factorsAllEarned(), secretSafeDocs: false },
    makeManifest(),
  );
  const missing = leaky.factors.find((f) => f.id === "secret-safe-docs")!;
  assertEquals([missing.earnedPoints, missing.status], [0, "missing"]);
  assertStringIncludes(missing.remediation ?? "", "vault.get");
  assertEquals(leaky.percentage, Math.floor((14 * 100) / 17));
  assertEquals(leaky.allPassed, false);
});

Deno.test("composeScore: spec-scoped-queries is worth 1 point, earned only when every data query names its spec", () => {
  const clean = composeScore(factorsAllEarned(), makeManifest());
  const earned = clean.factors.find((f) => f.id === "spec-scoped-queries")!;
  assertEquals([earned.maxPoints, earned.earnedPoints], [1, 1]);
  assertEquals(earned.status, "earned");

  const unscoped = composeScore(
    { ...factorsAllEarned(), specScopedQueries: false },
    makeManifest(),
  );
  const missing = unscoped.factors.find((f) =>
    f.id === "spec-scoped-queries"
  )!;
  assertEquals([missing.earnedPoints, missing.status], [0, "missing"]);
  assertStringIncludes(missing.remediation ?? "", "specName");
  assertEquals(unscoped.allPassed, false);

  const unchecked = composeScore(
    { ...factorsAllEarned(), specScopedQueries: undefined },
    makeManifest(),
  );
  assertEquals(
    unchecked.factors.find((f) => f.id === "spec-scoped-queries")!.status,
    "missing",
  );
});

Deno.test("composeScore: has-readme is worth 2 points", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  const factor = score.factors.find((f) => f.id === "has-readme")!;
  assertEquals(factor.maxPoints, 2);
});

Deno.test("composeScore: repository-verified is provisional when URL is verifiable", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  const factor = score.factors.find((f) => f.id === "repository-verified")!;
  assertEquals(factor.maxPoints, 2);
  assertEquals(factor.earnedPoints, 0);
  assertEquals(factor.status, "provisional");
});

Deno.test("composeScore: repository-verified is missing when URL is not verifiable", () => {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({ repository: "http://bad/x" }),
  );
  const factor = score.factors.find((f) => f.id === "repository-verified")!;
  assertEquals(factor.maxPoints, 2);
  assertEquals(factor.earnedPoints, 0);
  assertEquals(factor.status, "missing");
});

const SELF_HOSTED = "https://git.example-corp.internal/team/ext";

function repositoryFactor(
  repository: string | undefined,
  privateSource?: PrivateSourceStanding,
) {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({ repository }),
    privateSource,
  );
  return {
    score,
    factor: score.factors.find((f) => f.id === "repository-verified")!,
  };
}

Deno.test("predictPublishedPrivate: a republish keeps the stored visibility", () => {
  assertEquals(
    predictPublishedPrivate({ isPrivate: true }, "public", false),
    true,
  );
  assertEquals(
    predictPublishedPrivate({ isPrivate: false }, "private", true),
    false,
  );
});

Deno.test("predictPublishedPrivate: a first publish is private when asked or when the namespace is private", () => {
  assertEquals(predictPublishedPrivate(null, "private", false), true);
  assertEquals(predictPublishedPrivate(null, "public", true), true);
  assertEquals(predictPublishedPrivate(null, undefined, true), true);
  assertEquals(predictPublishedPrivate(null, undefined, false), false);
  assertEquals(predictPublishedPrivate(null, "public", false), false);
});

Deno.test("composeScore: an attested private extension earns repository-verified, whatever its URL, as the registry scores it", () => {
  const publicForge = repositoryFactor("https://github.com/example/test");
  for (const repository of [SELF_HOSTED, undefined, "http://bad/x"]) {
    const { score, factor } = repositoryFactor(repository, {
      kind: "attested",
    });
    assertEquals(factor.status, "earned", String(repository));
    assertEquals(factor.label, "Private repository (collective attested)");
    assertEquals(factor.earnedPoints, 2);
    assertEquals(factor.remediation, undefined);
    assertEquals(score.allPassed, true);
    assertEquals(score.provisionalPoints, 0);
    assertEquals(score.ifProvisionalEarned, null);
    assertEquals(score.maxClientEarnablePoints, score.maxEarnablePoints);
    assertEquals(score.percentage, 100);
    assertEquals(publicForge.score.ifProvisionalEarned?.percentage, 100);
  }
});

Deno.test("composeScore: without attestation a self-hosted URL stays missing, as the registry scores it", () => {
  for (
    const privateSource of [
      undefined,
      { kind: "unknown" },
      { kind: "not_attested", reason: "no_private_source_hosting" },
      { kind: "not_attested", reason: "public_extension" },
    ] satisfies Array<PrivateSourceStanding | undefined>
  ) {
    const { score, factor } = repositoryFactor(SELF_HOSTED, privateSource);
    assertEquals(factor.status, "missing", JSON.stringify(privateSource));
    assertEquals(score.allPassed, false);
    assertStringIncludes(
      factor.remediation ?? "",
      "Set `repository:` to a public HTTPS URL on github.com",
    );
  }
});

Deno.test("composeScore: the missing remediation says why private source hosting does not apply", () => {
  assertStringIncludes(
    repositoryFactor(SELF_HOSTED).factor.remediation ?? "",
    "which could not be checked",
  );
  assertStringIncludes(
    repositoryFactor(SELF_HOSTED, {
      kind: "not_attested",
      reason: "no_private_source_hosting",
    }).factor.remediation ?? "",
    "ask Swamp Club to mark the collective for private source hosting",
  );
  assertStringIncludes(
    repositoryFactor(SELF_HOSTED, {
      kind: "not_attested",
      reason: "public_extension",
    }).factor.remediation ?? "",
    "this extension will publish as public",
  );
});

Deno.test("composeScore: a public-forge URL scores as before whatever the private source standing", () => {
  const released = repositoryFactor("https://github.com/example/test");
  for (
    const privateSource of [
      { kind: "unknown" },
      { kind: "not_attested", reason: "no_private_source_hosting" },
      { kind: "not_attested", reason: "public_extension" },
    ] satisfies PrivateSourceStanding[]
  ) {
    const { score, factor } = repositoryFactor(
      "https://github.com/example/test",
      privateSource,
    );
    assertEquals(factor, released.factor, JSON.stringify(privateSource));
    assertEquals(score, released.score);
  }
});

Deno.test("composeScore: bad manifest fails several factors", () => {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({
      description: "",
      repository: "http://bad/x",
      platforms: ["linux"],
    }),
  );
  assertEquals(score.allPassed, false);
  const failed = score.factors
    .filter((f) => f.status !== "earned" && f.status !== "provisional")
    .map((f) => f.id);
  assert(failed.includes("description"));
  assert(failed.includes("repository-verified"));
  assert(!failed.includes("platforms"));
});

Deno.test("composeScore: empty platforms is universal (platform factor earned)", () => {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({ platforms: [] }),
  );
  const factor = score.factors.find((f) => f.id === "platforms")!;
  assertEquals(factor.status, "earned");
  assertEquals(factor.earnedPoints, 2);
});

Deno.test("composeScore: missing LICENSE file misses license-file only", () => {
  const score = composeScore(
    { ...factorsAllEarned(), hasLicenseFile: false },
    makeManifest(),
  );
  const byId = new Map(score.factors.map((f) => [f.id, f]));
  assertEquals(byId.get("license-file")?.status, "missing");
  assertEquals(byId.get("license-file")?.label, "LICENSE file included");
  assertEquals(byId.get("has-license")?.status, "earned");
});

Deno.test("composeScore: has-license is earned only by a valid SPDX license:", () => {
  const cases: Array<[string | undefined, string]> = [
    ["MIT", "earned"],
    ["MIT OR Apache-2.0", "earned"],
    ["GPL-2.0-only WITH Classpath-exception-2.0", "earned"],
    [undefined, "missing"],
    ["Not-A-License", "missing"],
    ["LicenseRef-Mine", "missing"],
    ["AGPL-3.0-only WITH AdditionRef-Swamp-Extension-Exception", "missing"],
  ];
  for (const [license, status] of cases) {
    const score = composeScore(factorsAllEarned(), makeManifest({ license }));
    const f = score.factors.find((f) => f.id === "has-license")!;
    assertEquals(f.status, status, String(license));
    assertEquals(f.label, "License declared");
  }
});

Deno.test("composeScore: has-license remediation asks for an SPDX expression", () => {
  const score = composeScore(
    factorsAllEarned(),
    makeManifest({ license: undefined }),
  );
  const f = score.factors.find((f) => f.id === "has-license")!;
  assertStringIncludes(f.remediation ?? "", "license: MIT");
  assertStringIncludes(f.remediation ?? "", "Only SPDX identifiers count");
});

Deno.test("composeScore: has-readme remediation says a README at any path in additionalFiles counts", () => {
  const score = composeScore(
    { ...factorsAllEarned(), hasReadme: false },
    makeManifest(),
  );
  const f = score.factors.find((f) => f.id === "has-readme")!;
  assertEquals(f.status, "missing");
  const remediation = f.remediation ?? "";
  assertStringIncludes(remediation, "at any path");
  assertStringIncludes(remediation, "`jenkins/README.md`");
  assertEquals(remediation.includes("bare basename"), false);
});

Deno.test("composeScore: license-file remediation says a LICENSE at any path in additionalFiles counts", () => {
  const score = composeScore(
    { ...factorsAllEarned(), hasLicenseFile: false },
    makeManifest(),
  );
  const f = score.factors.find((f) => f.id === "license-file")!;
  assertEquals(f.status, "missing");
  const remediation = f.remediation ?? "";
  assertStringIncludes(remediation, "at any path");
  assertStringIncludes(remediation, "`jenkins/LICENSE`");
  assertEquals(remediation.includes("bare basename"), false);
});

Deno.test("composeScore: symbols-docs below 80% fails", () => {
  const score = composeScore(
    { ...factorsAllEarned(), percentageDocumentedSymbols: 0.79 },
    makeManifest(),
  );
  const f = score.factors.find((f) => f.id === "symbols-docs")!;
  assertEquals(f.status, "missing");
});

Deno.test("composeScore: symbols-docs at exactly 80% earns", () => {
  const score = composeScore(
    { ...factorsAllEarned(), percentageDocumentedSymbols: 0.8 },
    makeManifest(),
  );
  const f = score.factors.find((f) => f.id === "symbols-docs")!;
  assertEquals(f.status, "earned");
});

Deno.test("composeScore: rich-readme requires both length AND fences", () => {
  const s1 = composeScore(
    {
      ...factorsAllEarned(),
      readmeLength: 1000,
      readmeCodeBlockCount: 1,
    },
    makeManifest(),
  );
  assertEquals(
    s1.factors.find((f) => f.id === "rich-readme")!.status,
    "missing",
  );

  const s2 = composeScore(
    {
      ...factorsAllEarned(),
      readmeLength: 300,
      readmeCodeBlockCount: 5,
    },
    makeManifest(),
  );
  assertEquals(
    s2.factors.find((f) => f.id === "rich-readme")!.status,
    "missing",
  );
});

Deno.test("composeScore: factor IDs and order match server", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  const ids = score.factors.map((f) => f.id);
  assertEquals(ids, [
    "has-readme",
    "readme-example",
    "rich-readme",
    "symbols-docs",
    "fast-check",
    "dependency-trust",
    "secret-safe-docs",
    "spec-scoped-queries",
    "description",
    "platforms",
    "has-license",
    "license-file",
    "repository-verified",
  ]);
});

Deno.test("composeScore: percentage floors (not rounds)", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  assertEquals(score.earnedPoints, 15);
  assertEquals(score.percentage, 88);
});

Deno.test("[parity] composeScore: empty everything earns universal-platform only", () => {
  const score = composeScore(
    {
      hasReadme: false,
      hasReadmeExamples: false,
      allEntrypointsDocs: false,
      percentageDocumentedSymbols: 0,
      allFastCheck: false,
      readmeLength: null,
      readmeCodeBlockCount: null,
      hasLicenseFile: false,
      dependencyTrustPassed: false,
      dependencyTrustBlockerCount: 0,
      dependencyNotAuditedCount: 0,
      dependencyNotAuditedFixes: [],
      dependencyLooseCount: 0,
      secretSafeDocs: false,
      specScopedQueries: false,
    },
    makeManifest({
      description: "",
      license: undefined,
      repository: undefined,
      platforms: [],
    }),
  );
  assertEquals(score.earnedPoints, 3);
  assertEquals(score.percentage, Math.floor((3 * 100) / 17));
  assertEquals(score.rubricVersion, 8);
  assertEquals(score.factors.length, 13);
  const byId = new Map(score.factors.map((f) => [f.id, f]));
  assertEquals(byId.get("platforms")?.status, "earned");
  assertEquals(byId.get("platforms")?.earnedPoints, 2);
  assertEquals(byId.get("repository-verified")?.status, "missing");
  assertEquals(byId.get("verified-by-swamp"), undefined);
  assertEquals(byId.get("entrypoints-docs"), undefined);
});

Deno.test("[parity] composeScore: perfect score hits 100% once the registry awards repository-verified", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  assertEquals(score.earnedPoints, 15);
  assertEquals(score.maxClientEarnablePoints, 15);
  assertEquals(score.provisionalPoints, 2);
  assertEquals(score.percentage, 88);
  assertEquals(score.ifProvisionalEarned?.percentage, 100);
  assertEquals(score.allPassed, true);
});

Deno.test("[parity] composeScore: percentage floors (14/17 → 82, 16/17 → 94)", () => {
  const score = composeScore(
    { ...factorsAllEarned(), hasLicenseFile: false },
    makeManifest(),
  );
  assertEquals(score.earnedPoints, 14);
  assertEquals(score.percentage, 82);
  assertEquals(score.ifProvisionalEarned, { percentage: 94, grade: "A" });
});

Deno.test("[parity] composeScore: platforms factor earns 2 for any count", () => {
  const s1 = composeScore(
    factorsAllEarned(),
    makeManifest({ platforms: ["linux"] }),
  );
  const m1 = new Map(s1.factors.map((f) => [f.id, f]));
  assertEquals(m1.get("platforms")?.status, "earned");
  assertEquals(m1.get("platforms")?.earnedPoints, 2);

  const s2 = composeScore(
    factorsAllEarned(),
    makeManifest({ platforms: ["linux", "darwin"] }),
  );
  const m2 = new Map(s2.factors.map((f) => [f.id, f]));
  assertEquals(m2.get("platforms")?.status, "earned");
  assertEquals(m2.get("platforms")?.earnedPoints, 2);

  const s3 = composeScore(
    factorsAllEarned(),
    makeManifest({ platforms: [] }),
  );
  const m3 = new Map(s3.factors.map((f) => [f.id, f]));
  assertEquals(m3.get("platforms")?.status, "earned");
  assertEquals(m3.get("platforms")?.earnedPoints, 2);
});

Deno.test("composeScore: fast-check is always earned (deprecated)", () => {
  const score = composeScore(
    { ...factorsAllEarned(), allFastCheck: false },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "fast-check")!;
  assertEquals(factor.status, "earned");
  assertEquals(factor.earnedPoints, 1);
  assertEquals(factor.label, "No slow types (deprecated)");
});

Deno.test("composeScore: dependency-trust is worth 2 points when passing", () => {
  const score = composeScore(factorsAllEarned(), makeManifest());
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.maxPoints, 2);
  assertEquals(factor.earnedPoints, 2);
  assertEquals(factor.status, "earned");
});

Deno.test("composeScore: dependency-trust fails with blockers", () => {
  const score = composeScore(
    {
      ...factorsAllEarned(),
      dependencyTrustPassed: false,
      dependencyTrustBlockerCount: 3,
    },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.earnedPoints, 0);
  assertEquals(factor.status, "missing");
  assertStringIncludes(factor.remediation ?? "", "3 dependency blocker(s)");
});

Deno.test("composeScore: dependency-trust earns nothing while a dependency is not audited", () => {
  const score = composeScore(
    {
      ...factorsAllEarned(),
      dependencyNotAuditedCount: 2,
      dependencyNotAuditedFixes: ["outage"],
    },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.earnedPoints, 0);
  assertEquals(factor.status, "missing");
  assertEquals(
    factor.remediation,
    "2 dependency(ies) not audited because an OSV, npm or JSR lookup " +
      "failed. Re-run when OSV, npm and JSR are reachable.",
  );
});

for (
  const [fix, expected] of [
    [
      "specifier",
      "1 dependency(ies) not audited because no published version matches " +
      "the specifier. Change the specifier to a version the registry publishes.",
    ],
    [
      "name",
      "1 dependency(ies) not audited because the package name is invalid. " +
      "Correct the package name in the import.",
    ],
    [
      "unexpected",
      "1 dependency(ies) not audited because the audit failed unexpectedly. " +
      "Re-run; if it fails again, report it.",
    ],
    [
      "other",
      "1 dependency(ies) not audited. Resolve the reason given in each " +
      "not-audited finding, then re-run.",
    ],
  ] as const
) {
  Deno.test(`composeScore: dependency-trust names the ${fix} cause, not an outage`, () => {
    const score = composeScore(
      {
        ...factorsAllEarned(),
        dependencyNotAuditedCount: 1,
        dependencyNotAuditedFixes: [fix],
      },
      makeManifest(),
    );
    const factor = score.factors.find((f) => f.id === "dependency-trust")!;
    assertEquals(factor.earnedPoints, 0);
    assertEquals(factor.remediation, expected);
  });
}

Deno.test("composeScore: dependency-trust with several causes sends the author to each fix and never says re-run", () => {
  const score = composeScore(
    {
      ...factorsAllEarned(),
      dependencyNotAuditedCount: 2,
      dependencyNotAuditedFixes: ["outage", "specifier"],
      dependencyLooseCount: 1,
    },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.earnedPoints, 0);
  assertStringIncludes(
    factor.remediation ?? "",
    "2 dependency(ies) not audited, for different reasons. Apply the fix " +
      "listed with each not-audited finding. Also: 1 loose dependency",
  );
  assertEquals(factor.remediation?.includes("Re-run"), false);
});

Deno.test("composeScore: a documentation failure is named on symbols-docs and has-readme instead of asking for JSDoc", () => {
  const error = "Could not parse models/mod.ts: Unexpected token (1:7)";
  const factors = {
    ...factorsAllEarned(),
    hasReadme: false,
    percentageDocumentedSymbols: 0,
  };
  const failed = composeScore(factors, makeManifest(), undefined, error);
  const symbols = failed.factors.find((f) => f.id === "symbols-docs")!;
  assertEquals(symbols.earnedPoints, 0);
  assertEquals(symbols.status, "missing");
  assertEquals(
    symbols.remediation,
    "An entrypoint could not be read or parsed, so JSDoc coverage could " +
      `not be measured: ${error}`,
  );
  const readme = failed.factors.find((f) => f.id === "has-readme")!;
  assertEquals(readme.earnedPoints, 0);
  assertStringIncludes(
    readme.remediation ?? "",
    "Add a README to `additionalFiles:`",
  );
  assertStringIncludes(
    readme.remediation ?? "",
    `A module-level JSDoc counts only once every entrypoint parses: ${error}`,
  );
  assertEquals(readme.remediation?.includes("Or add a module-level"), false);

  const analysed = composeScore(factors, makeManifest());
  assertStringIncludes(
    analysed.factors.find((f) => f.id === "symbols-docs")!.remediation ?? "",
    "Add JSDoc to ≥80% of exported symbols in entrypoints (current: 0%).",
  );
  assertStringIncludes(
    analysed.factors.find((f) => f.id === "has-readme")!.remediation ?? "",
    "Or add a module-level JSDoc with an `@module` tag to every entrypoint file.",
  );
});

Deno.test("composeScore: dependency-trust remediation names blockers before unaudited dependencies", () => {
  const score = composeScore(
    {
      ...factorsAllEarned(),
      dependencyTrustPassed: false,
      dependencyTrustBlockerCount: 1,
      dependencyNotAuditedCount: 1,
    },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.earnedPoints, 0);
  assertStringIncludes(factor.remediation ?? "", "1 dependency blocker(s)");
});

Deno.test("composeScore: dependency-trust loses one point for loose specifiers alone", () => {
  const score = composeScore(
    { ...factorsAllEarned(), dependencyLooseCount: 2 },
    makeManifest(),
  );
  const factor = score.factors.find((f) => f.id === "dependency-trust")!;
  assertEquals(factor.earnedPoints, 1);
  assertEquals(factor.maxPoints, 2);
  assertEquals(factor.status, "partial");
  assertStringIncludes(
    factor.remediation ?? "",
    "2 loose dependency specifier(s) (loose-specifier) cost 1 of 2 points",
  );
  assertStringIncludes(factor.remediation ?? "", "Commit a valid lock");
  assertEquals(score.allPassed, false);
});

Deno.test("composeScore: dependency-trust stays at 0 when loose specifiers join a blocker or an unaudited dependency", () => {
  for (
    const extra of [
      { dependencyTrustPassed: false, dependencyTrustBlockerCount: 1 },
      { dependencyNotAuditedCount: 1 },
    ]
  ) {
    const score = composeScore(
      { ...factorsAllEarned(), ...extra, dependencyLooseCount: 1 },
      makeManifest(),
    );
    const factor = score.factors.find((f) => f.id === "dependency-trust")!;
    assertEquals(factor.earnedPoints, 0);
    assertStringIncludes(factor.remediation ?? "", "Also: 1 loose dependency");
  }
});

Deno.test("computeAnalysisFactors: a failed measure documents nothing, not 100% of nothing", () => {
  const input = {
    readme: null,
    hasLicenseFile: false,
    documentation: {
      entrypoints: [{
        path: "models/a.ts",
        hasModuleDoc: true,
        exportedSymbols: 0,
        documentedSymbols: 0,
      }],
      failure: null,
    },
  };
  assertEquals(computeAnalysisFactors(input).percentageDocumentedSymbols, 1);
  const failed = computeAnalysisFactors({
    ...input,
    documentation: { entrypoints: [], failure: "Could not read models/a.ts." },
  });
  assertEquals(failed.percentageDocumentedSymbols, 0);
  assertEquals(failed.allEntrypointsDocs, false);
  assertEquals(failed.allFastCheck, true);
});

function fakeExtractTarball(
  files: Record<string, string>,
): RubricScoreDeps["extractTarball"] {
  return async (_source: ReadableStream<Uint8Array>, destDir: string) => {
    const extDir = join(destDir, "extension");
    await Deno.mkdir(join(extDir, "models"), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const path = join(extDir, ...name.split("/"));
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, content);
    }
  };
}

function fakeScoreDeps(files: Record<string, string>): RubricScoreDeps {
  return { extractTarball: fakeExtractTarball(files) };
}

Deno.test("scoreExtensionTarball: a bare import does not stop documentation being measured", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ models: ["mod.ts"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/bare'\n",
      "models/mod.ts": [
        "/**",
        " * Bare import.",
        " * @module",
        " */",
        'import { z } from "zod";',
        "/** The schema. */",
        "export const s = z.string();",
      ].join("\n"),
    }),
  );
  assertEquals(score.docAnalysisError, null);
  const byId = new Map(score.factors.map((f) => [f.id, f]));
  assertEquals(byId.get("has-readme")?.status, "earned");
  assertEquals(byId.get("symbols-docs")?.status, "earned");
});

Deno.test("scoreExtensionTarball: an empty LICENSE file does not earn license-file", async () => {
  for (
    const [content, status] of [["MIT License", "earned"], ["", "missing"]]
  ) {
    const deps = fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/lic'\n",
      "models/mod.ts": "export const s = 1;",
      "README.md": "# Test",
      "LICENSE": content,
    });
    const score = await scoreExtensionTarball(
      new Uint8Array(0),
      makeManifest({ models: ["mod.ts"] }),
      deps,
    );
    assertEquals(
      score.factors.find((f) => f.id === "license-file")?.status,
      status,
    );
  }
});

Deno.test("scoreExtensionTarball: an entrypoint that does not parse is scored, not thrown, and named by its archive path", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ models: ["mod.ts"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/broken'\n",
      "models/mod.ts": "export const = ;",
      "README.md": "# Test",
    }),
  );
  assert(score.docAnalysisError !== null);
  assert(score.docAnalysisError.startsWith("Could not parse models/mod.ts: "));
  assertEquals(score.docAnalysisError.includes("swamp_quality_"), false);
  const byId = new Map(score.factors.map((f) => [f.id, f]));
  assertEquals(byId.get("symbols-docs")?.earnedPoints, 0);
  assertEquals(byId.get("has-readme")?.status, "earned");
});

Deno.test("scoreExtensionTarball: an entrypoint symlinked out of the archive is not read", async () => {
  const outside = await Deno.makeTempFile({ suffix: ".ts" });
  try {
    await Deno.writeTextFile(outside, "/**\n * Outside.\n * @module\n */\n");
    const deps: RubricScoreDeps = {
      extractTarball: async (_source, destDir) => {
        await fakeExtractTarball({
          "manifest.yaml": "manifestVersion: 1\nname: '@test/link'\n",
        })(_source, destDir);
        await Deno.symlink(
          outside,
          join(destDir, "extension", "models", "mod.ts"),
          { type: "file" },
        );
      },
    };
    const score = await scoreExtensionTarball(
      new Uint8Array(0),
      makeManifest({ models: ["mod.ts"] }),
      deps,
    );
    assertEquals(score.docAnalysisError, "Could not read models/mod.ts.");
  } finally {
    await Deno.remove(outside).catch(() => {});
  }
});

Deno.test("scoreExtensionTarball: docAnalysisError is null when every entrypoint parses", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ models: ["mod.ts"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/ok'\n",
      "models/mod.ts": "export const x = 1;",
    }),
  );
  assertEquals(score.docAnalysisError, null);
});

Deno.test("scoreExtensionTarball: an entry already under its kind directory is measured where push archives it", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ models: ["models/foo.ts"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/nested'\n",
      "models/models/foo.ts":
        "/**\n * Foo.\n * @module\n */\nexport const x = 1;",
    }),
  );
  assertEquals(score.docAnalysisError, null);
  assertEquals(
    score.factors.find((f) => f.id === "has-readme")?.status,
    "earned",
  );
});

Deno.test("scoreExtensionTarball: a README or LICENSE counts only under an accepted name, matched exactly", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ models: ["mod.ts"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/case'\n",
      "models/mod.ts": "export const x = 1;",
      "files/ReadMe.md": "# Test\n\n```ts\nx\n```\n",
      "files/LICENSE.Md": "MIT License",
    }),
  );
  const byId = new Map(score.factors.map((f) => [f.id, f]));
  assertEquals(byId.get("readme-example")?.status, "missing");
  assertEquals(byId.get("license-file")?.status, "missing");
});

Deno.test("composeScore: a description of only whitespace earns nothing", () => {
  for (const description of ["", "   ", "\n\t"]) {
    const score = composeScore(
      factorsAllEarned(),
      makeManifest({ description }),
    );
    assertEquals(
      score.factors.find((f) => f.id === "description")?.status,
      "missing",
    );
  }
});

Deno.test("composeScore: repository-verified is provisional only for a URL naming an owner and a repository", () => {
  for (
    const [repository, status] of [
      ["https://github.com/example/test", "provisional"],
      ["https://gitlab.com/group/sub/test/-/tree/main", "provisional"],
      ["https://github.com/", "missing"],
      ["https://github.com/example", "missing"],
    ] as const
  ) {
    const score = composeScore(
      factorsAllEarned(),
      makeManifest({ repository }),
    );
    assertEquals(
      score.factors.find((f) => f.id === "repository-verified")?.status,
      status,
      repository,
    );
  }
});

const FENCED_README = "# Chosen\n\n```sh\nswamp extension quality\n```\n";

function docStatuses(score: RubricScore): Record<string, string | undefined> {
  const byId = new Map(score.factors.map((f) => [f.id, f.status]));
  return {
    readme: byId.get("has-readme"),
    example: byId.get("readme-example"),
    license: byId.get("license-file"),
  };
}

Deno.test("scoreExtensionTarball: a README and LICENSE listed in additionalFiles at a nested path count", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({
      additionalFiles: ["jenkins/README.md", "jenkins/LICENSE"],
    }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/jenkins'\n",
      "files/jenkins/README.md": FENCED_README,
      "files/jenkins/LICENSE": "MIT License",
    }),
  );
  assertEquals(docStatuses(score), {
    readme: "earned",
    example: "earned",
    license: "earned",
  });
});

Deno.test("scoreExtensionTarball: a nested README the manifest does not list earns nothing", async () => {
  const score = await scoreExtensionTarball(
    new Uint8Array(0),
    makeManifest({ additionalFiles: ["other/README.md"] }),
    fakeScoreDeps({
      "manifest.yaml": "manifestVersion: 1\nname: '@test/unlisted'\n",
      "files/jenkins/README.md": FENCED_README,
      "files/jenkins/LICENSE": "MIT License",
    }),
  );
  assertEquals(docStatuses(score), {
    readme: "missing",
    example: "missing",
    license: "missing",
  });
});

Deno.test("scoreExtensionTarball: a nested README or LICENSE symlinked out of the archive is not read", async () => {
  const outside = await Deno.makeTempFile({ suffix: ".md" });
  try {
    await Deno.writeTextFile(outside, FENCED_README);
    const deps: RubricScoreDeps = {
      extractTarball: async (_source, destDir) => {
        await fakeExtractTarball({
          "manifest.yaml": "manifestVersion: 1\nname: '@test/link'\n",
        })(_source, destDir);
        const dir = join(destDir, "extension", "files", "jenkins");
        await Deno.mkdir(dir, { recursive: true });
        for (const name of ["README.md", "LICENSE"]) {
          await Deno.symlink(outside, join(dir, name), { type: "file" });
        }
      },
    };
    const score = await scoreExtensionTarball(
      new Uint8Array(0),
      makeManifest({
        additionalFiles: ["jenkins/README.md", "jenkins/LICENSE"],
      }),
      deps,
    );
    assertEquals(docStatuses(score), {
      readme: "missing",
      example: "missing",
      license: "missing",
    });
  } finally {
    await Deno.remove(outside).catch(() => {});
  }
});

for (const v of archiveVectors.docFileArchives) {
  Deno.test(`scoreExtensionTarball: archive vectors, ${v.name}`, async () => {
    const empty: string[] = v.empty;
    const files: Record<string, string> = {
      "manifest.yaml": "manifestVersion: 1\nname: '@test/vector'\n",
    };
    for (const path of v.files) {
      files[path] = empty.includes(path)
        ? ""
        : path === v.expect.readme
        ? FENCED_README
        : "# Not chosen\n";
    }
    const score = await scoreExtensionTarball(
      new Uint8Array(0),
      makeManifest({ additionalFiles: v.additionalFiles }),
      fakeScoreDeps(files),
    );
    const chosen = v.expect.readme === null ? "missing" : "earned";
    assertEquals(docStatuses(score), {
      readme: chosen,
      example: chosen,
      license: v.expect.licenseFile ? "earned" : "missing",
    });
  });
}
