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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type {
  AccessListCheckEntry,
  PersonalCollective,
} from "../../serve/oauth_access_list_resolution.ts";
import type { OutputMode } from "./output.ts";
import type {
  IneffectiveAdmin,
  IneffectiveRestriction,
} from "../../domain/access/serve_auth_config.ts";
import type { GrantFileCheckIssue } from "../../domain/access/grant_file_loader.ts";

export interface Version2ReadinessData {
  readonly ready: boolean;
  readonly refusals: readonly { key: string; suggestion?: string }[];
}

export interface ServeCheckConfigData {
  readonly configVersion?: 1 | 2;
  readonly version2?: Version2ReadinessData;
  readonly passed: boolean;
  readonly authMode: "none" | "token" | "oauth";
  readonly oauthProvider?: string;
  readonly entries: readonly AccessListCheckEntry[];
  readonly allowedCollectives: readonly string[];
  readonly wouldStart: boolean;
  /**
   * why the auth settings would stop serve starting; an unusable token secrets
   * key is reported in tokenSecretsKey.error instead
   */
  readonly refusal?: string;
  readonly tokenSecretsKey?: TokenSecretsKeyCheck;
  /**
   * Advisory: restriction entries that restrict nothing as written, such as
   * a `restricted-commands` name that is not a server command. They do not
   * fail the check.
   */
  readonly restrictionWarnings?: readonly IneffectiveRestriction[];
  /** advisory: admins entries that can match no principal; they do not fail the check */
  readonly adminWarnings?: readonly IneffectiveAdmin[];
  /**
   * Grant-file problems that would stop serve starting; any one fails the
   * check. Only grant files are read — stored grants are reported by serve
   * at startup.
   */
  readonly grantErrors?: readonly GrantFileCheckIssue[];
  readonly grantFilesChecked?: number;
  /**
   * advisory: grant type spellings that match no type as written, and grant
   * sources absent where the check ran; they do not fail the check
   */
  readonly grantWarnings?: readonly GrantFileCheckIssue[];
  /**
   * advisory: allowed collectives that are personal collectives, which
   * swamp-club leaves out of OAuth logins; they do not fail the check
   */
  readonly personalCollectiveWarnings?: readonly PersonalCollective[];
  /** advisory: MCP sign-in is on but the serve trusts no public host */
  readonly mcpOAuthWarning?: string;
  /** advisory: no app may sign in to /mcp, or an entry allows any tenant */
  readonly mcpOAuthClientWarnings?: readonly string[];
  /** advisory: route files a serve.yaml or --webhook route shadows */
  readonly webhookWarnings?: readonly WebhookRouteWarning[];
  /**
   * route files serve would refuse; serve still starts, but any one fails the
   * check so a bad file is caught before it reaches serve
   */
  readonly webhookRouteFileErrors?: readonly WebhookRouteFileError[];
  /** the routes directory is unusable; serve starts with no file routes */
  readonly webhookRoutesDirError?: string;
  /** serve would start with these sources stopped; any one fails the check */
  readonly eventSourceErrors?: readonly EventSourceIssue[];
  /** advisory: what could not be checked on this machine */
  readonly eventSourceWarnings?: readonly EventSourceIssue[];
}

export interface EventSourceIssue {
  readonly source: string;
  readonly message: string;
}

export interface WebhookRouteFileError {
  readonly file: string;
  readonly route?: string;
  readonly message: string;
}

export interface WebhookRouteWarning {
  readonly route: string;
  readonly workflow: string;
  readonly reason: string;
  readonly message: string;
}

/** Whether the external token secrets key resolves. Never holds the key. */
export interface TokenSecretsKeyCheck {
  readonly vault: string;
  readonly key: string;
  readonly status: "ok" | "failed";
  readonly error?: string;
}

const CHECKMARK = "✓";
const CROSS = "✗";
const ARROW = "→";

function entryLines(
  entries: readonly AccessListCheckEntry[],
  provider: string,
): string[] {
  return entries.map((e) =>
    e.status === "resolved"
      ? `  ${green(CHECKMARK)} ${esc(e.entry)} ${
        dim(`${ARROW} ${esc(String(e.sub))}`)
      }`
      : `  ${red(CROSS)} ${esc(e.entry)} ${
        red(`${ARROW} not found on ${provider}`)
      }`
  );
}

function grantIssueLocation(issue: GrantFileCheckIssue): string {
  return esc(
    issue.entry !== undefined
      ? `${issue.file} entry ${issue.entry}`
      : issue.file,
  );
}

function version2Lines(readiness: Version2ReadinessData): string[] {
  if (readiness.ready) {
    return [
      `${bold(cyan("Ready for version 2:"))} ${green("yes")} ${
        dim("(swamp serve check-config --upgrade stamps it)")
      }`,
    ];
  }
  return [
    `${bold(cyan("Ready for version 2:"))} ${yellow("no")} ${
      dim("(version 2 refuses unknown keys)")
    }`,
    ...readiness.refusals.map((refusal) =>
      `  ${yellow("•")} ${esc(refusal.key)}${
        refusal.suggestion === undefined
          ? ""
          : dim(` (did you mean ${esc(refusal.suggestion)}?)`)
      }`
    ),
  ];
}

export interface ServeConfigUpgradeData {
  readonly path: string;
  readonly fromVersion: 1 | 2;
  /** where the upgraded file went: a path, "-" for stdout, or null when nothing was written */
  readonly written: string | null;
  readonly refusals: readonly { key: string; suggestion?: string }[];
  /** the upgraded text, in JSON mode when it went to stdout */
  readonly text?: string;
}

export function renderServeConfigUpgrade(
  data: ServeConfigUpgradeData,
  mode: OutputMode,
  upgradedText: string | undefined,
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (data.written === "-" && upgradedText !== undefined) {
    // the file itself, so it can be piped
    writeOutput(upgradedText.replace(/\n$/, ""));
    return;
  }
  if (data.fromVersion === 2) {
    writeOutput(`${esc(data.path)} is already version 2; nothing to do.`);
    return;
  }
  if (data.written === null) {
    writeOutput(
      [
        `${red("✗")} Not upgraded: version 2 would refuse these keys in ${
          esc(data.path)
        }. Fix or remove them, then run --upgrade again.`,
        ...version2Lines({ ready: false, refusals: data.refusals }).slice(1),
      ].join("\n"),
    );
    return;
  }
  writeOutput(
    `${green("✓")} ${esc(data.written)} is now version 2. ${
      dim("Serve reads it at its next start or reload.")
    }`,
  );
}

export function renderServeCheckConfig(
  data: ServeCheckConfigData,
  mode: OutputMode,
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const lines: string[] = [];
  if (data.configVersion !== undefined) {
    lines.push(
      `${bold(cyan("Config version:"))} ${esc(String(data.configVersion))}`,
    );
  }
  if (data.version2 !== undefined) {
    for (const line of version2Lines(data.version2)) lines.push(line);
  }
  lines.push(`${bold(cyan("Auth mode:"))} ${bold(esc(data.authMode))}`);

  if (data.authMode !== "oauth" || data.oauthProvider === undefined) {
    lines.push(dim("  No usernames to resolve in this mode."));
  } else {
    const provider = esc(data.oauthProvider);
    lines.push(`${bold(cyan("OAuth provider:"))} ${provider}`);

    const admins = data.entries.filter((e) => e.kind === "admin");
    const allowedUsers = data.entries.filter((e) => e.kind === "allowed-user");

    lines.push("");
    lines.push(cyan("Admins:"));
    lines.push(...entryLines(admins, provider));

    if (allowedUsers.length > 0) {
      lines.push("");
      lines.push(cyan("Allowed users:"));
      lines.push(...entryLines(allowedUsers, provider));
    }

    if (data.allowedCollectives.length > 0) {
      lines.push("");
      lines.push(
        `${cyan("Allowed collectives:")} ${
          esc(data.allowedCollectives.join(", "))
        }`,
      );
      for (const personal of data.personalCollectiveWarnings ?? []) {
        lines.push(`  ${yellow("!")} ${esc(personal.message)}`);
      }
    }
  }

  if (data.refusal !== undefined) {
    lines.push("");
    lines.push(`${red(CROSS)} ${red("swamp serve would refuse to start:")}`);
    lines.push(`  ${esc(data.refusal)}`);
  }

  if (data.mcpOAuthWarning !== undefined) {
    lines.push("");
    lines.push(`${yellow("!")} ${esc(data.mcpOAuthWarning)}`);
  }

  for (const warning of data.mcpOAuthClientWarnings ?? []) {
    lines.push("");
    lines.push(`${yellow("!")} ${esc(warning)}`);
  }

  const adminWarnings = data.adminWarnings ?? [];
  if (adminWarnings.length > 0) {
    lines.push("");
    lines.push(cyan("Admin warnings:"));
    for (const warning of adminWarnings) {
      lines.push(`  ${yellow("!")} ${esc(warning.message)}`);
    }
  }

  const warnings = data.restrictionWarnings ?? [];
  if (warnings.length > 0) {
    lines.push("");
    lines.push(cyan("Restriction warnings:"));
    for (const warning of warnings) {
      lines.push(`  ${yellow("!")} ${esc(warning.message)}`);
    }
  }

  const webhookWarnings = data.webhookWarnings ?? [];
  if (webhookWarnings.length > 0) {
    lines.push("");
    lines.push(cyan("Webhook warnings:"));
    for (const warning of webhookWarnings) {
      lines.push(`  ${yellow("!")} ${esc(warning.message)}`);
    }
  }

  const routeFileErrors = data.webhookRouteFileErrors ?? [];
  const routesDirError = data.webhookRoutesDirError;
  if (routeFileErrors.length > 0 || routesDirError !== undefined) {
    lines.push("");
    lines.push(cyan("Webhook route file errors:"));
    if (routesDirError !== undefined) {
      lines.push(`  ${red(CROSS)} ${esc(routesDirError)}`);
    }
    for (const error of routeFileErrors) {
      lines.push(`  ${red(CROSS)} ${esc(error.message)}`);
    }
  }

  const sourceErrors = data.eventSourceErrors ?? [];
  const sourceWarnings = data.eventSourceWarnings ?? [];
  if (sourceErrors.length > 0 || sourceWarnings.length > 0) {
    lines.push("");
    lines.push(cyan("Event sources:"));
    for (const { source, message } of sourceErrors) {
      lines.push(`  ${red(CROSS)} ${esc(source)}: ${esc(message)}`);
    }
    for (const { source, message } of sourceWarnings) {
      lines.push(`  ${yellow("!")} ${esc(source)}: ${esc(message)}`);
    }
  }

  const grantErrors = data.grantErrors ?? [];
  const grantWarnings = data.grantWarnings ?? [];
  if (
    grantErrors.length === 0 && grantWarnings.length === 0 &&
    data.grantFilesChecked !== undefined
  ) {
    lines.push("");
    lines.push(
      `${cyan("Grant files:")} ${
        dim(
          `${esc(String(data.grantFilesChecked))} file(s) checked, no problems`,
        )
      }`,
    );
  } else if (grantErrors.length > 0 || grantWarnings.length > 0) {
    lines.push("");
    lines.push(
      data.grantFilesChecked === undefined
        ? cyan("Grant files:")
        : `${cyan("Grant files:")} ${
          dim(`${esc(String(data.grantFilesChecked))} file(s) checked`)
        }`,
    );
    for (const issue of grantErrors) {
      lines.push(
        `  ${red(CROSS)} ${grantIssueLocation(issue)}: ${esc(issue.message)}`,
      );
    }
    for (const issue of grantWarnings) {
      lines.push(
        `  ${yellow("!")} ${grantIssueLocation(issue)}: ${esc(issue.message)}`,
      );
    }
  }

  const tokenKey = data.tokenSecretsKey;
  if (tokenKey) {
    lines.push("");
    lines.push(
      `${bold(cyan("Token secrets key:"))} vault ${esc(tokenKey.vault)}, key ${
        esc(tokenKey.key)
      }`,
    );
    lines.push(
      tokenKey.status === "ok"
        ? `  ${green(CHECKMARK)} resolves to a usable 32-byte key`
        : `  ${red(CROSS)} ${red(esc(tokenKey.error ?? "not usable"))}`,
    );
  }

  const notFound = data.entries.filter((e) => e.status === "not-found").length;
  let result = green("PASSED");
  if (!data.passed) {
    const startsWithout = [
      ...(notFound > 0 ? [`${notFound} unknown name(s)`] : []),
      ...(routesDirError !== undefined
        ? ["webhook routes directory refused"]
        : []),
      ...(routeFileErrors.length > 0
        ? [`${routeFileErrors.length} webhook route file(s) refused`]
        : []),
      ...(sourceErrors.length > 0
        ? [
          `${
            new Set(sourceErrors.map((issue) => issue.source)).size
          } event source(s) that cannot run`,
        ]
        : []),
    ];
    const why = data.refusal !== undefined || tokenKey?.status === "failed" ||
        grantErrors.length > 0
      ? "swamp serve would refuse to start"
      : startsWithout.length > 0
      ? `${startsWithout.join(", ")}; swamp serve would start without them`
      : `${notFound} unknown name(s); swamp serve would start without them`;
    result = `${red("FAILED")} ${dim(`(${why})`)}`;
  }
  lines.push("");
  lines.push(`${bold(cyan("Result:"))} ${result}`);
  writeOutput(lines.join("\n"));
}
