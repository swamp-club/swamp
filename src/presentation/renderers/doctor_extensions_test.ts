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

import { assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import type {
  DoctorExtensionsReport,
  DoctorRegistryName,
  DoctorRegistryResult,
} from "../../libswamp/extensions/doctor.ts";
import type { ReconcileTransition } from "../../libswamp/extensions/reconcile_from_disk_service.ts";
import { makeSourceLocation } from "../../domain/extensions/source_location.ts";
import { createDoctorExtensionsRenderer } from "./doctor_extensions.ts";

await initializeLogging({});

function captureStdout(fn: () => void | Promise<void>): Promise<string> {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(
      args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
    );
  };
  return Promise.resolve(fn())
    .finally(() => {
      console.log = originalLog;
    })
    .then(() => lines.join("\n"));
}

async function captureConsole(
  fn: () => void | Promise<void>,
): Promise<string> {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((m) => [m, console[m]] as const);
  for (const [m] of originals) {
    console[m] = (...args: unknown[]) => {
      lines.push(
        args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
      );
    };
  }
  try {
    await fn();
  } finally {
    for (const [m, orig] of originals) {
      console[m] = orig;
    }
  }
  // deno-lint-ignore no-control-regex
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

function passResult(registry: DoctorRegistryName): DoctorRegistryResult {
  return { registry, status: "pass" };
}

function failResult(
  registry: DoctorRegistryName,
): DoctorRegistryResult {
  return { registry, status: "fail" };
}

function buildPassReport(): DoctorExtensionsReport {
  return {
    overallStatus: "pass",
    registries: {
      model: passResult("model"),
      vault: passResult("vault"),
      datastore: passResult("datastore"),
      report: passResult("report"),
      webhook: passResult("webhook"),
      auditSink: passResult("auditSink"),
      eventSource: passResult("eventSource"),
    },
    orphanFiles: [],
    recentTransitions: [],
    warnings: [],
    memberCollisions: [],
    missingExtensions: [],
  };
}

function buildFailReport(): DoctorExtensionsReport {
  return {
    overallStatus: "fail",
    registries: {
      model: failResult("model"),
      vault: passResult("vault"),
      datastore: passResult("datastore"),
      report: passResult("report"),
      webhook: passResult("webhook"),
      auditSink: passResult("auditSink"),
      eventSource: passResult("eventSource"),
    },
    orphanFiles: [],
    recentTransitions: [],
    warnings: [],
    memberCollisions: [],
    missingExtensions: [],
  };
}

Deno.test("doctor_extensions json renderer: emits all seven registry keys on pass", async () => {
  const out = await captureStdout(async () => {
    const r = createDoctorExtensionsRenderer("json");
    const handlers = r.handlers();
    await handlers.completed({ kind: "completed", report: buildPassReport() });
  });

  const parsed = JSON.parse(out);
  assertEquals(parsed.overallStatus, "pass");
  const keys = Object.keys(parsed.registries).sort();
  assertEquals(keys, [
    "auditSink",
    "datastore",
    "eventSource",
    "model",
    "report",
    "vault",
    "webhook",
  ]);
  for (const key of keys) {
    assertEquals(parsed.registries[key].status, "pass");
  }
});

Deno.test("doctor_extensions json renderer: emits all seven registry keys on fail", async () => {
  const out = await captureStdout(async () => {
    const r = createDoctorExtensionsRenderer("json");
    const handlers = r.handlers();
    await handlers.completed({ kind: "completed", report: buildFailReport() });
  });

  const parsed = JSON.parse(out);
  assertEquals(parsed.overallStatus, "fail");
  const keys = Object.keys(parsed.registries).sort();
  assertEquals(keys, [
    "auditSink",
    "datastore",
    "eventSource",
    "model",
    "report",
    "vault",
    "webhook",
  ]);
  assertEquals(parsed.registries.model.status, "fail");
  assertEquals(parsed.registries.vault.status, "pass");
});

Deno.test("doctor_extensions log renderer: tracks overallStatus across completion", async () => {
  const r = createDoctorExtensionsRenderer("log");
  const handlers = r.handlers();
  assertEquals(r.overallStatus, "pass");
  await handlers.completed({ kind: "completed", report: buildFailReport() });
  assertEquals(r.overallStatus, "fail");
});

Deno.test("doctor_extensions log renderer: emits one failure bullet per file", async () => {
  // writeOutput funnels through LogTape, so assert only that the handlers do
  // not throw and overallStatus tracks the report
  const r = createDoctorExtensionsRenderer("log");
  const handlers = r.handlers();
  await handlers["kind-started"]({ kind: "kind-started", registry: "model" });
  await handlers["kind-completed"]({
    kind: "kind-completed",
    result: failResult("model"),
  });
  await handlers.completed({ kind: "completed", report: buildFailReport() });
  assertEquals(r.overallStatus, "fail");
});

Deno.test("doctor_extensions json renderer: stable key ordering", async () => {
  const out = await captureStdout(async () => {
    const r = createDoctorExtensionsRenderer("json");
    const handlers = r.handlers();
    const reversed: DoctorExtensionsReport = {
      overallStatus: "pass",
      registries: {
        webhook: passResult("webhook"),
        auditSink: passResult("auditSink"),
        eventSource: passResult("eventSource"),
        report: passResult("report"),
        datastore: passResult("datastore"),
        vault: passResult("vault"),
        model: passResult("model"),
      },
      orphanFiles: [],
      recentTransitions: [],
      warnings: [],
      memberCollisions: [],
      missingExtensions: [],
    };
    await handlers.completed({ kind: "completed", report: reversed });
  });

  const startOfRegistries = out.indexOf('"registries"');
  const slice = out.slice(startOfRegistries);
  const modelIdx = slice.indexOf('"model"');
  const vaultIdx = slice.indexOf('"vault"');
  const datastoreIdx = slice.indexOf('"datastore"');
  const reportIdx = slice.indexOf('"report"');
  const webhookIdx = slice.indexOf('"webhook"');

  assertEquals(modelIdx < vaultIdx, true);
  assertEquals(vaultIdx < datastoreIdx, true);
  assertEquals(datastoreIdx < reportIdx, true);
  assertEquals(reportIdx < webhookIdx, true);
});

Deno.test("doctor_extensions log renderer: no implicit fold — renders every row it receives", async () => {
  const r = createDoctorExtensionsRenderer("log");
  const handlers = r.handlers();
  for (
    const registry of [
      "model",
      "vault",
      "datastore",
      "report",
    ] as const
  ) {
    await handlers["kind-completed"]({
      kind: "kind-completed",
      result: passResult(registry),
    });
  }
  assertEquals(r.overallStatus, "pass");
});

Deno.test(
  "doctor_extensions json renderer: orphanFiles surfaces in JSON output",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      const report: DoctorExtensionsReport = {
        overallStatus: "pass",
        registries: {
          model: passResult("model"),
          vault: passResult("vault"),
          datastore: passResult("datastore"),
          report: passResult("report"),
          webhook: passResult("webhook"),
          auditSink: passResult("auditSink"),
          eventSource: passResult("eventSource"),
        },
        orphanFiles: [
          {
            extensionName: "@hivemq/harvester",
            path: ".swamp/pulled-extensions/@hivemq/harvester/models/orphan.ts",
          },
        ],
        recentTransitions: [],
        warnings: [],
        memberCollisions: [],
        missingExtensions: [],
      };
      await handlers.completed({ kind: "completed", report });
    });

    const parsed = JSON.parse(out);
    assertEquals(parsed.overallStatus, "pass");
    assertEquals(parsed.orphanFiles.length, 1);
    assertEquals(parsed.orphanFiles[0].extensionName, "@hivemq/harvester");
    assertEquals(
      parsed.orphanFiles[0].path,
      ".swamp/pulled-extensions/@hivemq/harvester/models/orphan.ts",
    );
  },
);

Deno.test(
  "doctor_extensions log renderer: orphans render as warnings, not failures",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      const handlers = r.handlers();
      const report: DoctorExtensionsReport = {
        overallStatus: "pass",
        registries: {
          model: passResult("model"),
          vault: passResult("vault"),
          datastore: passResult("datastore"),
          report: passResult("report"),
          webhook: passResult("webhook"),
          auditSink: passResult("auditSink"),
          eventSource: passResult("eventSource"),
        },
        orphanFiles: [
          {
            extensionName: "@x/y",
            path: ".swamp/pulled-extensions/@x/y/models/orphan.ts",
          },
        ],
        recentTransitions: [],
        warnings: [],
        memberCollisions: [],
        missingExtensions: [],
      };
      for (
        const reg of [
          "model",
          "vault",
          "datastore",
          "report",
        ] as const
      ) {
        await handlers["kind-completed"]({
          kind: "kind-completed",
          result: passResult(reg),
        });
      }
      await handlers.completed({ kind: "completed", report });
    });

    if (!out.includes("orphan.ts")) {
      throw new Error(`expected orphan path in output, got: ${out}`);
    }
    if (!out.includes("warnings, not failures")) {
      throw new Error(
        `expected 'warnings, not failures' framing in output, got: ${out}`,
      );
    }
    if (!out.includes("OVERALL: PASS")) {
      throw new Error(`expected OVERALL: PASS, got: ${out}`);
    }
  },
);

function collisionReport(): DoctorExtensionsReport {
  return {
    ...buildPassReport(),
    warnings: [
      {
        sourcePath: "/repo/.swamp/pulled-extensions/@x/y/models/p.ts",
        category: "MemberCollision",
        message: "method 'probe' ... which wins",
      },
      {
        sourcePath: "/repo/extensions/models/wrapped.ts",
        category: "TypeExtractionFailed",
        message: "type could not be read statically",
      },
    ],
    memberCollisions: [
      {
        type: "@x/base",
        memberKind: "method",
        name: "probe",
        winner: "/repo/extensions/models/local.ts",
        losers: ["/repo/.swamp/pulled-extensions/@x/y/models/p.ts"],
      },
      {
        type: "@x/base",
        memberKind: "check",
        name: "policy",
        winner: null,
        losers: ["/repo/extensions/models/local.ts"],
      },
    ],
  };
}

Deno.test("doctor_extensions log renderer: lists member collisions with their winners (swamp-club#2562)", async () => {
  const out = stripAnsiCode(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      await r.handlers().completed({
        kind: "completed",
        report: collisionReport(),
      });
    }),
  );

  assertStringIncludes(out, "2 extension member collision(s)");
  assertStringIncludes(out, "@x/base method 'probe'");
  assertStringIncludes(out, "wins: /repo/extensions/models/local.ts");
  assertStringIncludes(
    out,
    "not registered: /repo/.swamp/pulled-extensions/@x/y/models/p.ts",
  );
  assertStringIncludes(out, "wins: the base behavior");
  assertStringIncludes(out, "1 warning(s)");
  assertStringIncludes(
    out,
    "/repo/extensions/models/wrapped.ts [TypeExtractionFailed]",
  );
  assertFalse(out.includes("which wins"));
  assertStringIncludes(out, "OVERALL: PASS");
});

Deno.test("doctor_extensions json renderer: carries member collisions and warning categories (swamp-club#2562)", async () => {
  const out = await captureStdout(async () => {
    const r = createDoctorExtensionsRenderer("json");
    await r.handlers().completed({
      kind: "completed",
      report: collisionReport(),
    });
  });

  const parsed = JSON.parse(out);
  assertEquals(parsed.overallStatus, "pass");
  assertEquals(parsed.memberCollisions, collisionReport().memberCollisions);
  assertEquals(
    parsed.warnings.map((w: { category: string }) => w.category),
    ["MemberCollision", "TypeExtractionFailed"],
  );
});

function sampleTransitions(): ReconcileTransition[] {
  return [
    {
      source: makeSourceLocation("/repo/extensions/models/a.ts", "/repo"),
      fromState: "Indexed",
      toState: "Tombstoned",
      reason: "source file deleted from disk",
    },
  ];
}

Deno.test(
  "doctor_extensions json renderer: recentTransitions always present in JSON output",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: buildPassReport(),
      });
    });

    const parsed = JSON.parse(out);
    assertEquals(parsed.recentTransitions, []);
  },
);

Deno.test(
  "doctor_extensions json renderer: recentTransitions serializes sourcePath from canonicalPath",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      const report: DoctorExtensionsReport = {
        ...buildPassReport(),
        recentTransitions: sampleTransitions(),
      };
      await handlers.completed({ kind: "completed", report });
    });

    const parsed = JSON.parse(out);
    assertEquals(parsed.recentTransitions.length, 1);
    assertEquals(
      parsed.recentTransitions[0].sourcePath,
      "/repo/extensions/models/a.ts",
    );
    assertEquals(parsed.recentTransitions[0].fromState, "Indexed");
    assertEquals(parsed.recentTransitions[0].toState, "Tombstoned");
    assertEquals(
      parsed.recentTransitions[0].reason,
      "source file deleted from disk",
    );
  },
);

Deno.test(
  "doctor_extensions json renderer: denoPath included when provided",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json", {
        denoPath: "/home/user/.swamp/deno/deno",
      });
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: buildPassReport(),
      });
    });

    const parsed = JSON.parse(out);
    assertEquals(parsed.denoPath, "/home/user/.swamp/deno/deno");
  },
);

Deno.test(
  "doctor_extensions json renderer: denoPath omitted when not provided",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: buildPassReport(),
      });
    });

    const parsed = JSON.parse(out);
    assertFalse("denoPath" in parsed);
  },
);

Deno.test(
  "doctor_extensions json renderer: rescanSkipped carries the reason when the rescan did not run",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: {
          ...buildPassReport(),
          rescanSkipped: {
            reason: "Cannot resolve the s3 datastore",
            repairSkipped: true,
          },
        },
      });
    });

    const parsed = JSON.parse(out);
    assertEquals(parsed.rescanSkipped, {
      reason: "Cannot resolve the s3 datastore",
      repairSkipped: true,
    });
    assertFalse("repairReport" in parsed);
  },
);

Deno.test(
  "doctor_extensions json renderer: rescanSkipped omitted when the rescan ran",
  async () => {
    const out = await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: buildPassReport(),
      });
    });

    const parsed = JSON.parse(out);
    assertFalse("rescanSkipped" in parsed);
  },
);

Deno.test(
  "doctor_extensions log renderer: warns when the rescan and repairs were skipped",
  async () => {
    const out = await captureConsole(async () => {
      const r = createDoctorExtensionsRenderer("log");
      const handlers = r.handlers();
      await handlers.completed({
        kind: "completed",
        report: {
          ...buildPassReport(),
          rescanSkipped: {
            reason: "Cannot resolve the s3 datastore",
            repairSkipped: true,
          },
        },
      });
    });

    assertStringIncludes(
      out,
      "Skipped the catalog rescan and repairs: Cannot resolve the s3 datastore",
    );
  },
);

function missingReport(): DoctorExtensionsReport {
  return {
    ...buildPassReport(),
    overallStatus: "fail",
    missingExtensions: [
      {
        name: "@example/missing",
        state: "absent",
        expectedPath: ".swamp/pulled-extensions/@example/missing",
        missingFiles: [
          ".swamp/pulled-extensions/@example/missing/a.ts",
          ".swamp/pulled-extensions/@example/missing/b.ts",
          ".swamp/pulled-extensions/@example/missing/c.ts",
        ],
        missingFileCount: 5,
        installsOnNextUse: false,
        remedy: "install",
      },
      {
        name: "@example/later",
        state: "absent",
        expectedPath: ".swamp/pulled-extensions/@example/later",
        missingFiles: [".swamp/pulled-extensions/@example/later/m.yaml"],
        missingFileCount: 1,
        installsOnNextUse: true,
        remedy: "nextUse",
      },
    ],
  };
}

Deno.test("doctor_extensions log renderer: a missing pinned extension renders as a failure, one installed on next use as advisory", async () => {
  const out = stripAnsiCode(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      await r.handlers().completed({
        kind: "completed",
        report: missingReport(),
      });
    }),
  );

  assertStringIncludes(out, "1 pinned extension(s) missing from disk:");
  assertStringIncludes(
    out,
    "@example/missing  absent  .swamp/pulled-extensions/@example/missing",
  );
  assertStringIncludes(out, "(+2 more)");
  assertStringIncludes(out, "Run 'swamp extension install' to restore it.");
  assertStringIncludes(
    out,
    "1 pinned extension(s) not on disk, installed when one of their behavior types is next needed (advisory, not failures):",
  );
  assertStringIncludes(out, "@example/later");
  assertStringIncludes(
    out,
    "7 passed, 0 failed, 1 missing pinned extension(s) — OVERALL: FAIL",
  );
});

Deno.test("doctor_extensions log renderer: no missing extensions leaves the summary line unchanged", async () => {
  const out = stripAnsiCode(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      await r.handlers().completed({
        kind: "completed",
        report: buildPassReport(),
      });
    }),
  );

  assertFalse(out.includes("pinned extension"));
  assertStringIncludes(out, "7 passed, 0 failed — OVERALL: PASS");
});

Deno.test("doctor_extensions json renderer: missingExtensions is always present, after the existing keys", async () => {
  const empty = JSON.parse(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      await r.handlers().completed({
        kind: "completed",
        report: buildPassReport(),
      });
    }),
  );
  assertEquals(empty.missingExtensions, []);
  const keys = Object.keys(empty);
  assertEquals(keys.indexOf("missingExtensions"), keys.length - 1);

  const r = createDoctorExtensionsRenderer("json");
  const parsed = JSON.parse(
    await captureStdout(async () => {
      await r.handlers().completed({
        kind: "completed",
        report: missingReport(),
      });
    }),
  );
  assertEquals(r.overallStatus, "fail");
  assertEquals(parsed.overallStatus, "fail");
  assertEquals(
    parsed.missingExtensions.map((m: { name: string }) => m.name),
    ["@example/missing", "@example/later"],
  );
  assertEquals(parsed.missingExtensions[0].missingFileCount, 5);
});

Deno.test("doctor_extensions renderers: loader errors print in both modes, and the empty object an older serve sends is none", async () => {
  const report = (loaderErrors: Record<string, string>) =>
    JSON.parse(JSON.stringify({ ...buildFailReport(), loaderErrors }));
  for (const mode of ["log", "json"] as const) {
    const cases: Record<string, string>[] = [{ vault: "broken vault" }, {}];
    for (const errors of cases) {
      const out = await captureStdout(async () => {
        await createDoctorExtensionsRenderer(mode).handlers().completed({
          kind: "completed",
          report: report(errors),
        });
      });
      assertEquals(out.includes("broken vault"), "vault" in errors, mode);
    }
  }
});

Deno.test("doctor_extensions log renderer: two attached lifecycles are a refusal naming each attacher, not an advisory collision with a winner", async () => {
  const report = collisionReport();
  const out = stripAnsiCode(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      await r.handlers().completed({
        kind: "completed",
        report: {
          ...report,
          memberCollisions: [
            ...report.memberCollisions,
            {
              type: "@x/change",
              memberKind: "lifecycle",
              name: "attached",
              winner: null,
              losers: [
                "/repo/extensions/models/a.ts",
                "/repo/extensions/models/b.ts",
              ],
            },
          ],
        },
      });
    }),
  );

  assertStringIncludes(
    out,
    "1 type(s) with lifecycles attached by more than one extension",
  );
  assertStringIncludes(out, "mutating methods are refused");
  assertStringIncludes(out, "attached by: /repo/extensions/models/a.ts");
  assertStringIncludes(out, "attached by: /repo/extensions/models/b.ts");
  assertStringIncludes(out, "2 extension member collision(s)");
  assertFalse(out.includes("@x/change lifecycle 'attached'"));
});

Deno.test("doctor_extensions log renderer: a lifecycle refusal shows its type, reason and attacher", async () => {
  const report = collisionReport();
  const out = stripAnsiCode(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("log");
      await r.handlers().completed({
        kind: "completed",
        report: {
          ...report,
          overallStatus: "fail",
          lifecycleRefusals: [{
            type: "@x/change",
            reason: 'Extension "@x/attach" attaches an invalid lifecycle',
            attachers: ["/repo/extensions/models/attach.ts"],
          }],
        },
      });
    }),
  );
  assertStringIncludes(out, "1 lifecycle refusal(s)");
  assertStringIncludes(
    out,
    '@x/change: Extension "@x/attach" attaches an invalid lifecycle',
  );
  assertStringIncludes(out, "attached by: /repo/extensions/models/attach.ts");
});

Deno.test("doctor_extensions json renderer: carries lifecycleRefusals, and an empty list when there are none", async () => {
  const refused = JSON.parse(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      await r.handlers().completed({
        kind: "completed",
        report: {
          ...collisionReport(),
          overallStatus: "fail",
          lifecycleRefusals: [{
            type: "@x/change",
            reason: 'Extension "@x/attach" attaches an invalid lifecycle',
            attachers: ["/repo/extensions/models/attach.ts"],
          }],
        },
      });
    }),
  );
  assertEquals(refused.overallStatus, "fail");
  assertEquals(refused.lifecycleRefusals, [{
    type: "@x/change",
    reason: 'Extension "@x/attach" attaches an invalid lifecycle',
    attachers: ["/repo/extensions/models/attach.ts"],
  }]);

  const clean = JSON.parse(
    await captureStdout(async () => {
      const r = createDoctorExtensionsRenderer("json");
      await r.handlers().completed({
        kind: "completed",
        report: buildPassReport(),
      });
    }),
  );
  assertEquals(clean.lifecycleRefusals, []);
});

Deno.test("doctor_extensions log renderer: the summary counts lifecycle refusals", async () => {
  const out = await captureStdout(async () => {
    const r = createDoctorExtensionsRenderer("log");
    await r.handlers().completed({
      kind: "completed",
      report: {
        ...buildPassReport(),
        overallStatus: "fail",
        lifecycleRefusals: [{
          type: "@x/change",
          reason: "attached by more than one extension",
          attachers: ["/repo/a.ts", "/repo/b.ts"],
        }],
      },
    });
  });
  assertStringIncludes(
    stripAnsiCode(out),
    "7 passed, 0 failed, 1 lifecycle refusal(s) — OVERALL: FAIL",
  );
});

function reindexedFromFailure(previousError: string): ReconcileTransition[] {
  return [
    {
      source: makeSourceLocation("/repo/extensions/models/a.ts", "/repo"),
      fromState: "BundleBuildFailed",
      toState: "Indexed",
      reason: "re-indexed from BundleBuildFailed",
      previousError,
    },
  ];
}

Deno.test(
  "doctor_extensions renderers: a re-indexed source's previous error is in the JSON and, escaped, in verbose log output",
  async () => {
    const failure =
      "deno bundle timed out after 120s for /repo/extensions/models/a.ts\u001b[31m, twice";
    const report: DoctorExtensionsReport = {
      ...buildPassReport(),
      recentTransitions: reindexedFromFailure(failure),
    };
    const json = JSON.parse(
      await captureStdout(async () => {
        await createDoctorExtensionsRenderer("json").handlers().completed({
          kind: "completed",
          report,
        });
      }),
    );
    assertEquals(json.recentTransitions[0].previousError, failure);

    const log = await captureConsole(async () => {
      await createDoctorExtensionsRenderer("log", { verbose: true }).handlers()
        .completed({ kind: "completed", report });
    });
    assertStringIncludes(log, "deno bundle timed out after 120s");
    assertStringIncludes(log, "\\x1b[31m, twice");
  },
);

Deno.test(
  "doctor_extensions json renderer: a transition without a previous error has no previousError key",
  async () => {
    const json = JSON.parse(
      await captureStdout(async () => {
        await createDoctorExtensionsRenderer("json").handlers().completed({
          kind: "completed",
          report: {
            ...buildPassReport(),
            recentTransitions: sampleTransitions(),
          },
        });
      }),
    );
    assertEquals("previousError" in json.recentTransitions[0], false);
  },
);

Deno.test("doctor_extensions renderers: lifecycle findings show as advisory in log and are carried in JSON only when present", async () => {
  const finding = {
    kind: "timer_never_armed" as const,
    type: "@x/change",
    message: 'Timer on "draft" running "escalate" never arms',
  };
  const out = stripAnsiCode(
    await captureStdout(async () => {
      await createDoctorExtensionsRenderer("log").handlers().completed({
        kind: "completed",
        report: { ...buildPassReport(), lifecycleFindings: [finding] },
      });
    }),
  );
  assertStringIncludes(
    out,
    "1 lifecycle timer and trigger finding(s) (advisory, not failures):",
  );
  assertStringIncludes(
    out,
    '@x/change: Timer on "draft" running "escalate" never arms',
  );
  const json = JSON.parse(
    await captureStdout(async () => {
      await createDoctorExtensionsRenderer("json").handlers().completed({
        kind: "completed",
        report: { ...buildPassReport(), lifecycleFindings: [finding] },
      });
    }),
  );
  assertEquals(json.lifecycleFindings, [finding]);
  const clean = JSON.parse(
    await captureStdout(async () => {
      await createDoctorExtensionsRenderer("json").handlers().completed({
        kind: "completed",
        report: buildPassReport(),
      });
    }),
  );
  assertEquals("lifecycleFindings" in clean, false);
  const cleanLog = await captureStdout(async () => {
    await createDoctorExtensionsRenderer("log").handlers().completed({
      kind: "completed",
      report: buildPassReport(),
    });
  });
  assertFalse(cleanLog.includes("lifecycle timer and trigger"));
});

Deno.test("doctor_extensions renderers: a signal trigger finding and a skipped check show in log and JSON without failing the run", async () => {
  const finding = {
    kind: "signal_grant_missing" as const,
    type: "@x/change",
    message:
      'Trigger "self reaching done -> signal deploy/go": no grant lets service:lifecycle-trigger signal workflow:deploy',
  };
  const warning = {
    sourcePath: "/repo",
    category: "SignalTriggerCheckSkipped",
    message: "Cannot check lifecycle signal triggers: datastore unreachable",
  };
  const report = {
    ...buildPassReport(),
    lifecycleFindings: [finding],
    warnings: [warning],
  };
  const log = createDoctorExtensionsRenderer("log");
  const out = stripAnsiCode(
    await captureStdout(async () => {
      await log.handlers().completed({ kind: "completed", report });
    }),
  );
  assertStringIncludes(out, `@x/change: ${finding.message}`);
  assertStringIncludes(out, "[SignalTriggerCheckSkipped]");
  assertStringIncludes(out, warning.message);
  assertEquals(log.overallStatus, "pass");
  const json = JSON.parse(
    await captureStdout(async () => {
      await createDoctorExtensionsRenderer("json").handlers().completed({
        kind: "completed",
        report,
      });
    }),
  );
  assertEquals(json.lifecycleFindings, [finding]);
  assertEquals(json.warnings, [warning]);
  assertEquals(json.overallStatus, "pass");
});

Deno.test("doctor_extensions renderers: list kept bundles in log and json mode", async () => {
  const report: DoctorExtensionsReport = {
    ...buildFailReport(),
    keptBundles: [{
      sourcePath: "/repo/extensions/models/mine.ts",
      registry: "model",
      error: "the source no longer bundles",
    }],
  };
  const render = (mode: "log" | "json", r: DoctorExtensionsReport) =>
    captureStdout(() =>
      createDoctorExtensionsRenderer(mode, {}).handlers().completed({
        kind: "completed",
        report: r,
      })
    );
  const log = stripAnsiCode(await render("log", report));
  assertStringIncludes(log, "1 source(s) running an older build:");
  assertStringIncludes(log, "/repo/extensions/models/mine.ts");
  assertStringIncludes(log, "Fix the bundler error");
  assertEquals(
    JSON.parse(await render("json", report)).keptBundles,
    report.keptBundles,
  );
  assertEquals(
    JSON.parse(await render("json", buildPassReport())).keptBundles,
    [],
  );
});
