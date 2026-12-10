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

import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  ExtensionInstallData,
  ExtensionInstallEvent,
} from "../../libswamp/extensions/install.ts";
import type {
  PrunableToolSettings,
  RepoInitEvent,
  RepoUpgradeEvent,
  RepoWorkspaceRegistration,
} from "../../libswamp/repo/init.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { createExtensionInstallRenderer } from "./extension_install.ts";
import { reenrollHint } from "./repo_prune.ts";
import { join } from "@std/path";
import { bold, dim, yellow } from "@std/fmt/colors";

function formatToolsList(tools: readonly string[]): string {
  return tools.length === 0 ? "none" : tools.join(", ");
}

interface ToolGuidance {
  launch: string;
  command: string;
  nextStepSummary: string;
}

const TOOL_GUIDANCE: Record<string, ToolGuidance> = {
  claude: {
    launch: "Start Claude Code in this repository, then run:",
    command: "/swamp-getting-started",
    nextStepSummary: "Start Claude Code and run /swamp-getting-started",
  },
  cursor: {
    launch: "Open this project in Cursor, then run:",
    command: "/swamp-getting-started",
    nextStepSummary:
      "Open this project in Cursor and run /swamp-getting-started",
  },
  kiro: {
    launch: "Open this project in Kiro, then select from the / menu:",
    command: "swamp-getting-started",
    nextStepSummary:
      "Open this project in Kiro and select swamp-getting-started from the / menu",
  },
  codex: {
    launch: "Run codex in this directory, then invoke:",
    command: "$swamp-getting-started",
    nextStepSummary: "Run `codex` and invoke $swamp-getting-started",
  },
  amp: {
    launch: "Run amp in this directory and say:",
    command: '"I am new to swamp"',
    nextStepSummary: 'Run `amp` in this directory and say "I am new to swamp"',
  },
  copilot: {
    launch: "Open this project in VS Code with Copilot and say:",
    command: '"I am new to swamp"',
    nextStepSummary:
      'Open this project in VS Code with Copilot and say "I am new to swamp"',
  },
  opencode: {
    launch: "Run opencode in this directory and say:",
    command: '"I am new to swamp"',
    nextStepSummary:
      'Run `opencode` in this directory and say "I am new to swamp"',
  },
  pi: {
    launch: "Run pi in this directory, then invoke:",
    command: "/skill:swamp-getting-started",
    nextStepSummary:
      "Run `pi` in this directory and invoke /skill:swamp-getting-started",
  },
  antigravity: {
    launch: "Run agy in this directory, then invoke:",
    command: "/skill:swamp-getting-started",
    nextStepSummary:
      "Run `agy` in this directory and invoke /skill:swamp-getting-started",
  },
};

function renderToolGuidance(tool: string): void {
  const guidance = TOOL_GUIDANCE[tool];
  if (!guidance) return;
  writeOutput(guidance.launch);
  writeOutput("");
  writeOutput(`  ${bold(guidance.command)}`);
}

const TOOL_CLEANUP_PATHS: Partial<Record<string, readonly string[]>> = {
  amp: [".amp/", ".agents/skills/"],
  claude: [".claude/"],
  cursor: [".cursor/"],
  kiro: [".kiro/", ".vscode/settings.local.json"],
  opencode: [".opencode/", ".agents/skills/"],
  codex: [".agents/skills/"],
  copilot: [".agents/skills/", ".github/hooks/"],
  pi: [".pi/", ".agents/skills/"],
  antigravity: [".agents/hooks.json", ".agents/skills/"],
};

/**
 * empty when every path is shared, so the note is suppressed rather than
 * telling the user to delete files another enrolled tool still uses
 */
function orphanedPathsFor(
  dropped: string,
  remaining: readonly string[],
): string[] {
  const droppedPaths = TOOL_CLEANUP_PATHS[dropped] ?? [`.${dropped}/`];
  const stillUsedPaths = new Set<string>();
  for (const tool of remaining) {
    for (const path of TOOL_CLEANUP_PATHS[tool] ?? []) {
      stillUsedPaths.add(path);
    }
  }
  return droppedPaths.filter((p) => !stillUsedPaths.has(p));
}

function droppedToolLines(
  dropped: string,
  remaining: readonly string[],
  prunable: readonly PrunableToolSettings[],
): string[] {
  const orphaned = orphanedPathsFor(dropped, remaining);
  const settings = prunable.find((p) => p.tool === dropped)?.paths ?? [];
  if (settings.length === 0) {
    if (orphaned.length === 0) return [];
    return [
      `${yellow("⚠")} ${dropped} was dropped from the enrolled tool list. ` +
      `Files in ${orphaned.join(", ")} were not deleted — ` +
      `remove them by hand if desired.`,
    ];
  }
  const lines = [
    `${yellow("⚠")} ${dropped} was dropped from the enrolled tool list, ` +
    `but swamp's settings for it remain in ${settings.join(", ")}. ` +
    `Run \`swamp repo prune\` to remove them.`,
  ];
  if (orphaned.length > 0) {
    lines.push(
      `  Other files in ${orphaned.join(", ")} were not deleted — ` +
        `remove them by hand if desired.`,
    );
  }
  return lines;
}

// leftovers from a tool dropped in an earlier run, which droppedToolLines misses
function leftoverSettingsLines(
  prunable: readonly PrunableToolSettings[],
  removedTools: readonly string[],
  enrolledTools: readonly string[],
): string[] {
  return prunable
    .filter((p) => !removedTools.includes(p.tool))
    .flatMap((p) => {
      const lines = [
        `${
          yellow("⚠")
        } swamp's settings for ${p.tool}, which is not enrolled, ` +
        `remain in ${p.paths.join(", ")}. ` +
        `Run \`swamp repo prune\` to remove them.`,
      ];
      const hint = reenrollHint(enrolledTools, [p.tool]);
      if (hint !== null) lines.push(`  ${hint}`);
      return lines;
    });
}

function workspaceLines(
  workspace: RepoWorkspaceRegistration,
  path: string,
  form: "sentence" | "field",
): string[] {
  if (!workspace.registered) {
    return [
      `${
        yellow("⚠")
      } Couldn't add this repo to your workspaces: ${workspace.reason}`,
      `  To add it later: swamp workspace import "${path}"`,
    ];
  }
  const verb = workspace.alreadyRegistered ? "listed" : "added";
  return [
    form === "field"
      ? `Workspace: ${verb} as ${bold(workspace.name)}`
      : `${
        workspace.alreadyRegistered ? "Listed in" : "Added to"
      } your workspaces as ${bold(workspace.name)}`,
  ];
}

class LogRepoInitRenderer implements Renderer<RepoInitEvent> {
  handlers(): EventHandlers<RepoInitEvent> {
    return {
      initializing: () => {},
      completed: (e) => {
        const data = e.data;
        writeOutput("");
        writeOutput(
          "    ███████╗██╗    ██╗ █████╗ ███╗   ███╗██████╗",
        );
        writeOutput(
          "    ██╔════╝██║    ██║██╔══██╗████╗ ████║██╔══██╗",
        );
        writeOutput(
          "    ███████╗██║ █╗ ██║███████║██╔████╔██║██████╔╝",
        );
        writeOutput(
          "    ╚════██║██║███╗██║██╔══██║██║╚██╔╝██║██╔═══╝",
        );
        writeOutput(
          "    ███████║╚███╔███╔╝██║  ██║██║ ╚═╝ ██║██║",
        );
        writeOutput(
          "    ╚══════╝ ╚══╝╚══╝ ╚═╝  ╚═╝╚═╝     ╚═╝╚═╝",
        );
        writeOutput("");
        writeOutput(
          "    ╔═══════════════════════════════════════════╗",
        );
        writeOutput(
          "    ║  WELCOME TO THE CLUB                      ║",
        );
        writeOutput(
          "    ║  for hackers, by hackers                  ║",
        );
        writeOutput(
          "    ╚═══════════════════════════════════════════╝",
        );
        writeOutput("");
        writeOutput(
          `Initialized swamp repository at ${bold(data.path)} ${
            dim(`(tools: ${formatToolsList(data.tools)})`)
          }`,
        );
        if (data.datastoreNotice) {
          writeOutput(yellow(data.datastoreNotice));
        }
        if (data.datastoreFormat === 3) {
          writeOutput(
            "Datastore: format 3 (v3 commit log)" +
              (data.datastorePath ? ` ${dim(`in ${data.datastorePath}`)}` : ""),
          );
        }
        if (data.vault) {
          writeOutput(
            data.vault.created
              ? `Created vault ${bold(data.vault.name)} ${
                dim(`(${data.vault.type})`)
              } for secrets and sensitive outputs`
              : `Kept existing vault ${bold(data.vault.name)} ${
                dim(`(${data.vault.type})`)
              }`,
          );
        }
        if (data.workspace) {
          for (
            const line of workspaceLines(data.workspace, data.path, "sentence")
          ) {
            writeOutput(line);
          }
        }

        for (const removed of data.removedTools) {
          for (
            const line of droppedToolLines(
              removed,
              data.tools,
              data.prunableSettings,
            )
          ) {
            writeOutput(line);
          }
        }
        for (
          const line of leftoverSettingsLines(
            data.prunableSettings,
            data.removedTools,
            data.tools,
          )
        ) {
          writeOutput(line);
        }

        const knownTools = data.tools.filter((t) => t in TOOL_GUIDANCE);

        writeOutput("");
        if (knownTools.length > 0) {
          writeOutput(bold("Your Swamp repo is ready."));
          writeOutput("");
          for (let i = 0; i < knownTools.length; i++) {
            if (i > 0) writeOutput("");
            renderToolGuidance(knownTools[i]);
          }
          writeOutput("");
          writeOutput(
            "Start with a task you already repeat. Your agent will help you",
          );
          writeOutput(
            "create, run, and inspect your first automation.",
          );
        } else {
          writeOutput(bold("What's next:"));
          writeOutput(
            "  → Run `swamp --help` to see available commands",
          );
        }

        writeOutput("");
        writeOutput(
          `Learn more: ${dim("https://swamp-club.com/manual")}`,
        );
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonRepoInitRenderer implements Renderer<RepoInitEvent> {
  handlers(): EventHandlers<RepoInitEvent> {
    return {
      initializing: () => {},
      completed: (e) => {
        const steps = e.data.tools
          .map((t) => TOOL_GUIDANCE[t]?.nextStepSummary)
          .filter((s): s is string => s !== undefined);
        if (steps.length === 0) {
          steps.push("Run `swamp --help` to see available commands");
        }
        console.log(JSON.stringify({ ...e.data, nextSteps: steps }, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class LogRepoUpgradeRenderer implements Renderer<RepoUpgradeEvent> {
  handlers(): EventHandlers<RepoUpgradeEvent> {
    const installRenderer = createExtensionInstallRenderer("log");
    const installHandlers = installRenderer.handlers();
    return {
      upgrading: () => {},
      extensions: (e) => dispatchInstallEvent(installHandlers, e.event),
      completed: (e) => {
        const data = e.data;
        writeOutput(
          `Upgraded swamp repository: ${bold(data.previousVersion)} → ${
            bold(data.newVersion)
          } ${dim(`(tools: ${formatToolsList(data.tools)})`)}`,
        );

        if (data.addedTools.length > 0 || data.removedTools.length > 0) {
          const before = formatToolsList(data.previousTools);
          const after = formatToolsList(data.tools);
          writeOutput(`  Tools: [${before}] → [${after}]`);
          for (const removed of data.removedTools) {
            for (
              const line of droppedToolLines(
                removed,
                data.tools,
                data.prunableSettings,
              )
            ) {
              writeOutput(`  ${line}`);
            }
          }
          for (const entry of data.extensionsToReinstall) {
            const list = entry.names.join(", ");
            writeOutput(
              `  ${entry.names.length} extension(s) installed for the ` +
                `previous tool were NOT copied to ${entry.tool}. ` +
                `Run \`swamp extension pull <name> --force\` to install ` +
                `for all enrolled tools: ${list}`,
            );
          }
        }
        for (
          const line of leftoverSettingsLines(
            data.prunableSettings,
            data.removedTools,
            data.tools,
          )
        ) {
          writeOutput(line);
        }

        if (data.localSkillCopies.length > 0) {
          const allNames = data.localSkillCopies.flatMap((c) => c.names);
          writeOutput(
            `${yellow("⚠")} Local copies of ${
              allNames.join(", ")
            } are shadowing the ` +
              "globally installed skills. Delete them manually:",
          );
          for (const copy of data.localSkillCopies) {
            for (const name of copy.names) {
              writeOutput(`  ${join(copy.skillsDir, name)}`);
            }
          }
        }

        if (data.installSkipped) {
          const alsoSkipped = data.untrustedCollectivesSkipped
            ? " and the untrusted-collectives check"
            : "";
          writeOutput(
            `${yellow("⚠")} Skipped the extension install pass${alsoSkipped}: ${
              data.installSkippedReason ?? "its dependencies are unavailable"
            }`,
          );
        } else if (data.untrustedCollectivesSkipped) {
          writeOutput(
            `${yellow("⚠")} Skipped the untrusted-collectives check: the ` +
              `extension lockfile could not be resolved`,
          );
        }

        if (data.untrustedCollectives.length > 0) {
          writeOutput(
            `${yellow("⚠")} Extensions from untrusted collectives: ${
              data.untrustedCollectives.join(", ")
            }`,
          );
          writeOutput(
            "  These extensions will not auto-resolve until their collectives are trusted.",
          );
          for (const collective of data.untrustedCollectives) {
            writeOutput(
              `  To trust: swamp extension trust add ${collective}`,
            );
          }
          writeOutput(
            "  Or trust all membership collectives: swamp extension trust auto-trust on",
          );
        }

        writeOutput(
          "  Skills updated: " + data.skillsUpdated.join(", "),
        );
        writeOutput(
          "  Instructions: " +
            (data.instructionsUpdated ? "updated" : "unchanged"),
        );
        writeOutput(
          "  Settings: " +
            (data.settingsUpdated ? "updated" : "unchanged"),
        );
        writeOutput("  .gitignore: " + data.gitignoreAction);
        if (data.workspace) {
          for (
            const line of workspaceLines(data.workspace, data.path, "field")
          ) {
            writeOutput(`  ${line}`);
          }
        }

        if (data.changedFiles.length > 0) {
          writeOutput("  Changed files:");
          for (const file of data.changedFiles) {
            writeOutput(`    ${file}`);
          }
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonRepoUpgradeRenderer implements Renderer<RepoUpgradeEvent> {
  handlers(): EventHandlers<RepoUpgradeEvent> {
    // json mode emits exactly one top-level object, so fold the install summary
    // into the final completed object instead of delegating to the json install
    // renderer, which prints its own
    let extensionInstall: ExtensionInstallData | undefined;
    return {
      upgrading: () => {},
      extensions: (e) => {
        if (e.event.kind === "completed") {
          extensionInstall = e.event.data;
        }
      },
      completed: (e) => {
        const payload = extensionInstall
          ? { ...e.data, extensionInstall }
          : e.data;
        console.log(JSON.stringify(payload, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

function dispatchInstallEvent(
  handlers: EventHandlers<ExtensionInstallEvent>,
  event: ExtensionInstallEvent,
): void {
  switch (event.kind) {
    case "resolving":
      handlers.resolving?.(event);
      return;
    case "installing":
      handlers.installing?.(event);
      return;
    case "migrating":
      handlers.migrating?.(event);
      return;
    case "completed":
      handlers.completed?.(event);
      return;
    case "error":
      handlers.error?.(event);
      return;
  }
}

export function createRepoInitRenderer(
  mode: OutputMode,
): Renderer<RepoInitEvent> {
  switch (mode) {
    case "json":
      return new JsonRepoInitRenderer();
    case "log":
      return new LogRepoInitRenderer();
  }
}

export function createRepoUpgradeRenderer(
  mode: OutputMode,
): Renderer<RepoUpgradeEvent> {
  switch (mode) {
    case "json":
      return new JsonRepoUpgradeRenderer();
    case "log":
      return new LogRepoUpgradeRenderer();
  }
}
