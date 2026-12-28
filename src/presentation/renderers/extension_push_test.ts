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
import { stripAnsiCode } from "@std/fmt/colors";
import type { FindingsReport } from "./extension_findings_report.ts";
import { remediationFor } from "../../domain/extensions/extension_rule_catalog.ts";
import { evaluateVersionExists } from "../../domain/extensions/extension_publish_checks.ts";
import type {
  ApiCallRecord,
  RegistryCheckResult,
} from "../../domain/extensions/extension_publish_checks.ts";
import type {
  ExtensionPushEvent,
  ExtensionPushResolvedData,
} from "../../libswamp/extensions/push.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  type AcceptedWarnings,
  createExtensionPushRenderer,
  type ExtensionPushRenderer,
} from "./extension_push.ts";

await initializeLogging({});

function resolved(
  visibility: "public" | "private" | "default",
): ExtensionPushResolvedData {
  return {
    name: "@test/ext",
    version: "2026.09.16.1",
    visibility,
    license: null,
    description: undefined,
    repository: undefined,
    releaseNotes: undefined,
    models: [],
    workflowFiles: [],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    auditSinks: [],
    eventSources: [],
    skills: [],
    apps: [],
    additionalFiles: [],
    platforms: [],
    labels: [],
    dependencies: [],
  };
}

const ROOT = SEPARATOR === "\\" ? "C:\\" : "/";
/** The author runs the push from `work`; the repo is a sibling of it. */
const PATHS = {
  cwd: join(ROOT, "home", "author", "work"),
  repoDir: join(ROOT, "home", "author", "repo"),
  manifestDir: join(ROOT, "home", "author", "repo", "extensions"),
};

const dryRunBase = {
  name: "@test/ext",
  version: "2026.09.16.1",
  archiveSize: 100,
  visibility: "public" as const,
  contentHash: undefined,
  registryChecks: [],
  apiCalls: [],
};

for (const visibility of ["public", "private", "default"] as const) {
  for (const mode of ["log", "json"] as const) {
    Deno.test(`extensionPushRenderer: ${mode} preview and dry run show requested ${visibility}`, async () => {
      const renderer = createExtensionPushRenderer(mode, PATHS);
      const logs = await capture(() => {
        renderer.renderResolved(resolved(visibility));
        renderer.renderDryRun({ ...dryRunBase, visibility });
      });
      if (mode === "json") {
        assertEquals(logs.length, 1);
        const doc = JSON.parse(logs[0]);
        assertEquals(doc.resolved.visibility, visibility);
        assertEquals(doc.visibility, visibility);
        assertEquals(doc.status, "dry_run");
      } else {
        const expected = visibility === "private"
          ? "Requested visibility: private"
          : visibility === "public"
          ? "Requested visibility: public (registry default; existing visibility preserved)"
          : "Requested visibility: default (registry decides)";
        const matching = logs.filter((line) => line.includes(expected));
        assertEquals(matching.length, 1);
        assertStringIncludes(matching[0], "extension·push:");
      }
    });
  }
}

for (const license of ["MIT", null]) {
  for (const mode of ["log", "json"] as const) {
    Deno.test(`extensionPushRenderer: ${mode} preview shows the declared license (${license})`, async () => {
      const renderer = createExtensionPushRenderer(mode, PATHS);
      const logs = await capture(() => {
        renderer.renderResolved({ ...resolved("default"), license });
        renderer.renderDryRun({ ...dryRunBase });
      });
      if (mode === "json") {
        assertEquals(JSON.parse(logs[0]).resolved.license, license);
      } else {
        const expected = license === null
          ? "License: none declared"
          : `License: "${license}"`;
        assertEquals(
          logs.filter((line) => line.includes(expected)).length,
          1,
        );
      }
    });
  }
}

Deno.test("extensionPushRenderer: log preview and summary count behaviors in behavior words", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => {
    renderer.renderResolved({
      ...resolved("default"),
      models: [{ type: "@test/thing", fileName: "thing.ts" }],
    });
    renderer.handlers().completed(completedEvent);
  });
  const output = logs.join("\n");
  assertStringIncludes(output, "Behaviors (1):");
  assertStringIncludes(output, "Behaviors: 1");
  assert(!output.includes("Models"));
});

Deno.test("extensionPushRenderer: a non-SPDX license warning is a log warning and a warnings.license entry", async () => {
  const warning = {
    license: "Swampy-1.0",
    reason: "unknown-license" as const,
    term: "Swampy-1.0",
    message:
      'License "Swampy-1.0" in manifest.yaml is not a valid SPDX expression, so it earns no quality points: "Swampy-1.0" is not on the SPDX License List (https://spdx.org/licenses/).',
    violations: [],
  };
  const log = await capture(() =>
    createExtensionPushRenderer("log", PATHS).renderLicenseWarning(warning)
  );
  assertEquals(
    log.filter((l) => l.includes("is not a valid SPDX expression")).length,
    1,
  );
  const json = await capture(() => {
    const renderer = createExtensionPushRenderer("json", PATHS);
    renderer.renderResolved({ ...resolved("default"), license: "Swampy-1.0" });
    renderer.renderLicenseWarning(warning);
    renderer.renderDryRun({ ...dryRunBase });
  });
  const doc = JSON.parse(json[0]);
  assertEquals(doc.status, "dry_run");
  assertEquals(doc.warnings.license, [warning]);
});

Deno.test("extensionPushRenderer: JSON success reports applied visibility", async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (message: string) => logs.push(message);
  try {
    await createExtensionPushRenderer("json").handlers().completed({
      kind: "completed",
      data: {
        name: "@test/ext",
        version: "2026.09.16.1",
        extensionId: "ext-123",
        visibility: "private",
        channel: "stable",
        archiveSize: 100,
        modelCount: 1,
        workflowCount: 0,
        bundleCount: 1,
        vaultCount: 0,
        datastoreCount: 0,
        reportCount: 0,
        webhookCount: 0,
        auditSinkCount: 0,
        eventSourceCount: 0,
        skillCount: 0,
        appCount: 0,
      },
    });
    assertEquals(JSON.parse(logs[0]).visibility, "private");
    assertStringIncludes(logs[0], "ext-123");
  } finally {
    console.log = original;
  }
});

const accepted: AcceptedWarnings = {
  safety: [{
    ruleId: "deno-command",
    file: "models/a.ts",
    line: 3,
    message: "uses Deno.Command",
  }],
  review: [
    {
      ruleId: "adversarial-review-report",
      dimension: "review",
      severity: "high",
      file: "manifest.yaml",
      message:
        "No adversarial review recorded\nWrite the report to /tmp/x.json",
    },
  ],
};

const completedEvent = {
  kind: "completed",
  data: {
    name: "@test/ext",
    version: "2026.09.16.1",
    extensionId: "ext-123",
    visibility: "public",
    channel: "stable",
    archiveSize: 100,
    modelCount: 1,
    workflowCount: 0,
    bundleCount: 1,
    vaultCount: 0,
    datastoreCount: 0,
    reportCount: 0,
    webhookCount: 0,
    auditSinkCount: 0,
    eventSourceCount: 0,
    skillCount: 0,
    appCount: 0,
  },
} as const satisfies ExtensionPushEvent;

/**
 * writeOutput and the JSON renderer use console.log, while LogTape's console
 * sink routes info, warn and error records to the matching console methods
 */
function capture(run: () => void | Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const push = (...args: unknown[]) => {
    logs.push(
      stripAnsiCode(
        args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
      ),
    );
  };
  console.log = push;
  console.info = push;
  console.warn = push;
  console.error = push;
  return Promise.resolve()
    .then(run)
    .then(() => logs)
    .finally(() => {
      console.log = original.log;
      console.info = original.info;
      console.warn = original.warn;
      console.error = original.error;
    });
}

Deno.test("extensionPushRenderer: JSON dry run carries acceptedWarnings and omits it when none", async () => {
  const renderer = createExtensionPushRenderer("json");
  const base = dryRunBase;
  const withRecord = await capture(() =>
    renderer.renderDryRun({
      ...base,
      accepted: { warnings: accepted, waivedBy: "--yes" },
    })
  );
  const parsed = JSON.parse(withRecord[0]);
  assertEquals(parsed.acceptedWarnings, accepted);
  assertEquals(parsed.status, "dry_run");
  // The waiving flag is a log-mode detail; the document carries the record
  // under the key that shipped and nothing else about the waiver.
  assertEquals("accepted" in parsed, false);
  assertEquals("waivedBy" in parsed, false);
  assertEquals(Object.keys(parsed), [
    "status",
    "name",
    "version",
    "archiveSize",
    "visibility",
    "registryChecks",
    "apiCalls",
    "acceptedWarnings",
  ]);

  const without = await capture(() => renderer.renderDryRun(base));
  assertEquals("acceptedWarnings" in JSON.parse(without[0]), false);
});

Deno.test("extensionPushRenderer: JSON completed summary carries acceptedWarnings and omits it when none", async () => {
  const renderer = createExtensionPushRenderer("json");
  const withRecord = await capture(() =>
    renderer.handlers({ accepted: { warnings: accepted, waivedBy: "--force" } })
      .completed(completedEvent)
  );
  const parsed = JSON.parse(withRecord[0]);
  assertEquals(parsed.acceptedWarnings, accepted);
  assertEquals(parsed.extensionId, "ext-123");
  assertEquals("waivedBy" in parsed, false);

  const without = await capture(() =>
    renderer.handlers().completed(completedEvent)
  );
  assertEquals("acceptedWarnings" in JSON.parse(without[0]), false);
});

Deno.test("extensionPushRenderer: log dry run lists accepted warnings after the summary, naming --yes", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: { warnings: accepted, waivedBy: "--yes" },
    })
  );
  const output = logs.join("\n");
  const headerAt = output.indexOf("Accepted 2 warnings with --yes:");
  assertEquals(headerAt > output.indexOf("No API calls were made."), true);
  assertStringIncludes(output, "models/a.ts");
  assertStringIncludes(output, "No adversarial review recorded");
  assertEquals(output.includes("Write the report to"), false);
});

Deno.test("extensionPushRenderer: log completed summary lists accepted warnings, singular when one, naming --force", async () => {
  const renderer = createExtensionPushRenderer("log");
  const one: AcceptedWarnings = { safety: accepted.safety, review: [] };
  const logs = await capture(() =>
    renderer.handlers({ accepted: { warnings: one, waivedBy: "--force" } })
      .completed(completedEvent)
  );
  const output = logs.join("\n");
  assertStringIncludes(output, 'Pushed "@test/ext@2026.09.16.1"');
  assertStringIncludes(output, "Accepted 1 warning with --force:");
  assertStringIncludes(output, "models/a.ts");
});

const notAuditedWarning = {
  dependency: "leftpad",
  message: "not audited: OSV lookup failed (HTTP 503)",
  cause: "not-audited" as const,
  notAuditedFix: "outage" as const,
};

Deno.test("extensionPushRenderer: JSON dry run records unaudited dependencies under acceptedWarnings.dependencyTrust and warnings.dependencyTrust", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const withDeps: AcceptedWarnings = {
    ...accepted,
    dependencyTrust: [notAuditedWarning],
  };
  const logs = await capture(() => {
    renderer.renderDependencyTrustWarnings([
      { dependency: "tiny", message: "low weekly downloads (10 < 1000)" },
      notAuditedWarning,
    ]);
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: { warnings: withDeps, waivedBy: "--yes" },
    });
  });
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.acceptedWarnings.dependencyTrust, [notAuditedWarning]);
  assertEquals(doc.warnings.dependencyTrust[1], notAuditedWarning);
  assertEquals("cause" in doc.warnings.dependencyTrust[0], false);
});

Deno.test("extensionPushRenderer: log prints unaudited dependencies in their own block and counts them in the accepted record", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => {
    renderer.renderDependencyTrustWarnings([
      { dependency: "tiny", message: "low weekly downloads (10 < 1000)" },
      notAuditedWarning,
    ]);
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: {
        warnings: { ...accepted, dependencyTrust: [notAuditedWarning] },
        waivedBy: "--yes",
      },
    });
  });
  const output = logs.join("\n");
  const notAuditedAt = output.indexOf(
    "Dependencies not audited (re-run when OSV, npm and JSR are reachable; --yes accepts):",
  );
  const advisoryAt = output.indexOf(
    "Dependency trust warnings (non-blocking):",
  );
  assertEquals(notAuditedAt >= 0, true);
  assertEquals(advisoryAt > notAuditedAt, true);
  assertEquals(
    output.slice(notAuditedAt, advisoryAt).includes("low weekly downloads"),
    false,
  );
  const headerAt = output.indexOf("Accepted 3 warnings with --yes:");
  assertEquals(headerAt >= 0, true);
  assertStringIncludes(
    output.slice(headerAt),
    "OSV lookup failed (HTTP 503)",
  );
});

Deno.test("extensionPushRenderer: the not-audited block says re-run only when every dependency is down to an outage", async () => {
  const specifier = {
    dependency: "ms",
    message: "not audited: npm lists no version 99.0.0",
    cause: "not-audited" as const,
    notAuditedFix: "specifier" as const,
  };
  for (
    const [warnings, header] of [
      [[specifier], "Dependencies not audited (--yes accepts):"],
      [
        [notAuditedWarning, specifier],
        "Dependencies not audited (--yes accepts):",
      ],
      [
        [notAuditedWarning],
        "Dependencies not audited (re-run when OSV, npm and JSR are reachable; --yes accepts):",
      ],
    ] as const
  ) {
    const renderer = createExtensionPushRenderer("log", PATHS);
    const output = (await capture(() => {
      renderer.renderDependencyTrustWarnings([...warnings]);
    })).join("\n");
    assertStringIncludes(output, header);
    assertEquals(
      output.includes("re-run"),
      header.includes("re-run"),
    );
  }
});

Deno.test("extensionPushRenderer: log prints only the not-audited block when every dependency warning is unaudited", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() =>
    renderer.renderDependencyTrustWarnings([notAuditedWarning])
  );
  const output = logs.join("\n");
  assertStringIncludes(output, "Dependencies not audited");
  assertEquals(output.includes("Dependency trust warnings"), false);
});

const looseWarning = {
  dependency: "express",
  message:
    "npm:express@^4.18.0 is a range; audited 4.21.1, the version this push resolves",
  cause: "loose-specifier" as const,
};

Deno.test("extensionPushRenderer: log prints shipped-version findings in their own block, apart from advisory ones", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() =>
    renderer.renderDependencyTrustWarnings([
      { dependency: "tiny", message: "low weekly downloads (10 < 1000)" },
      looseWarning,
      notAuditedWarning,
    ])
  );
  const output = logs.join("\n");
  const notAuditedAt = output.indexOf("Dependencies not audited");
  const shippedAt = output.indexOf("Dependency warnings (--yes accepts):");
  const advisoryAt = output.indexOf(
    "Dependency trust warnings (non-blocking):",
  );
  assertEquals(notAuditedAt >= 0 && shippedAt > notAuditedAt, true);
  assertEquals(advisoryAt > shippedAt, true);
  assertStringIncludes(
    output.slice(shippedAt, advisoryAt),
    "npm:express@^4.18.0 is a range; audited 4.21.1",
  );
  assertEquals(
    output.slice(shippedAt, advisoryAt).includes("low weekly downloads"),
    false,
  );
});

Deno.test("extensionPushRenderer: JSON keeps each shipped-version finding's cause", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() => {
    renderer.renderDependencyTrustWarnings([looseWarning]);
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: {
        warnings: { ...accepted, dependencyTrust: [looseWarning] },
        waivedBy: "--yes",
      },
    });
  });
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.warnings.dependencyTrust, [looseWarning]);
  assertEquals(doc.acceptedWarnings.dependencyTrust, [looseWarning]);
});

Deno.test("extensionPushRenderer: log summaries say nothing about acceptance when none", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(async () => {
    renderer.renderDryRun(dryRunBase);
    await renderer.handlers().completed(completedEvent);
  });
  assertEquals(logs.join("\n").includes("Accepted"), false);
});

const checks: RegistryCheckResult[] = [
  { name: "authentication", status: "passed", message: "Signed in as seth." },
  {
    name: "reserved-collective",
    status: "passed",
    message:
      'Collective "@swamp" is reserved; membership verified by the registry.',
  },
  {
    name: "collective-membership",
    status: "not-run",
    message: "authentication failed",
    cause: "authentication-failed",
  },
  {
    name: "private-entitlement",
    status: "failed",
    message: `Collective "@test"'s 30-day free trial has ended. ` +
      "Private extensions need a paid plan; upgrade at https://swamp-club.com/o/test/billing.",
  },
  {
    name: "version-exists",
    status: "failed",
    message: "Version 2026.09.16.1 already exists for @test/ext.",
  },
];

const calls: ApiCallRecord[] = [
  {
    service: "registry",
    method: "GET",
    url: "https://swamp-club.com/api/whoami",
    outcome: "ok",
    status: 200,
  },
  {
    service: "osv",
    method: "POST",
    url: "https://api.osv.dev/v1/query",
    outcome: "error",
  },
];

Deno.test("extensionPushRenderer: JSON dry run carries contentHash, registryChecks and apiCalls in the dry_run document", async () => {
  const renderer = createExtensionPushRenderer("json");
  const logs = await capture(() =>
    renderer.renderDryRun({
      ...dryRunBase,
      contentHash: "deadbeef",
      registryChecks: checks,
      apiCalls: calls,
    })
  );
  const parsed = JSON.parse(logs[0]);
  assertEquals(Object.keys(parsed), [
    "status",
    "name",
    "version",
    "archiveSize",
    "visibility",
    "contentHash",
    "registryChecks",
    "apiCalls",
  ]);
  assertEquals(parsed.contentHash, "deadbeef");
  assertEquals(parsed.registryChecks, checks);
  assertEquals(parsed.apiCalls, calls);
  assertEquals(parsed.status, "dry_run");
});

Deno.test("extensionPushRenderer: JSON dry run carries the channels on the version-exists row only", async () => {
  const versionExists = evaluateVersionExists({
    extensionName: "@test/ext",
    version: "2026.09.16.1",
    published: { version: "2026.09.16.1", channel: "beta" },
    requestedChannel: "stable",
  });
  const renderer = createExtensionPushRenderer("json");
  const logs = await capture(() =>
    renderer.renderDryRun({
      ...dryRunBase,
      registryChecks: [checks[0], versionExists],
      apiCalls: [],
    })
  );
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.registryChecks[0], checks[0]);
  assertEquals(parsed.registryChecks[1], {
    name: "version-exists",
    status: "failed",
    message:
      "Version 2026.09.16.1 already exists for @test/ext on channel 'beta'. " +
      "To move it to 'stable' without re-publishing, run: " +
      "swamp extension promote @test/ext 2026.09.16.1 --channel stable",
    existingChannel: "beta",
    requestedChannel: "stable",
  });
});

Deno.test("extensionPushRenderer: log dry run names the existing channel on the version-exists row", async () => {
  const versionExists = evaluateVersionExists({
    extensionName: "@test/ext",
    version: "2026.09.16.1",
    published: { version: "2026.09.16.1", channel: "beta" },
    requestedChannel: "stable",
  });
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.renderDryRun({
      ...dryRunBase,
      registryChecks: [versionExists],
      apiCalls: [],
    })
  );
  assertStringIncludes(
    stripAnsiCode(logs.join("\n")),
    "version exists: failed — Version 2026.09.16.1 already exists for @test/ext on channel 'beta'.",
  );
});

Deno.test("extensionPushRenderer: log dry run prints the content hash, each check's verdict and the calls made", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.renderDryRun({
      ...dryRunBase,
      contentHash: "deadbeef",
      registryChecks: checks,
      apiCalls: calls,
    })
  );
  const output = logs.map(stripAnsiCode).join("\n");
  assertStringIncludes(output, 'Content hash: "deadbeef"');
  assertStringIncludes(output, "Registry checks:");
  assertStringIncludes(output, "authentication: passed — Signed in as seth.");
  assertStringIncludes(
    output,
    "collective membership: not run — authentication failed",
  );
  assertStringIncludes(
    output,
    `private entitlement: failed — Collective "@test"'s 30-day free trial has ended. ` +
      "Private extensions need a paid plan; upgrade at https://swamp-club.com/o/test/billing.",
  );
  assertStringIncludes(
    output,
    "version exists: failed — Version 2026.09.16.1 already exists for @test/ext.",
  );
  assertStringIncludes(output, "API calls made (2):");
  assertStringIncludes(
    output,
    "registry: GET https://swamp-club.com/api/whoami ok (200)",
  );
  assertStringIncludes(output, "osv: POST https://api.osv.dev/v1/query error");
  assertEquals(output.includes("No API calls were made."), false);
});

Deno.test("extensionPushRenderer: log dry run says no API calls were made only when the list is empty", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() => renderer.renderDryRun(dryRunBase));
  const output = logs.map(stripAnsiCode).join("\n");
  assertStringIncludes(output, "No API calls were made.");
  assertEquals(output.includes("Registry checks:"), false);
  assertEquals(output.includes("Content hash:"), false);
});

const MODEL_B = join(PATHS.manifestDir, "models", "b.ts");
const REVIEW_JSON = join(ROOT, "tmp", "review.json");

const report: FindingsReport = {
  declaredAcceptances: {
    accepted: [{
      ruleId: "credentials-sensitive-field",
      file: "models/a.ts",
      line: 2,
      reason: "reference to a Secret, not a secret",
      source: "inline",
      message: "looks like a secret",
    }, {
      ruleId: "deno-command",
      file: "models/c.ts",
      line: 5,
      source: "inline",
      message: "uses Deno.Command",
    }],
    generated: { by: "codegen", source: "spec.yaml", commit: "abc" },
  },
  unresolvedWarnings: [{
    ruleId: "deno-command",
    file: MODEL_B,
    line: 9,
    message: "Line 9 uses Deno.Command() to spawn subprocesses.",
    remediation: "Prefer swamp's own primitives.",
    acceptance: {
      form: "comment",
      file: MODEL_B,
      line: 9,
      position: "line-above",
      text: "// swamp-quality-ignore deno-command",
    },
  }, {
    ruleId: "ipv4-address-literals",
    file: join(PATHS.manifestDir, "docs", "hosts.txt"),
    line: 3,
    message: "IPv4 literal 10.0.0.1",
    acceptance: {
      form: "sidecar",
      file: join(PATHS.manifestDir, "quality.yaml"),
      entry: { rule: "ipv4-address-literals", file: "docs/hosts.txt" },
    },
  }, {
    ruleId: "adversarial-review-report",
    file: REVIEW_JSON,
    message: "No adversarial review recorded",
    remediation: "Run the adversarial review.",
  }],
};

Deno.test("extensionPushRenderer: JSON dry run and completed documents carry declaredAcceptances and unresolvedWarnings beside acceptedWarnings", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(async () => {
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: { warnings: accepted, waivedBy: "--yes" },
      report,
    });
    await renderer.handlers({ report }).completed(completedEvent);
  });
  const dryRun = JSON.parse(logs[0]);
  assertEquals(dryRun.status, "dry_run");
  assertEquals(dryRun.acceptedWarnings, accepted);
  assertEquals(dryRun.declaredAcceptances, report.declaredAcceptances);
  assertEquals(dryRun.unresolvedWarnings, report.unresolvedWarnings);
  assertEquals(dryRun.unresolvedWarnings[2].acceptance, undefined);
  assertEquals("forNextTime" in dryRun, false);
  const completed = JSON.parse(logs[1]);
  assertEquals("acceptedWarnings" in completed, false);
  assertEquals(completed.declaredAcceptances, report.declaredAcceptances);
  assertEquals(completed.unresolvedWarnings, report.unresolvedWarnings);
});

Deno.test("extensionPushRenderer: JSON documents omit declaredAcceptances and unresolvedWarnings when the report is empty", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(async () => {
    renderer.renderDryRun({ ...dryRunBase, report: {} });
    await renderer.handlers({ report: {} }).completed(completedEvent);
  });
  for (const doc of logs.map((l) => JSON.parse(l))) {
    assertEquals("declaredAcceptances" in doc, false);
    assertEquals("unresolvedWarnings" in doc, false);
  }
});

Deno.test("extensionPushRenderer: log dry run and completed summaries print the accepted and unresolved blocks after the summary", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(async () => {
    renderer.renderDryRun({ ...dryRunBase, report });
    await renderer.handlers({ report }).completed(completedEvent);
  });
  const output = logs.join("\n");
  const acceptedAt = output.indexOf("Accepted warnings:");
  const unresolvedAt = output.indexOf("Unresolved warnings:");
  assertEquals(acceptedAt > output.indexOf("No API calls were made."), true);
  assertEquals(unresolvedAt > acceptedAt, true);
  assertEquals(output.includes("For next time:"), false);
  assertStringIncludes(output, "generated by codegen from spec.yaml at abc");
  const ext = ["..", "repo", "extensions"].join(SEPARATOR);
  assertStringIncludes(
    output,
    `credentials-sensitive-field — ${
      join(ext, "models", "a.ts")
    }:2: reference to a Secret, not a secret`,
  );
  assertStringIncludes(
    output,
    `deno-command — ${join(ext, "models", "c.ts")}:5\n`,
  );
  assertStringIncludes(
    output,
    `deno-command — ${join(ext, "models", "b.ts")}:9: Line 9 uses`,
  );
  assertStringIncludes(output, "    fix: Prefer swamp's own primitives.");
  assertStringIncludes(
    output,
    "    or accept on the line above: // swamp-quality-ignore deno-command",
  );
  assertStringIncludes(
    output,
    "    or accept in quality.yaml: { rule: ipv4-address-literals, file: docs/hosts.txt }",
  );
  const reviewAt = output.indexOf(`adversarial-review-report — ${REVIEW_JSON}`);
  assertEquals(reviewAt > 0, true);
  const secondBlock = output.indexOf("Unresolved warnings:", reviewAt);
  assertEquals(
    output.slice(reviewAt, secondBlock).includes("or accept"),
    false,
  );
  assertEquals(output.split("Unresolved warnings:").length, 3);
});

Deno.test("extensionPushRenderer: log report prints braces in messages, remediation and reasons verbatim", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const braces: FindingsReport = {
    declaredAcceptances: {
      accepted: [{
        ruleId: "schema-strictness",
        file: "models/a.ts",
        line: 2,
        reason: "the {id} shape is validated by the {caller}",
        source: "inline",
        message: "Uses `z.object({}).passthrough()`",
      }],
    },
    unresolvedWarnings: [{
      ruleId: "credentials-sensitive-field",
      file: MODEL_B,
      line: 4,
      message:
        'Field on line "z.object({ apiKey: z.string() })" looks like a secret',
      remediation: remediationFor("credentials-sensitive-field"),
      acceptance: {
        form: "comment",
        file: MODEL_B,
        line: 4,
        position: "line-above",
        text: "// swamp-quality-ignore credentials-sensitive-field",
      },
    }],
  };
  const logs = await capture(() =>
    renderer.renderDryRun({ ...dryRunBase, report: braces })
  );
  const output = logs.join("\n");
  assertStringIncludes(output, "the {id} shape is validated by the {caller}");
  assertStringIncludes(output, "z.object({ apiKey: z.string() })");
  assertStringIncludes(output, ".meta({ sensitive: true })");
  assertEquals(output.includes("undefined"), false);
});

function populated(): ExtensionPushResolvedData {
  return {
    ...resolved("default"),
    description: "First line\nSecond line with {braces}",
    repository: "https://example.com/ext",
    releaseNotes: "Fixed a thing",
    models: [{
      type: "@test/ext",
      fileName: join("extensions", "models", "m.ts"),
      globalArguments: [
        { name: "text", type: "string", required: true, description: "" },
        { name: "note", type: "string", required: false, description: "" },
      ],
    }],
    workflowFiles: [join("extensions", "workflows", "w.yaml")],
    vaults: [
      {
        type: "@test/vault",
        name: "Named",
        fileName: join("extensions", "vaults", "v.ts"),
        configFields: [{
          name: "token",
          type: "string",
          required: false,
          description: "",
        }],
      },
      { type: "@test/vault2", fileName: join("extensions", "vaults", "u.ts") },
    ],
    datastores: [{
      type: "@test/store",
      fileName: join("extensions", "datastores", "d.ts"),
      configFields: [{
        name: "bucket",
        type: "string",
        required: true,
        description: "",
      }],
    }],
    reports: [
      {
        name: "@test/ext/summary",
        scope: "method",
        fileName: join("extensions", "reports", "r.ts"),
      },
      {
        name: "@test/ext/plain",
        fileName: join("extensions", "reports", "p.ts"),
      },
    ],
    webhooks: [{
      type: "@test/hook",
      name: "Hook",
      fileName: join("extensions", "webhooks", "h.ts"),
    }],
    skills: [{ name: "ext-skill", fileCount: 2 }],
    additionalFiles: ["README.md"],
    platforms: ["linux"],
    labels: ["a", "b"],
    dependencies: ["@test/dep"],
  };
}

const skeleton = {
  extension: "@test/ext",
  version: "2026.09.16.1",
  reviewedAt: "<ISO-8601 timestamp>",
  dimensions: [{ id: "security", verdict: "pending" as const, note: "" }],
};

const reviewWarning = {
  ruleId: "adversarial-review-report",
  dimension: "Adversarial review",
  severity: "medium" as const,
  file: join(ROOT, "tmp", "swamp-extension-review", "r.json"),
  message: "No adversarial review recorded",
  skeleton,
};

const safetyWarning = {
  ruleId: "deno-command",
  file: join(PATHS.repoDir, "extensions", "models", "m.ts"),
  line: 3,
  message: "uses Deno.Command",
};

Deno.test("extensionPushRenderer: log output never prints adjacent or empty interpolations (swamp-club#3017, swamp-club#3118)", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(async () => {
    renderer.renderResolved(populated());
    renderer.renderReviewRuleWarnings([reviewWarning]);
    renderer.renderSafetyWarnings([safetyWarning]);
    renderer.renderDryRun({
      ...dryRunBase,
      accepted: { warnings: accepted, waivedBy: "--yes" },
    });
    await renderer.handlers().completed(completedEvent);
  });
  const output = logs.join("\n");
  assertEquals(output.includes('""'), false, output);
  assertEquals(logs.some((line) => line.trimEnd().endsWith('" +')), false);

  assertStringIncludes(output, 'Extension: "@test/ext@2026.09.16.1"');
  assertStringIncludes(output, '"text": "string"\n');
  assertStringIncludes(output, '"note": "string" (optional)');
  assertStringIncludes(output, '"token": "string" (optional)');
  assertStringIncludes(output, '"bucket": "string"\n');
  assertStringIncludes(output, '"@test/vault" - "Named" (');
  assertStringIncludes(output, '"@test/vault2" (');
  assertStringIncludes(output, '"@test/ext/summary" ["method"] (');
  assertStringIncludes(output, '"@test/ext/plain" (');
  assertStringIncludes(output, 'Dry run complete for "@test/ext@2026.09.16.1"');
  assertStringIncludes(output, 'Pushed "@test/ext@2026.09.16.1"');
});

Deno.test("extensionPushRenderer: log prints a multi-line description as plain lines, braces verbatim", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => renderer.renderResolved(populated()));
  const at = logs.findIndex((line) => line.endsWith("Description:"));
  assertEquals(at >= 0, true);
  assertEquals(logs[at + 1].endsWith("  First line"), true);
  assertEquals(logs[at + 2].endsWith("  Second line with {braces}"), true);
  assertStringIncludes(logs.join("\n"), 'Release Notes: "Fixed a thing"');
});

Deno.test("extensionPushRenderer: log marks sensitive arguments, required or optional", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const data = populated();
  data.models[0].globalArguments = [
    { name: "url", type: "string", required: true, description: "" },
    {
      name: "token",
      type: "string",
      required: true,
      description: "",
      sensitive: true,
    },
    {
      name: "backup",
      type: "string",
      required: false,
      description: "",
      sensitive: true,
    },
  ];
  const lines = (await capture(() => renderer.renderResolved(data)))
    .map((line) => line.trimEnd());
  assertEquals(lines.some((l) => l.endsWith('"url": "string"')), true);
  assertEquals(
    lines.some((l) => l.endsWith('"token": "string" (sensitive)')),
    true,
  );
  assertEquals(
    lines.some((l) => l.endsWith('"backup": "string" (optional, sensitive)')),
    true,
  );
});

Deno.test("extensionPushRenderer: log prints an argument without a type as its name alone", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const data = populated();
  data.models[0].globalArguments = [
    { name: "verifier", type: "", required: true, description: "" },
    { name: "receipt", type: "", required: false, description: "" },
  ];
  const lines = (await capture(() => renderer.renderResolved(data)))
    .map((line) => line.trimEnd());
  assertEquals(lines.some((l) => l.endsWith(' "verifier"')), true);
  assertEquals(lines.some((l) => l.endsWith(' "receipt" (optional)')), true);
});

Deno.test("extensionPushRenderer: log prints quality output one plain line per line", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() =>
    renderer.renderQualityErrors([{
      check: "lint",
      output:
        "error[require-await]: no await\n  --> a.ts:1:1\nFound 1 problem\n",
    }])
  );
  const output = logs.join("\n");
  assertEquals(logs.some((line) => line.trimEnd().endsWith('" +')), false);
  assertStringIncludes(output, "    error[require-await]: no await");
  assertStringIncludes(output, "      --> a.ts:1:1");
  assertStringIncludes(output, "    Found 1 problem");
});

Deno.test("extensionPushRenderer: log names static imports, not fmt, when only dynamic imports failed", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() =>
    renderer.renderQualityErrors([{
      check: "dynamic-import",
      output: "a.ts:1: Dynamic import() is not supported in extensions.",
    }])
  );
  const output = logs.join("\n");
  assertStringIncludes(
    output,
    "Replace each dynamic import() with a static top-level import.",
  );
  assertEquals(output.includes("swamp extension fmt"), false);
});

Deno.test("extensionPushRenderer: JSON carries a dynamic-import failure only under errors.quality", async () => {
  const issues = [{
    check: "dynamic-import" as const,
    output: "a.ts:1: Dynamic import() is not supported in extensions.",
  }];
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() => renderer.renderQualityErrors(issues));
  assertEquals(logs.length, 1);
  assertEquals(JSON.parse(logs[0]), {
    status: "blocked",
    errors: { quality: issues },
  });
});

Deno.test("extensionPushRenderer: log prints file paths relative to cwd, absolute when only the root is shared", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => {
    renderer.renderResolved(populated());
    renderer.renderReviewRuleWarnings([
      reviewWarning,
      { ...reviewWarning, ruleId: "x", file: "(manifest)" },
    ]);
    renderer.renderSafetyWarnings([safetyWarning]);
  });
  const output = logs.join("\n");
  const sibling = join("..", "repo", "extensions", "models", "m.ts");
  assertStringIncludes(output, `"@test/ext" (${JSON.stringify(sibling)})`);
  assertStringIncludes(output, `${JSON.stringify(`${sibling}:3`)}`);
  assertStringIncludes(output, JSON.stringify(join("..", "repo", "README.md")));
  // The review report lives under the temp dir: only the root is shared.
  assertStringIncludes(output, JSON.stringify(reviewWarning.file));
  assertStringIncludes(output, '"(manifest)"');
});

Deno.test("extensionPushRenderer: log hides the requested-visibility line below the log level", async () => {
  try {
    await initializeLogging({ logLevel: "error", _reset: true });
    const renderer = createExtensionPushRenderer("log", PATHS);
    const logs = await capture(() =>
      renderer.renderResolved(resolved("private"))
    );
    assertEquals(
      logs.some((line) => line.includes("Requested visibility")),
      false,
    );
  } finally {
    await initializeLogging({ _reset: true });
  }
});

Deno.test("extensionPushRenderer: JSON dry run is one document with resolved, warnings and status as fields", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() => {
    renderer.renderResolved(populated());
    renderer.renderReviewRuleWarnings([reviewWarning]);
    renderer.renderSafetyWarnings([safetyWarning]);
    renderer.renderDependencyTrustWarnings([]);
    renderer.renderVersionDriftWarnings([{ check: "lint", output: "drift" }]);
    renderer.renderDryRun(dryRunBase);
  });
  assertEquals(logs.length, 1);
  const doc = JSON.parse(logs[0]);
  assertEquals(Object.keys(doc).slice(0, 3), [
    "status",
    "resolved",
    "warnings",
  ]);
  assertEquals(doc.status, "dry_run");
  assertEquals(Object.keys(doc.warnings), ["review", "safety", "versionDrift"]);
  assertEquals(doc.warnings.review[0].skeleton, skeleton);
  assertEquals(doc.warnings.review[0].file, reviewWarning.file);
  assertEquals(doc.warnings.safety[0], safetyWarning);
  assertEquals(
    doc.resolved.models[0].fileName,
    join(PATHS.repoDir, "extensions", "models", "m.ts"),
  );
  assertEquals(doc.resolved.workflowFiles, [
    join(PATHS.repoDir, "extensions", "workflows", "w.yaml"),
  ]);
  assertEquals(doc.resolved.additionalFiles, [
    join(PATHS.repoDir, "README.md"),
  ]);
});

Deno.test("extensionPushRenderer: JSON omits warnings when every family is empty", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() => {
    renderer.renderResolved(resolved("default"));
    renderer.renderDryRun(dryRunBase);
  });
  assertEquals("warnings" in JSON.parse(logs[0]), false);
});

Deno.test("extensionPushRenderer: JSON push is one document with status pushed", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(async () => {
    renderer.renderResolved(resolved("default"));
    renderer.renderSafetyWarnings([safetyWarning]);
    await renderer.handlers().completed(completedEvent);
  });
  assertEquals(logs.length, 1);
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.status, "pushed");
  assertEquals(doc.resolved.name, "@test/ext");
  assertEquals(doc.warnings.safety, [safetyWarning]);
  assertEquals(doc.extensionId, "ext-123");
});

Deno.test("extensionPushRenderer: JSON failed push writes its document, then throws", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  let thrown: unknown;
  const logs = await capture(async () => {
    renderer.renderResolved(resolved("default"));
    try {
      await renderer.handlers().error({
        kind: "error",
        error: { code: "push_failed", message: "upload refused" },
      });
    } catch (error) {
      thrown = error;
    }
  });
  assertEquals(logs.length, 1);
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.status, "failed");
  assertEquals(doc.resolved.name, "@test/ext");
  assertEquals((thrown as Error).message, "upload refused");
});

Deno.test("extensionPushRenderer: JSON blocked prepare is one document naming the error family", async () => {
  for (
    const [render, family] of [
      [
        (r: ExtensionPushRenderer) => r.renderReviewRuleErrors([reviewWarning]),
        "review",
      ],
      [
        (r: ExtensionPushRenderer) => r.renderSafetyErrors([safetyWarning]),
        "safety",
      ],
      [
        (r: ExtensionPushRenderer) =>
          r.renderQualityErrors([{ check: "lint", output: "x" }]),
        "quality",
      ],
      [
        (r: ExtensionPushRenderer) =>
          r.renderUpgradeChainErrors([{ check: "lint", output: "x" }]),
        "upgradeChain",
      ],
      [
        (r: ExtensionPushRenderer) =>
          r.renderCompilationErrors([{ file: "a.ts", error: "x" }]),
        "compilation",
      ],
      [
        (r: ExtensionPushRenderer) => r.renderDependencyTrustErrors([]),
        "dependencyTrust",
      ],
      [
        (r: ExtensionPushRenderer) => r.renderCollectiveErrors("@test", []),
        "collective",
      ],
    ] as const
  ) {
    const renderer = createExtensionPushRenderer("json", PATHS);
    const logs = await capture(() => render(renderer));
    assertEquals(logs.length, 1, family);
    const doc = JSON.parse(logs[0]);
    assertEquals(doc.status, "blocked");
    assertEquals(Object.keys(doc.errors), [family]);
  }
});

Deno.test("extensionPushRenderer: log prints a file outside the pushed content absolute even when it shares more than the root with cwd", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const report = join(ROOT, "home", "author", "tmp", "review.json");
  const logs = await capture(() =>
    renderer.renderReviewRuleWarnings([{ ...reviewWarning, file: report }])
  );
  assertStringIncludes(logs.join("\n"), JSON.stringify(report));
});

Deno.test("extensionPushRenderer: JSON renderUnfinished writes a failed document only when the run wrote none", async () => {
  const unfinished = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() => {
    unfinished.renderResolved(resolved("default"));
    unfinished.renderSafetyWarnings([safetyWarning]);
    unfinished.renderUnfinished();
  });
  assertEquals(logs.length, 1);
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.status, "failed");
  assertEquals(doc.resolved.name, "@test/ext");
  assertEquals(doc.warnings.safety, [safetyWarning]);

  const finished = createExtensionPushRenderer("json", PATHS);
  const after = await capture(() => {
    finished.renderDryRun(dryRunBase);
    finished.renderUnfinished();
  });
  assertEquals(after.length, 1);
  assertEquals(JSON.parse(after[0]).status, "dry_run");
});

Deno.test("extensionPushRenderer: log renderUnfinished prints nothing", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => renderer.renderUnfinished());
  assertEquals(logs, []);
});

Deno.test("extensionPushRenderer: log prints CRLF output without trailing carriage returns", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() =>
    renderer.renderUpgradeChainErrors([{
      check: "lint",
      output: "first\r\nsecond\r\n",
    }])
  );
  assertEquals(logs.some((line) => line.includes("\r")), false);
  assertEquals(logs.filter((line) => line.endsWith("  first")).length, 1);
  assertEquals(logs.filter((line) => line.endsWith("  second")).length, 1);
});

const registryWarning =
  "contentMetadata was rejected (model {a} has too many methods); the registry listing was extracted from the archive instead";
const completedWithRegistryWarnings = {
  kind: "completed",
  data: {
    ...completedEvent.data,
    registryWarnings: { messages: [registryWarning, "two"], omitted: 0 },
  },
} satisfies ExtensionPushEvent;

Deno.test("extensionPushRenderer: log completed summary prints registry warnings after the counts with their total, braces verbatim", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.handlers().completed(completedWithRegistryWarnings)
  );
  const header = logs.findIndex((l) =>
    l.includes("Pushed, but the registry reported 2 warnings:")
  );
  assert(header > logs.findIndex((l) => l.includes("Bundles: 1")));
  assertStringIncludes(logs[header + 1], `  ${registryWarning}`);
  assertStringIncludes(logs[header + 2], "  two");
  assertEquals(logs.some((l) => l.includes("omitted")), false);
});

Deno.test("extensionPushRenderer: log completed summary prints registry warnings last, after the accepted warnings", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.handlers({ accepted: { warnings: accepted, waivedBy: "--yes" } })
      .completed(completedWithRegistryWarnings)
  );
  const acceptedAt = logs.findIndex((l) =>
    l.includes("Accepted 2 warnings with --yes:")
  );
  const registryAt = logs.findIndex((l) =>
    l.includes("Pushed, but the registry reported 2 warnings:")
  );
  assert(acceptedAt >= 0);
  assert(registryAt > acceptedAt);
  assertStringIncludes(logs[logs.length - 1], "  two");
});

for (
  const [omitted, line] of [
    [1, "  1 more registry warning omitted"],
    [4, "  4 more registry warnings omitted"],
  ] as const
) {
  Deno.test(`extensionPushRenderer: log completed summary ends the registry block with the ${omitted} omitted`, async () => {
    const renderer = createExtensionPushRenderer("log");
    const logs = await capture(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: {
          ...completedEvent.data,
          registryWarnings: { messages: ["one"], omitted },
        },
      })
    );
    const header = logs.findIndex((l) =>
      l.includes(`the registry reported ${1 + omitted} warnings:`)
    );
    assertStringIncludes(logs[header + 1], "  one");
    assertStringIncludes(logs[header + 2], line);
  });
}

Deno.test("extensionPushRenderer: log completed summary says nothing about the registry when it sent no warnings", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.handlers().completed(completedEvent)
  );
  assertEquals(logs.some((l) => l.includes("the registry reported")), false);
});

Deno.test("extensionPushRenderer: JSON push carries registry warnings as the registry family, not at the top level", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(async () => {
    renderer.renderSafetyWarnings([safetyWarning]);
    await renderer.handlers().completed(completedWithRegistryWarnings);
  });
  assertEquals(logs.length, 1);
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.status, "pushed");
  assertEquals(doc.warnings.registry, [
    { message: registryWarning },
    { message: "two" },
  ]);
  assertEquals(doc.warnings.safety, [safetyWarning]);
  assertEquals("registryWarnings" in doc, false);
  assertEquals("registryWarningsOmitted" in doc, false);
  assertEquals(doc.extensionId, "ext-123");
});

Deno.test("extensionPushRenderer: JSON push omits the registry family when the registry sent no warnings", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() =>
    renderer.handlers().completed(completedEvent)
  );
  const doc = JSON.parse(logs[0]);
  assertEquals("warnings" in doc, false);
  assertEquals("registryWarnings" in doc, false);
  assertEquals("registryWarningsOmitted" in doc, false);
});

Deno.test("extensionPushRenderer: JSON push carries the omitted count beside the summary, never as a warning", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...completedEvent.data,
        registryWarnings: { messages: ["one"], omitted: 3 },
      },
    })
  );
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.warnings.registry, [{ message: "one" }]);
  assertEquals(doc.registryWarningsOmitted, 3);
});

Deno.test("extensionPushRenderer: an entry whose type is unknown says so instead of repeating its path (swamp-club#3456)", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => {
    renderer.renderResolved({
      ...resolved("default"),
      models: [{ fileName: "thing.ts" }],
      vaults: [{ fileName: "v.ts" }],
      reports: [{ fileName: "r.ts" }],
    });
  });
  const output = logs.join("\n");
  assertEquals(
    logs.filter((line) => line.includes("type unknown")).length,
    2,
  );
  assertEquals(
    logs.filter((line) => line.includes("name unknown")).length,
    1,
  );
  assert(!output.includes("undefined"));
});

const visibilityWarning =
  "Public visibility was requested, but @swamp/test stays private: a push keeps an existing extension's visibility. To make it public, run: swamp extension visibility @swamp/test --set public";

Deno.test("extensionPushRenderer: log completed summary prints the visibility warning verbatim", async () => {
  const renderer = createExtensionPushRenderer("log");
  const logs = await capture(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...completedEvent.data,
        visibility: "private",
        visibilityWarning,
      },
    })
  );
  assert(logs.some((l) => l.endsWith(visibilityWarning)));
});

Deno.test("extensionPushRenderer: JSON push carries the visibility warning as the visibility family, not at the top level", async () => {
  const renderer = createExtensionPushRenderer("json", PATHS);
  const logs = await capture(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        ...completedEvent.data,
        visibility: "private",
        visibilityWarning,
      },
    })
  );
  const doc = JSON.parse(logs[0]);
  assertEquals(doc.warnings.visibility, [{ message: visibilityWarning }]);
  assertEquals("visibilityWarning" in doc, false);
  assertEquals(doc.visibility, "private");
});

Deno.test("extensionPushRenderer: log lists an advisory review warning apart, as non-blocking", async () => {
  const renderer = createExtensionPushRenderer("log", PATHS);
  const logs = await capture(() => {
    renderer.renderReviewRuleWarnings([{
      ruleId: "partial-method-listing",
      dimension: "Registry catalog",
      severity: "medium",
      file: "extensions/models/a.ts",
      message: "lists run by name only",
    }]);
  });
  const output = logs.join("\n");

  assertStringIncludes(output, "Extension review warnings (non-blocking):");
  assertStringIncludes(output, "lists run by name only");
  assertEquals(output.includes("Extension review warnings:"), false);
});

Deno.test("extensionPushRenderer: log lists a stale acceptance of an advisory rule as non-blocking", async () => {
  const stale = {
    ruleId: "stale-acceptance",
    dimension: "Acceptances",
    severity: "medium" as const,
    file: "extensions/models/a.ts",
    message: "matches nothing",
  };
  const headings = async (acceptedRuleId: string) => {
    const renderer = createExtensionPushRenderer("log", PATHS);
    const logs = await capture(() => {
      renderer.renderReviewRuleWarnings([{ ...stale, acceptedRuleId }]);
    });
    return logs.join("\n");
  };
  assertStringIncludes(
    await headings("partial-method-listing"),
    "Extension review warnings (non-blocking):",
  );
  assertStringIncludes(
    await headings("deno-command"),
    "Extension review warnings:",
  );
});
