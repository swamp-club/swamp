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

import { ensureDir } from "@std/fs";
import { todaysAuditFilePath } from "../../audit_path.ts";
import type {
  CheckContext,
  CheckResult,
  HookGateDiagnosis,
  PreflightCheck,
} from "../check.ts";
import { syntheticPayloadFor } from "../synthetic_payloads.ts";

/**
 * never relies on the subprocess exit code: audit record --from-hook never
 * throws by design, to avoid disrupting the user's coding session
 */

function appliesTo(tool: string): boolean {
  return tool === "claude" || tool === "cursor" || tool === "kiro" ||
    tool === "opencode" || tool === "copilot" || tool === "pi" ||
    tool === "antigravity";
}

function randomNonce(): string {
  return crypto.randomUUID().slice(0, 8);
}

async function readAuditRowsFromToday(auditDir: string): Promise<string[]> {
  const path = todaysAuditFilePath(auditDir);
  try {
    const content = await Deno.readTextFile(path);
    return content.split("\n").filter((line) => line.trim());
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

function gateBlockHint(
  diagnosis: Extract<HookGateDiagnosis, { kind: "blocked" }>,
): string {
  const { proof, configDir } = diagnosis;
  if (!diagnosis.configDirOwned) {
    return `The swamp config directory ${configDir} is owned by another user, so swamp reads it but never caches the sign-in proof that hooks need. Make it yours (e.g. \`chown -R "$(id -un)" ${configDir}\`), then run any swamp command while online.`;
  }
  switch (proof.kind) {
    case "no_credential":
      return "No swamp-club credential was found for the hook. Run `swamp auth login`.";
    case "missing":
      return `No sign-in proof is cached in ${configDir}. swamp caches one after an online check of your account, so run any swamp command while online; if the proof is still missing afterwards, ${configDir} is not writable by this user.`;
    case "expired":
      return "The cached sign-in proof has expired. Run any swamp command while online to refresh it, or `swamp auth login`.";
    case "invalid":
      return `The cached sign-in proof is not valid (${proof.reason}). Run \`swamp auth login\` to replace it.`;
  }
}

async function diagnoseMissingRow(
  ctx: CheckContext,
  expectedCommand: string,
): Promise<CheckResult> {
  const details: Record<string, unknown> = { expectedCommand, tool: ctx.tool };
  let diagnosis: HookGateDiagnosis | undefined;
  try {
    diagnosis = await ctx.diagnoseHookGate?.();
  } catch (error) {
    details.hookGateError = String(error);
  }

  if (diagnosis?.kind === "blocked") {
    return {
      name: "recording-smoke-test",
      status: "fail",
      message:
        `synthetic ${ctx.tool} payload did NOT land in today's audit JSONL: the swamp-club account check blocks audit hooks, so they record nothing`,
      hint: gateBlockHint(diagnosis),
      details: {
        ...details,
        hookGate: diagnosis.proof.kind,
        ...(diagnosis.proof.kind === "invalid"
          ? { proofError: diagnosis.proof.reason }
          : {}),
        configDir: diagnosis.configDir,
        configDirOwned: diagnosis.configDirOwned,
      },
    };
  }

  return {
    name: "recording-smoke-test",
    status: "fail",
    message:
      `synthetic ${ctx.tool} payload did NOT land in today's audit JSONL`,
    hint: details.hookGateError !== undefined
      ? `Could not check whether the swamp-club account check blocks audit hooks (${details.hookGateError}). If it does not, the hook normalizer in src/domain/audit/hook_input.ts may have drifted from the upstream contract in src/domain/audit/doctor/synthetic_payloads.ts.`
      : `The hook normalizer in src/domain/audit/hook_input.ts may have drifted from the upstream contract in src/domain/audit/doctor/synthetic_payloads.ts. Compare the two and update one to match the other, or file an issue.`,
    details,
  };
}

export const recordingSmokeTestCheck: PreflightCheck = {
  name: "recording-smoke-test",
  description:
    "Synthetic hook payload round-trips through `swamp audit record` and lands in the audit log",
  appliesTo,
  async run(ctx) {
    const payload = syntheticPayloadFor(ctx.tool, randomNonce());
    if (!payload) {
      return {
        name: "recording-smoke-test",
        status: "skip",
        message: `tool ${ctx.tool} has no audit hook payload shape`,
      };
    }

    // ensureDir is a no-op on an existing directory, so a write probe follows
    // to catch a readonly audit dir here rather than as hook normalizer drift
    // later
    try {
      await ensureDir(ctx.auditDir);
      const probe = await Deno.makeTempFile({
        dir: ctx.auditDir,
        prefix: ".doctor-write-probe-",
      });
      await Deno.remove(probe);
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) {
        return {
          name: "recording-smoke-test",
          status: "fail",
          message: `audit directory is not writable: ${ctx.auditDir}`,
          hint:
            `The audit directory exists but the current user cannot write to it. Check ownership and permissions (e.g. \`ls -ld ${ctx.auditDir}\`) and \`chmod\`/\`chown\` it so the user running swamp can write to it.`,
          details: { auditDir: ctx.auditDir, error: String(error) },
        };
      }
      throw error;
    }

    try {
      await ctx.spawnSwamp(
        ["audit", "record", "--from-hook", "--tool", ctx.tool],
        payload.stdin,
        payload.env,
        ctx.abortSignal,
      );
    } catch (error) {
      return {
        name: "recording-smoke-test",
        status: "fail",
        message: `failed to spawn swamp: ${error}`,
        hint:
          "The swamp binary spawn failed. Verify swamp is installed and executable.",
        details: { error: String(error) },
      };
    }

    const rows = await readAuditRowsFromToday(ctx.auditDir);
    const found = rows.some((line) => {
      try {
        const entry = JSON.parse(line) as { command?: string };
        return entry.command === payload.expectedCommand;
      } catch {
        return false;
      }
    });

    if (found) {
      return {
        name: "recording-smoke-test",
        status: "pass",
        message: `synthetic ${ctx.tool} payload landed in today's audit JSONL`,
      };
    }

    return await diagnoseMissingRow(ctx, payload.expectedCommand);
  },
};
