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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import type { AiTool } from "../../../repo/repo_service.ts";
import { todaysAuditFilePath } from "../../audit_path.ts";
import type {
  CheckContext,
  HookGateDiagnosis,
  HookGateProofState,
  SpawnFn,
} from "../check.ts";
import { recordingSmokeTestCheck } from "./recording_smoke.ts";

async function withTempAuditDir<T>(
  fn: (auditDir: string) => Promise<T>,
): Promise<T> {
  const repo = await Deno.makeTempDir({ prefix: "doctor-smoke-test-" });
  const auditDir = join(repo, ".swamp", "audit");
  try {
    return await fn(auditDir);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
}

function makeCtx(
  auditDir: string,
  tool: AiTool,
  spawnSwamp: SpawnFn,
): CheckContext {
  return {
    repoPath: auditDir.replace(/\.swamp\/audit$/, ""),
    auditDir,
    tool,
    abortSignal: new AbortController().signal,
    spawnSwamp,
  };
}

function makeFakeSpawnThatWritesRow(auditDir: string): SpawnFn {
  return async (_args, stdin) => {
    const raw = JSON.parse(stdin) as {
      tool_input?: { command?: string };
      toolArgs?: { command?: string };
      session_id?: string;
    };
    const command = raw.tool_input?.command ?? raw.toolArgs?.command ?? "";
    const entry = {
      timestamp: new Date().toISOString(),
      command,
      cwd: ".",
      ...(raw.session_id ? { sessionId: raw.session_id } : {}),
    };
    await ensureDir(auditDir);
    const path = todaysAuditFilePath(auditDir);
    await Deno.writeTextFile(path, JSON.stringify(entry) + "\n", {
      append: true,
    });
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function makeFakeSpawnThatDropsRow(): SpawnFn {
  return () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
}

for (const tool of ["claude", "cursor", "kiro", "opencode"] as const) {
  Deno.test(
    `recordingSmokeTest(${tool}): passes when the row lands`,
    async () => {
      await withTempAuditDir(async (auditDir) => {
        const result = await recordingSmokeTestCheck.run(
          makeCtx(auditDir, tool, makeFakeSpawnThatWritesRow(auditDir)),
        );
        assertEquals(result.status, "pass", JSON.stringify(result));
      });
    },
  );

  Deno.test(
    `recordingSmokeTest(${tool}): fails when the hook drops the row`,
    async () => {
      await withTempAuditDir(async (auditDir) => {
        const result = await recordingSmokeTestCheck.run(
          makeCtx(auditDir, tool, makeFakeSpawnThatDropsRow()),
        );
        assertEquals(result.status, "fail", JSON.stringify(result));
        assertStringIncludes(result.message, "did NOT land");
        assertStringIncludes(result.hint ?? "", "hook_input.ts");
      });
    },
  );
}

Deno.test("recordingSmokeTest: fails cleanly when spawn throws", async () => {
  await withTempAuditDir(async (auditDir) => {
    const throwingSpawn: SpawnFn = () => {
      throw new Error("fake spawn failure");
    };
    const result = await recordingSmokeTestCheck.run(
      makeCtx(auditDir, "claude", throwingSpawn),
    );
    assertEquals(result.status, "fail");
    assertStringIncludes(result.message, "fake spawn failure");
  });
});

Deno.test("recordingSmokeTest: appliesTo returns true only for audit-hook tools", () => {
  assertEquals(recordingSmokeTestCheck.appliesTo("claude"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("kiro"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("copilot"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("opencode"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("pi"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("antigravity"), true);
  assertEquals(recordingSmokeTestCheck.appliesTo("amp"), false);
  assertEquals(recordingSmokeTestCheck.appliesTo("codex"), false);
  assertEquals(recordingSmokeTestCheck.appliesTo("none"), false);
});

Deno.test(
  "recordingSmokeTest: passes the abort signal through to spawnSwamp",
  async () => {
    await withTempAuditDir(async (auditDir) => {
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const captureSpawn: SpawnFn = (_args, stdin, _env, signal) => {
        receivedSignal = signal;
        return makeFakeSpawnThatDropsRow()(_args, stdin);
      };
      const ctx: CheckContext = {
        repoPath: auditDir.replace(/\.swamp\/audit$/, ""),
        auditDir,
        tool: "claude",
        abortSignal: controller.signal,
        spawnSwamp: captureSpawn,
      };
      await recordingSmokeTestCheck.run(ctx);
      assertEquals(receivedSignal, controller.signal);
    });
  },
);

Deno.test(
  "recordingSmokeTest: returns actionable fail when audit dir is not writable",
  // Permission semantics differ on Windows; chmod 0500 is not enforced there.
  { ignore: Deno.build.os === "windows" },
  async () => {
    const repo = await Deno.makeTempDir({ prefix: "doctor-smoke-readonly-" });
    const auditDir = join(repo, ".swamp", "audit-locked");
    await ensureDir(auditDir);
    await Deno.chmod(auditDir, 0o500);
    try {
      // Force a child path inside the readonly dir so ensureDir must mkdir.
      const childAuditDir = join(auditDir, "today");
      const result = await recordingSmokeTestCheck.run(
        makeCtx(childAuditDir, "claude", makeFakeSpawnThatDropsRow()),
      );
      assertEquals(result.status, "fail");
      assertStringIncludes(result.message, "not writable");
      assertStringIncludes(result.hint ?? "", "chmod");
    } finally {
      await Deno.chmod(auditDir, 0o700).catch(() => {});
      await Deno.remove(repo, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test(
  "recordingSmokeTest: returns actionable fail when audit dir already exists but is readonly",
  // Permission semantics differ on Windows; chmod 0500 is not enforced there.
  { ignore: Deno.build.os === "windows" },
  async () => {
    const repo = await Deno.makeTempDir({
      prefix: "doctor-smoke-existing-readonly-",
    });
    const auditDir = join(repo, ".swamp", "audit");
    await ensureDir(auditDir);
    await Deno.chmod(auditDir, 0o500);
    try {
      // the audit dir exists and ensureDir is a silent no-op, so the write
      // probe must catch the unwritable state
      const result = await recordingSmokeTestCheck.run(
        makeCtx(auditDir, "claude", makeFakeSpawnThatDropsRow()),
      );
      assertEquals(result.status, "fail");
      assertStringIncludes(result.message, "not writable");
      assertStringIncludes(result.hint ?? "", "chmod");
    } finally {
      await Deno.chmod(auditDir, 0o700).catch(() => {});
      await Deno.remove(repo, { recursive: true }).catch(() => {});
    }
  },
);

function blocked(
  proof: HookGateProofState,
  configDirOwned = true,
): HookGateDiagnosis {
  return { kind: "blocked", proof, configDir: "/cfg/swamp", configDirOwned };
}

async function runWithGate(
  diagnoseHookGate: CheckContext["diagnoseHookGate"],
) {
  return await withTempAuditDir(async (auditDir) =>
    await recordingSmokeTestCheck.run({
      ...makeCtx(auditDir, "claude", makeFakeSpawnThatDropsRow()),
      diagnoseHookGate,
    })
  );
}

const GATE_CASES: Array<{
  name: string;
  diagnosis: HookGateDiagnosis;
  hint: string;
}> = [
  {
    name: "no credential",
    diagnosis: blocked({ kind: "no_credential" }),
    hint: "swamp auth login",
  },
  {
    name: "a missing proof",
    diagnosis: blocked({ kind: "missing" }),
    hint: "not writable",
  },
  {
    name: "an expired proof",
    diagnosis: blocked({ kind: "expired" }),
    hint: "expired",
  },
  {
    name: "an invalid proof",
    diagnosis: blocked({ kind: "invalid", reason: "no pinned key for kid" }),
    hint: "no pinned key for kid",
  },
  {
    name: "a config dir owned by another user",
    diagnosis: blocked({ kind: "missing" }, false),
    hint: "owned by another user",
  },
];

for (const { name, diagnosis, hint } of GATE_CASES) {
  Deno.test(`recordingSmokeTest: a hook gate blocked by ${name} is reported as the cause`, async () => {
    const result = await runWithGate(() => Promise.resolve(diagnosis));
    assertEquals(result.status, "fail");
    assertStringIncludes(result.message, "account check blocks audit hooks");
    assertStringIncludes(result.hint ?? "", hint);
    assertEquals(result.hint?.includes("hook_input.ts"), false);
    assertEquals(result.details?.configDir, "/cfg/swamp");
    assertEquals(
      result.details?.configDirOwned,
      diagnosis.kind === "blocked" && diagnosis.configDirOwned,
    );
  });
}

Deno.test("recordingSmokeTest: a missing-proof hint does not claim a save failed", async () => {
  const result = await runWithGate(() =>
    Promise.resolve(blocked({ kind: "missing" }))
  );
  assertEquals(result.details?.hookGate, "missing");
  assertEquals(/fail/i.test(result.hint ?? ""), false);
});

Deno.test("recordingSmokeTest: a passing hook gate keeps the normalizer drift hint", async () => {
  const result = await runWithGate(() => Promise.resolve({ kind: "pass" }));
  assertEquals(result.status, "fail");
  assertStringIncludes(result.hint ?? "", "hook_input.ts");
});

Deno.test("recordingSmokeTest: a hook gate check that throws is named and does not crash the check", async () => {
  const result = await runWithGate(() =>
    Promise.reject(new Error("auth.json unreadable"))
  );
  assertEquals(result.status, "fail");
  assertStringIncludes(result.hint ?? "", "auth.json unreadable");
  assertStringIncludes(result.hint ?? "", "hook_input.ts");
});

Deno.test("recordingSmokeTest: the hook gate is not consulted when the row lands", async () => {
  await withTempAuditDir(async (auditDir) => {
    let consulted = false;
    const result = await recordingSmokeTestCheck.run({
      ...makeCtx(auditDir, "claude", makeFakeSpawnThatWritesRow(auditDir)),
      diagnoseHookGate: () => {
        consulted = true;
        return Promise.resolve(blocked({ kind: "missing" }));
      },
    });
    assertEquals(result.status, "pass");
    assertEquals(consulted, false);
  });
});
