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
import type { ExtensionInstallEvent } from "../../libswamp/extensions/install.ts";
import type {
  RepoInitEvent,
  RepoUpgradeEvent,
} from "../../libswamp/repo/init.ts";
import {
  createRepoInitRenderer,
  createRepoUpgradeRenderer,
} from "./repo_init.ts";
import { assertPathStringIncludes } from "../../infrastructure/persistence/path_test_helpers.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({ noColor: true });

function makeInitData(
  tools: string[],
  vault: { name: string; type: string; created: boolean } | null = null,
) {
  return {
    path: "/tmp/test",
    version: "0.1.0",
    initializedAt: "2026-05-24T00:00:00Z",
    skillsCopied: [],
    instructionsFileCreated: true,
    settingsCreated: true,
    gitignoreAction: "created",
    tools,
    removedTools: [],
    prunableSettings: [],
    vault,
    tool: tools.length === 1 ? tools[0] : null,
    datastoreFormat: 2 as const,
  };
}

function captureLog(fn: () => void): string {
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
    fn();
  } finally {
    for (const [m, orig] of originals) {
      console[m] = orig;
    }
  }
  // deno-lint-ignore no-control-regex
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

function captureInitOutput(
  events: RepoInitEvent[],
  mode: "log" | "json",
): string {
  return captureLog(() => {
    const renderer = createRepoInitRenderer(mode);
    const handlers = renderer.handlers();
    for (const event of events) {
      switch (event.kind) {
        case "initializing":
          handlers.initializing?.(event);
          break;
        case "completed":
          handlers.completed?.(event);
          break;
        case "error":
          handlers.error?.(event);
          break;
      }
    }
  });
}

Deno.test(
  "LogRepoInitRenderer: shows claude-specific guidance for claude tool",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData(["claude"]) },
    ], "log");

    assertStringIncludes(output, "Your Swamp repo is ready.");
    assertStringIncludes(output, "/swamp-getting-started");
    assertStringIncludes(output, "first automation");
    assertStringIncludes(output, "swamp-club.com/manual");
  },
);

Deno.test(
  "LogRepoInitRenderer: shows cursor-specific guidance for cursor tool",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData(["cursor"]) },
    ], "log");

    assertStringIncludes(output, "Your Swamp repo is ready.");
    assertStringIncludes(output, "Cursor");
    assertStringIncludes(output, "/swamp-getting-started");
    assertStringIncludes(output, "first automation");
    assertStringIncludes(output, "swamp-club.com/manual");
  },
);

Deno.test(
  "LogRepoInitRenderer: shows per-tool guidance for multi-tool init",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData(["claude", "cursor"]) },
    ], "log");

    assertStringIncludes(output, "Your Swamp repo is ready.");
    assertStringIncludes(output, "Start Claude Code");
    assertStringIncludes(output, "Open this project in Cursor");
  },
);

Deno.test(
  "LogRepoInitRenderer: shows generic next step when no tools enrolled",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData([]) },
    ], "log");

    assertStringIncludes(output, "What's next:");
    assertStringIncludes(output, "swamp --help");
  },
);

Deno.test(
  "LogRepoInitRenderer: does not show community login nudge",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData(["cursor"]) },
    ], "log");

    assertEquals(output.includes("swamp auth login"), false);
  },
);

Deno.test(
  "LogRepoInitRenderer: reports the default vault it created or kept",
  () => {
    const created = captureInitOutput([
      {
        kind: "completed",
        data: makeInitData([], {
          name: "default",
          type: "local_encryption",
          created: true,
        }),
      },
    ], "log");
    assertStringIncludes(
      created,
      "Created vault default (local_encryption) for secrets and sensitive outputs",
    );

    const kept = captureInitOutput([
      {
        kind: "completed",
        data: makeInitData([], {
          name: "default",
          type: "@swamp/aws-sm",
          created: false,
        }),
      },
    ], "log");
    assertStringIncludes(kept, "Kept existing vault default (@swamp/aws-sm)");

    const none = captureInitOutput([
      { kind: "completed", data: makeInitData([]) },
    ], "log");
    assertEquals(none.includes("vault"), false);
  },
);

Deno.test(
  "JsonRepoInitRenderer: includes the vault field",
  () => {
    const vault = { name: "default", type: "local_encryption", created: true };
    const output = captureInitOutput([
      { kind: "completed", data: makeInitData([], vault) },
    ], "json");
    assertEquals(JSON.parse(output).vault, vault);

    const skipped = captureInitOutput([
      { kind: "completed", data: makeInitData([]) },
    ], "json");
    assertEquals(JSON.parse(skipped).vault, null);
  },
);

Deno.test(
  "JsonRepoInitRenderer: includes nextSteps array in JSON output",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData(["claude"]) },
    ], "json");

    const parsed = JSON.parse(output);
    assertEquals(Array.isArray(parsed.nextSteps), true);
    assertEquals(parsed.nextSteps.length, 1);
    assertStringIncludes(parsed.nextSteps[0], "/swamp-getting-started");
  },
);

Deno.test(
  "JsonRepoInitRenderer: includes generic nextStep when no tools enrolled",
  () => {
    const output = captureInitOutput([
      { kind: "initializing" },
      { kind: "completed", data: makeInitData([]) },
    ], "json");

    const parsed = JSON.parse(output);
    assertEquals(parsed.nextSteps.length, 1);
    assertStringIncludes(parsed.nextSteps[0], "swamp --help");
  },
);

function captureUpgradeLogOutput(
  events: RepoUpgradeEvent[],
): string {
  return captureLog(() => {
    const renderer = createRepoUpgradeRenderer("log");
    const handlers = renderer.handlers();
    for (const event of events) {
      switch (event.kind) {
        case "upgrading":
          handlers.upgrading?.(event);
          break;
        case "extensions":
          handlers.extensions?.(event);
          break;
        case "completed":
          handlers.completed?.(event);
          break;
        case "error":
          handlers.error?.(event);
          break;
      }
    }
  });
}

/**
 * runs events through the JSON renderer and captures stdout, to assert one
 * top-level JSON object per invocation
 */
function captureStdout(
  events: RepoUpgradeEvent[],
): string {
  const originalLog = console.log;
  const chunks: string[] = [];
  console.log = (...args: unknown[]) => {
    chunks.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const renderer = createRepoUpgradeRenderer("json");
    const handlers = renderer.handlers();
    for (const event of events) {
      switch (event.kind) {
        case "upgrading":
          handlers.upgrading?.(event);
          break;
        case "extensions":
          handlers.extensions?.(event);
          break;
        case "completed":
          handlers.completed?.(event);
          break;
        case "error":
          handlers.error?.(event);
          break;
      }
    }
  } finally {
    console.log = originalLog;
  }
  return chunks.join("\n");
}

Deno.test(
  "JsonRepoUpgradeRenderer: emits exactly one top-level JSON object (no double-JSON)",
  () => {
    // guards against the extensions envelope printing its own JSON mid-stream,
    // which would leave stdout as two documents
    const installCompleted: ExtensionInstallEvent = {
      kind: "completed",
      data: {
        entries: [
          { name: "@me/ext", version: "1.0.0", status: "migrated" },
        ],
        installed: 0,
        migrated: 1,
        upToDate: 0,
        failed: 0,
      },
    };
    const output = captureStdout([
      { kind: "upgrading" },
      { kind: "extensions", event: { kind: "resolving" } },
      {
        kind: "extensions",
        event: { kind: "migrating", name: "@me/ext", version: "1.0.0" },
      },
      { kind: "extensions", event: installCompleted },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: [],
          tools: [],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: [],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    const parsed = JSON.parse(output);
    assertEquals(typeof parsed, "object");
    assertEquals(parsed.newVersion, "0.1.1");
    assertEquals(parsed.extensionInstall.migrated, 1);
    assertEquals(parsed.extensionInstall.entries[0].name, "@me/ext");
  },
);

Deno.test(
  "JsonRepoUpgradeRenderer: omits extensionInstall when no install pass ran",
  () => {
    const output = captureStdout([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: [],
          tools: [],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: [],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    const parsed = JSON.parse(output);
    assertEquals(parsed.extensionInstall, undefined);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: shadowing warning lists skill names explicitly",
  () => {
    const output = captureUpgradeLogOutput([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: ["swamp", "swamp-getting-started"],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: ["claude"],
          tools: ["claude"],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [
            {
              skillsDir: "/home/user/.claude/skills",
              names: ["swamp", "swamp-getting-started"],
            },
          ],
          changedFiles: [],
          untrustedCollectives: [],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    assertStringIncludes(
      output,
      "Local copies of swamp, swamp-getting-started are shadowing",
    );
    assertPathStringIncludes(output, "/home/user/.claude/skills/swamp");
    assertPathStringIncludes(
      output,
      "/home/user/.claude/skills/swamp-getting-started",
    );
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: warns about untrusted collectives",
  () => {
    const output = captureUpgradeLogOutput([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: ["claude"],
          tools: ["claude"],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: ["acme", "dougschaefer"],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    assertStringIncludes(
      output,
      "Extensions from untrusted collectives: acme, dougschaefer",
    );
    assertStringIncludes(
      output,
      "swamp extension trust add acme",
    );
    assertStringIncludes(
      output,
      "swamp extension trust add dougschaefer",
    );
    assertStringIncludes(
      output,
      "swamp extension trust auto-trust on",
    );
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: no untrusted warning when list is empty",
  () => {
    const output = captureUpgradeLogOutput([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: ["claude"],
          tools: ["claude"],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: [],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    assertEquals(output.includes("untrusted collectives"), false);
  },
);

Deno.test(
  "JsonRepoUpgradeRenderer: includes untrustedCollectives in JSON output",
  () => {
    const output = captureStdout([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: [],
          tools: [],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: ["acme"],
          installSkipped: false,
          tool: null,
        },
      },
    ]);

    const parsed = JSON.parse(output);
    assertEquals(parsed.untrustedCollectives, ["acme"]);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: reports a skipped extension install pass",
  () => {
    const output = captureUpgradeLogOutput([
      { kind: "upgrading" },
      {
        kind: "completed",
        data: {
          path: "/tmp/x",
          previousVersion: "0.1.0",
          newVersion: "0.1.1",
          upgradedAt: "2026-04-24T00:00:00Z",
          skillsUpdated: [],
          instructionsUpdated: false,
          settingsUpdated: false,
          gitignoreAction: "unchanged",
          previousTools: [],
          tools: [],
          addedTools: [],
          removedTools: [],
          prunableSettings: [],
          extensionsToReinstall: [],
          localSkillCopies: [],
          changedFiles: [],
          untrustedCollectives: [],
          untrustedCollectivesSkipped: true,
          installSkipped: true,
          installSkippedReason: "Cannot resolve the s3 datastore",
          tool: null,
        },
      },
    ]);

    assertStringIncludes(
      output,
      "Skipped the extension install pass and the untrusted-collectives " +
        "check: Cannot resolve the s3 datastore",
    );
  },
);

function makeDroppedClaudeUpgrade(
  prunableSettings: { tool: string; paths: string[] }[],
): RepoUpgradeEvent {
  return {
    kind: "completed",
    data: {
      path: "/tmp/x",
      previousVersion: "0.1.0",
      newVersion: "0.1.1",
      upgradedAt: "2026-04-24T00:00:00Z",
      skillsUpdated: [],
      instructionsUpdated: false,
      settingsUpdated: false,
      gitignoreAction: "unchanged",
      previousTools: ["claude"],
      tools: ["codex"],
      addedTools: ["codex"],
      removedTools: ["claude"],
      prunableSettings,
      extensionsToReinstall: [],
      localSkillCopies: [],
      changedFiles: [],
      untrustedCollectives: [],
      installSkipped: false,
      tool: "codex",
    },
  };
}

function captureUpgradeLog(event: RepoUpgradeEvent): string {
  return captureLog(() => {
    const handlers = createRepoUpgradeRenderer("log").handlers();
    if (event.kind === "completed") handlers.completed?.(event);
  });
}

Deno.test(
  "LogRepoUpgradeRenderer: names a dropped tool's remaining settings and suggests swamp repo prune",
  () => {
    const output = captureUpgradeLog(makeDroppedClaudeUpgrade([
      { tool: "claude", paths: [".claude/settings.local.json"] },
    ]));
    assertStringIncludes(
      output,
      "claude was dropped from the enrolled tool list, but swamp's settings " +
        "for it remain in .claude/settings.local.json. " +
        "Run `swamp repo prune` to remove them.",
    );
    assertStringIncludes(
      output,
      "Other files in .claude/ were not deleted — remove them by hand if desired.",
    );
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: keeps the files-not-deleted note when a dropped tool has nothing to prune",
  () => {
    const output = captureUpgradeLog(makeDroppedClaudeUpgrade([]));
    assertStringIncludes(
      output,
      "claude was dropped from the enrolled tool list. Files in .claude/ " +
        "were not deleted — remove them by hand if desired.",
    );
    assertEquals(output.includes("swamp repo prune"), false);
  },
);

Deno.test(
  "LogRepoInitRenderer: suggests swamp repo prune for a tool dropped by init --force",
  () => {
    const output = captureInitOutput([{
      kind: "completed",
      data: {
        ...makeInitData(["codex"]),
        removedTools: ["cursor"],
        prunableSettings: [{ tool: "cursor", paths: [".cursor/hooks.json"] }],
      },
    }], "log");
    assertStringIncludes(output, "remain in .cursor/hooks.json");
    assertStringIncludes(output, "Run `swamp repo prune`");
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: notes leftovers from a tool dropped in an earlier upgrade",
  () => {
    const event = makeDroppedClaudeUpgrade([
      { tool: "claude", paths: [".claude/settings.local.json"] },
    ]);
    if (event.kind !== "completed") throw new Error("expected completed");
    const output = captureUpgradeLog({
      ...event,
      data: {
        ...event.data,
        previousTools: ["codex"],
        addedTools: [],
        removedTools: [],
      },
    });
    assertStringIncludes(
      output,
      "swamp's settings for claude, which is not enrolled, remain in " +
        ".claude/settings.local.json. Run `swamp repo prune` to remove them.",
    );
    assertEquals(output.includes("was dropped"), false);
    assertEquals(
      output.split("\n").some((line) =>
        line.startsWith("⚠ swamp's settings for claude")
      ),
      true,
    );
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: the leftovers note starts at column 0 below a Tools line",
  () => {
    const event = makeDroppedClaudeUpgrade([
      { tool: "cursor", paths: [".cursor/hooks.json"] },
    ]);
    const output = captureUpgradeLog(event);
    assertStringIncludes(output, "  Tools: [claude] → [codex]");
    assertEquals(
      output.split("\n").some((line) =>
        line.startsWith("⚠ swamp's settings for cursor")
      ),
      true,
    );
  },
);

const REENROLL_HINT =
  "If you still use claude, enroll it with `swamp repo upgrade --tool claude` " +
  "instead of pruning.";

function makeLeftoverClaudeUpgrade(
  tools: string[],
  removedTools: string[] = [],
): RepoUpgradeEvent {
  const event = makeDroppedClaudeUpgrade([
    { tool: "claude", paths: [".claude/settings.local.json"] },
  ]);
  if (event.kind !== "completed") throw new Error("expected completed");
  return {
    ...event,
    data: {
      ...event.data,
      previousTools: [...tools, ...removedTools],
      tools,
      addedTools: [],
      removedTools,
      tool: tools[0] ?? null,
    },
  };
}

Deno.test(
  "LogRepoUpgradeRenderer: suggests enrolling claude when no tools are enrolled and its settings remain",
  () => {
    const output = captureUpgradeLog(makeLeftoverClaudeUpgrade([]));
    assertStringIncludes(
      output,
      "Run `swamp repo prune` to remove them.\n  " + REENROLL_HINT,
    );
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: no enroll hint when another tool is enrolled",
  () => {
    const output = captureUpgradeLog(makeLeftoverClaudeUpgrade(["codex"]));
    assertStringIncludes(output, "which is not enrolled");
    assertEquals(output.includes("If you still use"), false);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: no enroll hint when claude was dropped in this run",
  () => {
    const output = captureUpgradeLog(makeLeftoverClaudeUpgrade([], ["claude"]));
    assertStringIncludes(output, "claude was dropped from the enrolled tool");
    assertEquals(output.includes("If you still use"), false);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: no enroll hint when only a non-default tool has leftovers",
  () => {
    const event = makeLeftoverClaudeUpgrade([]);
    if (event.kind !== "completed") throw new Error("expected completed");
    const output = captureUpgradeLog({
      ...event,
      data: {
        ...event.data,
        prunableSettings: [{
          tool: "kiro",
          paths: [".kiro/agents/swamp.json"],
        }],
      },
    });
    assertStringIncludes(output, "swamp's settings for kiro");
    assertEquals(output.includes("If you still use"), false);
  },
);

Deno.test(
  "LogRepoInitRenderer: suggests enrolling claude when no tools are enrolled and its settings remain",
  () => {
    const output = captureInitOutput([{
      kind: "completed",
      data: {
        ...makeInitData([]),
        prunableSettings: [
          { tool: "claude", paths: [".claude/settings.local.json"] },
        ],
      },
    }], "log");
    assertStringIncludes(
      output,
      "Run `swamp repo prune` to remove them.\n  " + REENROLL_HINT,
    );
  },
);

Deno.test(
  "LogRepoInitRenderer: reports the repo added to, or already in, the workspace list",
  () => {
    const added = captureInitOutput([{
      kind: "completed",
      data: {
        ...makeInitData([]),
        workspace: {
          registered: true,
          name: "infra",
          alreadyRegistered: false,
        },
      },
    }], "log");
    assertStringIncludes(added, "Added to your workspaces as infra");
    const listed = captureInitOutput([{
      kind: "completed",
      data: {
        ...makeInitData([]),
        workspace: { registered: true, name: "infra", alreadyRegistered: true },
      },
    }], "log");
    assertStringIncludes(listed, "Listed in your workspaces as infra");
    assertEquals(listed.includes("Added to your workspaces"), false);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: warns when the repo couldn't be added to the workspace list",
  () => {
    const event = makeDroppedClaudeUpgrade([]);
    if (event.kind !== "completed") throw new Error("unreachable");
    const output = captureUpgradeLog({
      ...event,
      data: {
        ...event.data,
        workspace: { registered: false, reason: "list unreadable" },
      },
    });
    assertStringIncludes(
      output,
      "Couldn't add this repo to your workspaces: list unreadable",
    );
    assertStringIncludes(
      output,
      'To add it later: swamp workspace import "/tmp/x"',
    );
  },
);

Deno.test(
  "LogRepoInitRenderer: prints no workspace line when none was attempted",
  () => {
    const output = captureInitOutput([{
      kind: "completed",
      data: makeInitData([]),
    }], "log");
    assertEquals(output.includes("workspaces"), false);
  },
);

Deno.test(
  "LogRepoUpgradeRenderer: shows the workspace as a field beside the other upgrade fields",
  () => {
    const event = makeDroppedClaudeUpgrade([]);
    if (event.kind !== "completed") throw new Error("unreachable");
    const listed = captureUpgradeLog({
      ...event,
      data: {
        ...event.data,
        workspace: { registered: true, name: "infra", alreadyRegistered: true },
      },
    });
    assertStringIncludes(listed, "  Workspace: listed as infra");
    const added = captureUpgradeLog({
      ...event,
      data: {
        ...event.data,
        workspace: {
          registered: true,
          name: "infra",
          alreadyRegistered: false,
        },
      },
    });
    assertStringIncludes(added, "  Workspace: added as infra");
  },
);

Deno.test(
  "LogRepoInitRenderer: names the v3 datastore a new repository starts on, and says nothing for format 2",
  () => {
    const v3 = captureInitOutput([{
      kind: "completed",
      data: {
        ...makeInitData(["claude"]),
        datastoreFormat: 3,
        datastorePath: ".swamp/commits",
      },
    }], "log");
    assertStringIncludes(v3, "Datastore: format 3 (v3 commit log)");
    assertStringIncludes(v3, ".swamp/commits");
    const v2 = captureInitOutput([{
      kind: "completed",
      data: makeInitData(["claude"]),
    }], "log");
    assertEquals(v2.includes("Datastore: format"), false);
  },
);

Deno.test(
  "LogRepoInitRenderer: names no location for a v3 datastore this init did not create",
  () => {
    const out = captureInitOutput([{
      kind: "completed",
      data: { ...makeInitData(["claude"]), datastoreFormat: 3 },
    }], "log");
    assertStringIncludes(out, "Datastore: format 3 (v3 commit log)");
    assertEquals(out.includes(".swamp/commits"), false);
  },
);
