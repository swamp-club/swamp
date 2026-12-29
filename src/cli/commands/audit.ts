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

import { AuditTimelineReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { isAbsolute, join, resolve } from "@std/path";
import {
  createContext,
  findAncestorRepoDir,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { AuditTimelineResponse } from "../../serve/protocol.ts";
import { auditInstallCommand, auditUninstallCommand } from "./audit_install.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;
import {
  auditRetentionDays,
  AuditService,
  DEFAULT_AUDIT_RETENTION_DAYS,
} from "../../domain/audit/audit_service.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import {
  type BashCommandEntry,
  createBashCommandEntry,
} from "../../domain/audit/audit_command_entry.ts";
import { JsonlAuditRepository } from "../../infrastructure/persistence/jsonl_audit_repository.ts";
import { SWAMP_MARKER_FILE } from "../../infrastructure/persistence/paths.ts";
import {
  type HookTool,
  normalizeHookInput,
} from "../../domain/audit/hook_input.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { resolvePrimaryTool } from "../../domain/repo/primary_tool.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { Utf8StreamDecoder } from "../../domain/utf8_stream_decoder.ts";
import {
  auditTimeline,
  type AuditTimelineData,
  createAuditTimelineDeps,
} from "../../libswamp/audit/timeline.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createAuditTimelineRenderer } from "../../presentation/renderers/audit_timeline.ts";
import { auditAlertsCommand } from "./audit_alerts.ts";
import { auditExportCommand } from "./audit_export.ts";
import { auditLogCommand } from "./audit_log.ts";
import { auditReportCommand } from "./audit_report.ts";
import { auditRotateKeyCommand } from "./audit_rotate_key.ts";
import { auditVerifyCommand } from "./audit_verify.ts";

export async function readHookStream(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const decoder = new Utf8StreamDecoder();
  const chunks: string[] = [];

  for await (const chunk of stream) {
    chunks.push(decoder.decode(chunk));
  }

  return chunks.join("");
}

/**
 * kiro IDE passes postToolUse data in USER_PROMPT rather than stdin; fall back
 * to stdin for kiro-cli.
 */
function readHookInput(tool: HookTool): Promise<string> {
  if (tool === "kiro") {
    const envInput = Deno.env.get("USER_PROMPT");
    if (envInput) return Promise.resolve(envInput);
  }
  return readHookStream(Deno.stdin.readable);
}

export interface AuditHookTarget {
  explicitRepoDir?: string;
  hookCwd?: string;
  envRepoDir?: string;
  processCwd: string;
  findRepo?: (startDir: string) => string | null;
}

function hasRepoMarker(dir: string): boolean {
  try {
    return Deno.statSync(join(dir, SWAMP_MARKER_FILE)).isFile;
  } catch {
    return false;
  }
}

/**
 * an explicit --repo-dir is used as given (null if not a repo); else the hook
 * cwd, SWAMP_REPO_DIR, then the process cwd, each walked up to .swamp.yaml.
 * Null means no .swamp/ is created outside a repo.
 */
export function resolveAuditRepoDir(target: AuditHookTarget): string | null {
  const findRepo = target.findRepo ?? findAncestorRepoDir;

  if (target.explicitRepoDir !== undefined) {
    const dir = resolve(target.explicitRepoDir);
    return hasRepoMarker(dir) ? dir : null;
  }

  if (target.hookCwd && isAbsolute(target.hookCwd)) {
    // Check the cwd itself first: the ancestor walk spawns git, and the
    // agent usually runs from the repo root.
    if (hasRepoMarker(target.hookCwd)) return resolve(target.hookCwd);
    const dir = findRepo(target.hookCwd);
    if (dir !== null) return dir;
  }

  if (target.envRepoDir) {
    const dir = resolve(target.envRepoDir);
    if (hasRepoMarker(dir)) return dir;
  }

  return findRepo(target.processCwd);
}

/** never throws: it runs inside the audit hook. */
export async function resolveRepoAuditRetentionDays(
  repoDir: string,
): Promise<number> {
  try {
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    const policy = RetentionPolicy.fromConfig(marker?.garbageCollection);
    // Like every other kind, the repo's value applies only when retention
    // is automatic; otherwise the log keeps its own 7 days.
    return auditRetentionDays(
      policy.automatic ? policy.retentionMs("audit") : undefined,
    );
  } catch {
    return DEFAULT_AUDIT_RETENTION_DAYS;
  }
}

export async function recordHookEntry(
  entry: BashCommandEntry,
  target: AuditHookTarget,
  options: { cleanup?: boolean } = {},
): Promise<boolean> {
  const repoDir = resolveAuditRepoDir(target);
  if (repoDir === null) {
    return false;
  }

  const repository = new JsonlAuditRepository(repoDir);
  await repository.append(entry);

  if (options.cleanup ?? true) {
    const service = new AuditService(repository);
    await service.cleanupOldAuditData(
      await resolveRepoAuditRetentionDays(repoDir),
    );
  }
  return true;
}

const VALID_HOOK_TOOLS: HookTool[] = [
  "claude",
  "cursor",
  "kiro",
  "opencode",
  "copilot",
  "pi",
  "antigravity",
];

export const auditRecordCommand = new Command()
  .name("record")
  .description("Record a bash command from a hook")
  .option("--from-hook", "Required: indicates input comes from a hook", {
    required: true,
  })
  .option("--tool <tool:string>", "AI tool providing hook input", {
    default: "claude",
  })
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .action(async function (options) {
    try {
      const tool = options.tool as HookTool;
      if (!VALID_HOOK_TOOLS.includes(tool)) {
        return;
      }

      const input = await readHookInput(tool);
      if (!input.trim()) {
        return;
      }

      const raw = JSON.parse(input) as Record<string, unknown>;
      const normalized = normalizeHookInput(tool, raw);

      if (!normalized) {
        return;
      }

      const failure = normalized.isFailure
        ? {
          exitCode: normalized.exitCode,
          error: normalized.errorMessage,
        }
        : undefined;

      const entry = createBashCommandEntry(
        normalized.sessionId,
        normalized.command,
        normalized.cwd || resolveRepoDir(options.repoDir as string | undefined),
        failure,
      );

      await recordHookEntry(entry, {
        explicitRepoDir: options.repoDir as string | undefined,
        hookCwd: normalized.cwd,
        envRepoDir: Deno.env.get("SWAMP_REPO_DIR"),
        processCwd: Deno.cwd(),
      });
    } catch {
      // Must never throw - this is a hook command.
      // Errors would disrupt the user's coding session.
    }
  });

/**
 * hidden() must stay ahead of the subcommand chain: Cliffy applies it to the
 * command last selected.
 */
export const auditCommand = withRemoteOptions(
  new Command()
    .name("audit")
    .description("View audit timeline of swamp vs direct CLI commands")
    .hidden()
    .example("View audit timeline", "swamp audit")
    .example("Last 4 hours", "swamp audit --hours 4")
    .example("Include all commands", "swamp audit --all")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option("--hours <hours:number>", "Number of hours to analyze", {
      default: 24,
    })
    .option("--all", "Show all commands including noise (ls, cat, etc.)")
    .option("--session <id:string>", "Filter by session ID")
    .option(
      "--include-diagnostic",
      "Include rows written by `swamp doctor audit`'s smoke test (filtered by default)",
    ),
).action(async function (options: AnyOptions) {
  const ctx = createContext(options as GlobalOptions, ["audit"]);
  ctx.logger.debug`Fetching audit timeline`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<AuditTimelineResponse>(
      { server, token },
      {
        type: "audit.timeline",
        payload: {
          hours: options.hours,
          showAll: options.all ?? false,
          sessionId: options.session,
          includeDiagnostic: options.includeDiagnostic ?? false,
        },
      },
      AuditTimelineReplySchema,
    );
    const renderer = createAuditTimelineRenderer(ctx.outputMode);
    renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as AuditTimelineData,
    });
    return;
  }

  const { repoDir } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: ctx.outputMode,
  });

  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(RepoPath.create(repoDir));
  const configuredTool = resolvePrimaryTool(marker);

  const libCtx = createLibSwampContext({ logger: ctx.logger });
  const deps = createAuditTimelineDeps(repoDir);
  const renderer = createAuditTimelineRenderer(ctx.outputMode);
  await consumeStream(
    auditTimeline(libCtx, deps, {
      hours: options.hours,
      showAll: options.all ?? false,
      sessionId: options.session,
      tool: configuredTool,
      includeDiagnostic: options.includeDiagnostic ?? false,
    }),
    renderer.handlers(),
  );

  ctx.logger.debug("Audit command completed");
}).command("record", auditRecordCommand)
  .command("alerts", auditAlertsCommand)
  .command("export", auditExportCommand)
  .command("install", auditInstallCommand)
  .command("log", auditLogCommand)
  .command("report", auditReportCommand)
  .command("rotate-key", auditRotateKeyCommand)
  .command("uninstall", auditUninstallCommand)
  .command("verify", auditVerifyCommand);
