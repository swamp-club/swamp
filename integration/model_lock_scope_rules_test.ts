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

/**
 * a file that takes per-model locks and runs a method must run it inside
 * runUnderModelLocks, or a nested swamp skips every lock this process holds;
 * nothing fails otherwise, so the sites are pinned
 */

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  assertPinnedSet,
  callArguments,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  ROOT,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

function callCount(source: string, name: string): number {
  const call = new RegExp(`\\b${name}\\s*\\(`, "g");
  return source.split("\n")
    .filter((line) => !isCommentLine(line))
    .reduce((count, line) => count + (line.match(call)?.length ?? 0), 0);
}

Deno.test("callCount: counts calls, not comments", () => {
  assertEquals(
    callCount("  await modelMethodRun(ctx, deps, {});", "modelMethodRun"),
    1,
  );
  assertEquals(callCount("  // modelMethodRun(ctx)", "modelMethodRun"), 0);
  assertEquals(callCount("   * modelMethodRun(ctx)", "modelMethodRun"), 0);
  assertEquals(
    callCount("  const x = otherModelMethodRun();", "modelMethodRun"),
    0,
  );
});

const SCOPED = [
  "src/cli/commands/model_method_run.ts",
  "src/serve/deps.ts",
  "src/serve/handlers/model_handlers.ts",
];

/**
 * Files that take per-model locks and run only built-in models whose
 * methods start no process, so nothing reads the scope.
 */
const EXEMPT = [
  "src/cli/commands/access_grant.ts",
  "src/cli/commands/access_group.ts",
  "src/cli/commands/access_integration.ts",
];

Deno.test("method runs under per-model locks are scoped with runUnderModelLocks", async () => {
  const sites: string[] = [];
  const unscoped: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    const runs = callCount(source, "modelMethodRun");
    if (callCount(source, "acquireModelLocks") === 0 || runs === 0) continue;
    const site = repoRelative(filePath);
    sites.push(site);
    if (
      SCOPED.includes(site) && callCount(source, "runUnderModelLocks") < runs
    ) {
      unscoped.push(site);
    }
  }

  assertPinnedSet(
    sites.sort(),
    [...SCOPED, ...EXEMPT],
    "files that take per-model locks and run model methods",
    "Run each method inside runUnderModelLocks (src/cli/repo_context.ts) " +
      "with the locks it took, then add the file to SCOPED.",
  );
  assertEquals(
    unscoped,
    [],
    "each modelMethodRun in these files needs a runUnderModelLocks around " +
      "the consumption of its events",
  );
});

/**
 * files that adopt a client's forwarded locks must name the locks of every step
 * they run in that scope, or a step's nested swamp waits on its own lock;
 * createStepLockHook names them
 */
const ADOPTERS = ["src/serve/connection.ts"];

Deno.test("only serve's request dispatch adopts a client's forwarded lock list", async () => {
  const wrapperCallers: string[] = [];
  const markerCallers: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    const site = repoRelative(filePath);
    if (callCount(source, "runAdoptingForwardedLocks") > 0) {
      wrapperCallers.push(site);
    }
    if (callCount(source, "runAdopting") > 0) markerCallers.push(site);
  }

  assertPinnedSet(
    wrapperCallers.sort(),
    ADOPTERS,
    "files that run a request under a forwarded lock list",
    "A new adopter must name the locks of every step it runs inside the " +
      "adopted scope (swamp-club#2982), then be added to ADOPTERS.",
  );
  assertPinnedSet(
    markerCallers.sort(),
    ["src/domain/datastore/lock_holder_marker.ts"],
    "files that call LockHolderMarker.runAdopting directly",
    "Adopt through runAdoptingForwardedLocks, in the same file, so the " +
      "adopters stay pinned.",
  );
});

/**
 * locks are lent to a hop only through a hand-off, which whoever begins it must
 * end before the run writes, since the end re-keys the locks; nothing fails if
 * a site skips it, so the sites are pinned
 */
const HAND_OFF_SITES: Record<string, string[]> = {
  beginChildHandOff: [
    "src/domain/datastore/lock_holder_marker.ts",
    "src/domain/models/command/shell/shell_model.ts",
  ],
  remoteHandOff: [
    "src/domain/datastore/lock_holder_marker.ts",
    "src/domain/models/method_execution_service.ts",
  ],
  beginLockHandOff: ["src/serve/dispatch_service.ts"],
  // A `--server` client sends on the list it inherited. It holds no lock
  // scope of its own, so there is nothing of its own to take back.
  forwardedLockTokens: [
    "src/cli/remote_run.ts",
    "src/domain/datastore/lock_holder_marker.ts",
  ],
  // Read-only views: the marker's own use, never a hand-down.
  childLockEnv: ["src/domain/datastore/lock_holder_marker.ts"],
  remoteLockHolder: ["src/domain/datastore/lock_holder_marker.ts"],
};

Deno.test("a run's locks reach a hop only through a hand-off that is ended", async () => {
  const callers: Record<string, string[]> = {};
  for (const name of Object.keys(HAND_OFF_SITES)) callers[name] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const lines = (await Deno.readTextFile(filePath)).split("\n")
      .filter((line) => !isCommentLine(line));
    for (const name of Object.keys(HAND_OFF_SITES)) {
      // Also an optional call: `request.beginLockHandOff?.()`.
      const call = new RegExp(`\\b${name}\\s*(\\?\\.)?\\(`);
      if (lines.some((line) => call.test(line))) {
        callers[name].push(repoRelative(filePath));
      }
    }
  }

  for (const [name, pinned] of Object.entries(HAND_OFF_SITES)) {
    assertPinnedSet(
      callers[name].sort(),
      pinned,
      `files that call ${name}`,
      "Lend a run's locks through beginChildHandOff or a dispatch's " +
        "beginLockHandOff, await the hand-off's end when the hop returns " +
        "and before writing, then add the file to HAND_OFF_SITES.",
    );
  }
});

/** a site without nestedRunLock runs nested methods unlocked and nothing fails */
const NESTED_RUN_LOCKED = [
  "src/cli/commands/model_method_run.ts",
  "src/domain/workflows/execution_service.ts",
  "src/serve/deps.ts",
  "src/serve/handlers/model_handlers.ts",
];

/** Built-in control-plane runs whose models never call runModel. */
const NESTED_RUN_EXEMPT = [
  "src/cli/commands/access_grant.ts",
  "src/cli/commands/access_group.ts",
  "src/cli/commands/access_integration.ts",
  "src/cli/commands/serve.ts",
  "src/cli/commands/worker_prune.ts",
  "src/libswamp/access/token_create.ts",
  "src/libswamp/access/token_revoke.ts",
  "src/libswamp/access/token_rotate.ts",
  "src/libswamp/worker/token_create.ts",
  "src/libswamp/worker/token_revoke.ts",
  "src/libswamp/worker/token_rotate.ts",
  "src/serve/dispatch_service.ts",
  "src/serve/federation/member_record_store.ts",
  "src/serve/handlers/admin_handlers.ts",
  "src/serve/worker_gateway.ts",
];

Deno.test("every site that starts a method run hands its nested runs a target lock", async () => {
  const sites: string[] = [];
  const unlocked: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    const site = repoRelative(filePath);
    const starts = callCount(source, "modelMethodRun") +
      (/\bnew ModelInvocationService\s*\(/.test(source) &&
          !site.startsWith("src/libswamp/")
        ? 1
        : 0);
    if (starts === 0 || site === "src/libswamp/models/run.ts") continue;
    sites.push(site);
    if (
      NESTED_RUN_LOCKED.includes(site) &&
      !/\bnestedRunLock\s*:/.test(source)
    ) {
      unlocked.push(site);
    }
  }

  assertPinnedSet(
    sites.sort(),
    [...NESTED_RUN_LOCKED, ...NESTED_RUN_EXEMPT].sort(),
    "files that start method runs",
    "Pass nestedRunLock (the run's step lock hook) so a context.runModel " +
      "target is locked, then add the file to NESTED_RUN_LOCKED.",
  );
  assertEquals(unlocked, [], "these sites must pass nestedRunLock");
});

/** without autoDefinitionsDir a direct run creates its name under no lock, and nothing fails */
Deno.test("every site that lets a direct run create a definition hands it the create lock's directory", async () => {
  const sites: string[] = [];
  const unlocked: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    if (!/\bcreateAndSaveDefinition\s*:/.test(source)) continue;
    const site = repoRelative(filePath);
    sites.push(site);
    if (!/\bautoDefinitionsDir\s*:/.test(source)) unlocked.push(site);
  }

  assertEquals(sites.length > 0, true);
  assertEquals(unlocked, [], "these sites must pass autoDefinitionsDir");
});

/** a run that found no behavior to lock runs unlocked without lockResolved, and nothing fails */
Deno.test("every site that locks a run's behavior by an earlier lookup also locks one the run creates", async () => {
  const counts: Record<string, number> = {};
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    if (
      callCount(source, "modelMethodRun") === 0 ||
      !/\blockedDefinitionId\b/.test(source) ||
      !/\bdefinitionName\b/.test(source)
    ) continue;
    const site = repoRelative(filePath);
    if (site === "src/libswamp/models/run.ts") continue;
    counts[site] = source.match(/\blockResolved\s*:\s*preResult\b/g)?.length ??
      0;
  }

  assertEquals(counts, {
    "src/cli/commands/model_method_run.ts": 1,
    // the streamed and the detached handler
    "src/serve/handlers/model_handlers.ts": 2,
  });
});

/** a site without outputRepository or runTracker leaves nested runs unrecorded or untracked, and nothing fails */
const NESTED_RUN_RECORDED = [
  "src/domain/workflows/execution_service.ts",
  "src/libswamp/models/run.ts",
];

Deno.test("every site that builds a ModelInvocationService hands nested runs an output repository and a run tracker", async () => {
  const sites: string[] = [];
  const unrecorded: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    const call = /\bnew ModelInvocationService\s*\(/.exec(source);
    if (call === null) continue;
    const site = repoRelative(filePath);
    sites.push(site);
    const [deps = ""] = callArguments(source, call.index + call[0].length);
    const declared = source.lastIndexOf("const commonDeps", call.index);
    // commonDeps is written inline or, as shorthand, declared just above the call
    const commonDeps = /\bcommonDeps\s*:/.test(deps)
      ? deps
      : declared === -1
      ? ""
      : source.slice(declared, call.index);
    const recorded = /\boutputRepository\s*:/.test(commonDeps) &&
      /\brunTracker\s*:/.test(deps);
    if (!recorded) unrecorded.push(site);
  }

  assertPinnedSet(
    sites.sort(),
    [...NESTED_RUN_RECORDED].sort(),
    "files that build a ModelInvocationService",
    "Pass outputRepository in its commonDeps and a runTracker so each " +
      "context.runModel run saves its record under a tracker row of its own, " +
      "then add the file to NESTED_RUN_RECORDED.",
  );
  assertEquals(
    unrecorded,
    [],
    "these sites must pass outputRepository in commonDeps and a runTracker",
  );
});

function replacesDenoCommand(source: string): boolean {
  const code = source.split("\n").filter((line) => !isCommentLine(line))
    .join("\n");
  const member = String.raw`(?:\.\s*Command|\[\s*["']Command["']\s*\])`;
  return [
    String.raw`\bDeno(?:\s+as\s+[^;=]*?\))?\s*${member}\s*=(?![=>])`,
    String.raw`\bdefineProperty\(\s*Deno\s*,\s*["']Command["']`,
    String.raw`\bObject\.assign\(\s*Deno\b[^;]*\bCommand\b`,
  ].some((pattern) => new RegExp(pattern).test(code));
}

Deno.test("replacesDenoCommand: finds each way to replace it, and no plain use", () => {
  for (
    const source of [
      "Deno.Command = X;",
      'Deno["Command"] = X;',
      "(Deno as { Command: unknown }).Command = X;",
      'Object.defineProperty(Deno, "Command", {});',
      "Object.assign(Deno, { Command: X });",
    ]
  ) {
    assertEquals(replacesDenoCommand(source), true, source);
  }
  for (
    const source of [
      'const command = new Deno.Command("git");',
      "const make = (c: typeof Deno.Command) => c;",
      "if (Deno.Command === X) {}",
      "// Deno.Command = X;",
      'Object.defineProperty(Deno, "env", {});',
    ]
  ) {
    assertEquals(replacesDenoCommand(source), false, source);
  }
});

/**
 * a child told that a run waits for it is refused on that run's locks, so only
 * a start that waits may tell it
 */
Deno.test("only the awaited Command and the marker tell a child its run waits for it", async () => {
  const callers: string[] = [];
  const replacers: string[] = [];
  const files = [join(ROOT, "main.ts"), join(ROOT, "cli_main.ts")];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    files.push(filePath);
  }
  for (const filePath of files) {
    const source = await Deno.readTextFile(filePath);
    if (callCount(source, "awaitedChildEnv") > 0) {
      callers.push(repoRelative(filePath));
    }
    if (replacesDenoCommand(source)) replacers.push(repoRelative(filePath));
  }
  assertPinnedSet(
    callers.sort(),
    [
      "src/domain/datastore/lock_holder_marker.ts",
      "src/infrastructure/process/awaited_command.ts",
    ],
    "files that call awaitedChildEnv",
    "Only a start whose caller waits for the child may use it.",
  );
  assertPinnedSet(
    replacers.sort(),
    ["cli_main.ts"],
    "files that replace Deno.Command",
    "Tests run runCli in process, so only the entry point may replace it.",
  );
});
