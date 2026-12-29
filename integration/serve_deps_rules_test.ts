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

import { assertEquals, assertGreater } from "@std/assert";
import { walk } from "@std/fs/walk";
import { join, relative, SEPARATOR } from "@std/path";
import { UNGATED_PUSH_HANDLERS } from "../src/serve/sync_gate.ts";
import {
  assertPinnedSet,
  callArguments,
  isCommentLine,
  productionSourceFiles,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

const ROOT = join(import.meta.dirname!, "..");
const SERVE_HANDLERS_DIR = join(ROOT, "src", "serve", "handlers");

function normalise(p: string): string {
  return SEPARATOR === "\\" ? p.replaceAll("\\", "/") : p;
}

Deno.test("serve handlers must not construct fresh definition or workflow repos", async () => {
  const violations: string[] = [];

  for await (
    const entry of walk(SERVE_HANDLERS_DIR, {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));

    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (
        line.includes("new YamlDefinitionRepository(") ||
        line.includes("new YamlWorkflowRepository(")
      ) {
        // auto-definition repos scoped to autoDefinitionsDir are write-only for
        // direct-type execution and file grants, so the path divergence does
        // not apply
        if (line.includes("autoDefRepo")) continue;
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  assertEquals(
    violations,
    [],
    "Serve handlers must use ctx.repoContext repos (pre-warmed at boot) " +
      "instead of constructing fresh YamlDefinitionRepository or " +
      "YamlWorkflowRepository instances. Fresh repos miss the " +
      "datastore-resolved paths under managedConfig + namespace. " +
      "Pass the pre-warmed repo via the injectedDefinitionRepo / " +
      "injectedWorkflowRepo parameter on the libswamp create*Deps " +
      "function instead.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

const DATA_DEPS_PATTERN =
  /create(?:DataGet|DataList|DataVersions|DataDelete|DataRename|DataPrune)Deps\(/;

Deno.test("serve handlers must pass injected definition repo to createData*Deps", async () => {
  const violations: string[] = [];

  for await (
    const entry of walk(SERVE_HANDLERS_DIR, {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));

    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (DATA_DEPS_PATTERN.test(line)) {
        const callStart = i;
        let callBlock = "";
        for (let j = i; j < lines.length && j < i + 10; j++) {
          callBlock += lines[j];
          if (lines[j].includes(");")) break;
        }
        if (!callBlock.includes("definitionRepo")) {
          violations.push(`${rel}:${callStart + 1}: ${line.trim()}`);
        }
      }
    }
  }

  assertEquals(
    violations,
    [],
    "Serve handlers calling createData*Deps must pass " +
      "ctx.repoContext.definitionRepo as the injectedDefinitionRepo " +
      "parameter. Without it, the function constructs a fresh " +
      "YamlDefinitionRepository that misses managed-config definitions " +
      "(swamp-club#2109).\n\nViolations:\n" +
      violations.join("\n"),
  );
});

const SERVE_DIR = join(ROOT, "src", "serve");

function callSpans(source: string, callee: string): [number, number][] {
  const spans: [number, number][] = [];
  const pattern = new RegExp(`\\b${callee}\\(`, "g");
  for (const match of source.matchAll(pattern)) {
    const start = match.index!;
    let depth = 0;
    let i = start + callee.length;
    for (; i < source.length; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")" && --depth === 0) break;
    }
    spans.push([start, i + 1]);
  }
  return spans;
}

function gatedIdentifiers(source: string): Set<string> {
  const names = new Set<string>();
  for (const [start, end] of callSpans(source, "withSyncGate")) {
    for (
      const match of source.slice(start, end).matchAll(/[A-Za-z_$][\w$]*/g)
    ) {
      names.add(match[0]);
    }
  }
  return names;
}

/**
 * a raw push commits to the datastore directly; pushChangedToRemote counts with
 * or without options, so a run path's push through it must sit in a shared-gate
 * span
 */
const RAW_PUSH =
  /pushChangedToRemote\(ctx[,)]|syncService[?.]*\.pushChanged\(/g;

interface ServeFunction {
  name: string;
  file: string;
  body: string;
}

async function collectServeFunctions(): Promise<{
  functions: ServeFunction[];
  dispatchGated: Set<string>;
}> {
  const functions: ServeFunction[] = [];
  const dispatchGated = new Set<string>();
  for await (
    const entry of walk(SERVE_DIR, { exts: [".ts"], skip: [/_test\.ts$/] })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    if (rel.endsWith("src/serve/sync_gate.ts")) continue;

    for (const name of gatedIdentifiers(content)) dispatchGated.add(name);

    const declarations = [
      ...content.matchAll(/^(?:export )?(?:async )?function (\w+)/gm),
    ];
    for (let i = 0; i < declarations.length; i++) {
      const start = declarations[i].index!;
      const end = i + 1 < declarations.length
        ? declarations[i + 1].index!
        : content.length;
      functions.push({
        name: declarations[i][1],
        file: rel,
        body: content.slice(start, end),
      });
    }
  }
  return { functions, dispatchGated };
}

Deno.test("serve functions that push must run under the sync gate", async () => {
  const { functions, dispatchGated } = await collectServeFunctions();
  const violations: string[] = [];
  let pushers = 0;

  for (const { name, file, body } of functions) {
    const pushes = [...body.matchAll(RAW_PUSH)].map((m) => m.index!);
    const lockCalls = callSpans(body, "acquireModelLocks");
    if (pushes.length === 0 && lockCalls.length === 0) continue;
    pushers++;

    if (dispatchGated.has(name) || UNGATED_PUSH_HANDLERS.has(name)) continue;

    // a run path's pushes must sit in a shared-gate span, and model-lock
    // acquisition must route its pull and flush push through the gate via
    // wrapSync, since acquireModelLocks' flush is no literal pushChanged call
    // a handler that takes the exclusive gate itself, a batch at a time,
    // pushes inside it
    const shared = [
      ...callSpans(body, "withSharedSyncGate"),
      ...callSpans(body, "withSyncGate"),
    ];
    for (const at of pushes) {
      if (!shared.some(([start, end]) => at > start && at < end)) {
        violations.push(`${file}: ${name} pushes outside withSharedSyncGate`);
      }
    }
    for (const [start, end] of lockCalls) {
      if (!body.slice(start, end).includes("wrapSync")) {
        violations.push(
          `${file}: ${name} calls acquireModelLocks without wrapSync`,
        );
      }
    }
  }

  assertGreater(pushers, 0, "expected to find pushing serve functions");
  assertEquals(
    violations,
    [],
    "Every datastore sync in serve must hold the sync gate. A handler that " +
      "mutates the local cache and pushes runs as one exclusive unit — wrap " +
      "it in withSyncGate(ctx.syncGate, ...) at its dispatch site in " +
      "connection.ts (swamp-club#2247). A run path pushes under the shared " +
      "mode — wrap the push in withSharedSyncGate(ctx.syncGate, ...) and " +
      "pass { wrapSync: (fn) => withSharedSyncGate(ctx.syncGate, fn) } to " +
      "acquireModelLocks, or use createStepLockHook, which does both " +
      "(swamp-club#2405). Only add a function to UNGATED_PUSH_HANDLERS in " +
      "src/serve/sync_gate.ts if nothing can overlap it, with a comment " +
      "saying why.\n\nViolations:\n" + violations.join("\n"),
  );
});

Deno.test("dispatch-gated serve handlers must not take the shared sync gate", async () => {
  const { functions, dispatchGated } = await collectServeFunctions();
  const violations = functions
    .filter(({ name, body }) =>
      dispatchGated.has(name) &&
      (body.includes("withSharedSyncGate(") ||
        body.includes("createStepLockHook("))
    )
    .map(({ name, file }) => `${file}: ${name}`);

  assertEquals(
    violations,
    [],
    "A handler gated exclusively at its dispatch site already holds the " +
      "sync gate, and the gate is not reentrant: taking the shared mode " +
      "inside it waits on itself until GATE_WAIT_TIMEOUT_MS. Push directly " +
      "(the handler's exclusive hold already covers it), or launch the run " +
      "detached and never await it, as workflow.approve does for " +
      "auto-resume.\n\nViolations:\n" + violations.join("\n"),
  );
});

const WORKER_DEPS_PATTERN =
  /create(?:WorkerTokenCreate|WorkerTokenRevoke|WorkerModelRun)Deps\(/;

Deno.test("serve workflow runs take step locks through createStepLockHook", async () => {
  const violations: string[] = [];
  let calls = 0;

  for await (
    const entry of walk(SERVE_DIR, { exts: [".ts"], skip: [/_test\.ts$/] })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    const assigned = String.raw`\bstepLockHook\s*(?::[^=\n]+)?=`;
    const hooks = [...content.matchAll(new RegExp(`${assigned}(?![=>])`, "g"))];
    const built = [
      ...content.matchAll(
        new RegExp(`${assigned}\\s*createStepLockHook\\(`, "g"),
      ),
    ];
    if (hooks.length !== built.length) {
      violations.push(`${rel}: a stepLockHook not built by createStepLockHook`);
    }
    for (
      const call of content.matchAll(
        /(?<!function )\bcreateWorkflowRunDeps\(/g,
      )
    ) {
      calls++;
      const hook = callArguments(content, call.index! + call[0].length)[3];
      if (hook !== "stepLockHook") {
        violations.push(
          `${rel}: createWorkflowRunDeps is passed '${hook}' as its step lock hook`,
        );
      }
    }
  }

  assertGreater(calls, 0, "expected to find createWorkflowRunDeps calls");
  assertEquals(
    violations,
    [],
    "Serve runs a client's request under the locks the client forwarded " +
      "(runAdoptingForwardedLocks, swamp-club#2982). A step run in that " +
      "scope whose lock hook does not name its locks (heldLockIds) has its " +
      "nested swamp wait on the step's own lock. Build every step lock " +
      "hook with createStepLockHook, which names them, and pass it to " +
      "createWorkflowRunDeps as `stepLockHook`.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

Deno.test("serve handlers must pass vaultsDir to createWorker*Deps", async () => {
  const violations: string[] = [];

  for await (
    const entry of walk(SERVE_HANDLERS_DIR, {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));

    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (WORKER_DEPS_PATTERN.test(line)) {
        const callStart = i;
        let callBlock = "";
        for (let j = i; j < lines.length && j < i + 10; j++) {
          callBlock += lines[j];
          if (lines[j].includes(");")) break;
        }
        if (!callBlock.includes("vaultsDir")) {
          violations.push(`${rel}:${callStart + 1}: ${line.trim()}`);
        }
      }
    }
  }

  assertEquals(
    violations,
    [],
    "Serve handlers calling createWorker*Deps must pass " +
      "{ vaultsDir: ctx.vaultsDir } so VaultService scans the correct " +
      "vault config directory under managedConfig. Without it, the " +
      "function falls back to join(repoDir, 'vaults'), which misses " +
      "user-configured vaults (swamp-club#2276).\n\nViolations:\n" +
      violations.join("\n"),
  );
});

function callBodies(content: string, pattern: RegExp): string[] {
  const calls: string[] = [];
  for (const match of content.matchAll(pattern)) {
    const open = match.index! + match[0].length - 1;
    let depth = 0;
    for (let i = open; i < content.length; i++) {
      if (content[i] === "(") depth++;
      if (content[i] === ")" && --depth === 0) {
        calls.push(content.slice(open + 1, i));
        break;
      }
    }
  }
  return calls;
}

Deno.test("every workflow run entry point passes the repo's defaultVault", async () => {
  const violations: string[] = [];
  const counts = { services: 0, runDeps: 0, triggered: 0 };
  const serveCli = join(ROOT, "src", "cli", "commands", "serve.ts");

  for await (
    const entry of walk(join(ROOT, "src"), {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    const check = (args: string[], what: string) => {
      for (const arg of args) {
        if (!arg.includes("defaultVault")) {
          violations.push(`${rel}: ${what} without defaultVault`);
        }
      }
      return args.length;
    };
    counts.services += check(
      callBodies(content, /\bnew WorkflowExecutionService\(/g),
      "new WorkflowExecutionService(...)",
    );
    counts.runDeps += check(
      callBodies(content, /(?<!function )\bcreateWorkflowRunDeps\(/g),
      "createWorkflowRunDeps(...)",
    );
    if (entry.path.startsWith(SERVE_DIR) || entry.path === serveCli) {
      counts.triggered += check(
        callBodies(content, /\b(?:executeWorkflowWithLocks|execute)\(/g)
          .filter((args) => /triggerSource: "/.test(args)),
        "a triggered executeWorkflowWithLocks(...)",
      );
    }
  }

  assertGreater(counts.services, 0, "expected WorkflowExecutionService calls");
  assertGreater(counts.runDeps, 0, "expected createWorkflowRunDeps calls");
  assertGreater(counts.triggered, 0, "expected triggered serve runs");
  assertEquals(
    violations,
    [],
    "A workflow step resolves its sensitive outputs' vault like a behavior " +
      "run: the field, an override, the spec, then the repo's defaultVault, " +
      "then the first vault. A run built without defaultVault skips that " +
      "step and stores outputs in whichever vault sorts first " +
      "(swamp-club#3680). Pass the repo marker's defaultVault (serve: the " +
      "value it read at startup) to every entry point.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

Deno.test("every WorkflowExecutionService passes the repository's write sync", async () => {
  const violations: string[] = [];
  let services = 0;

  for await (
    const entry of walk(join(ROOT, "src"), {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    for (
      const args of callBodies(content, /\bnew WorkflowExecutionService\(/g)
    ) {
      services++;
      if (!/\.(?:durableW|w)riteSync\b/.test(args)) {
        violations.push(`${rel}: new WorkflowExecutionService(...)`);
      }
    }
  }

  assertGreater(services, 0, "expected WorkflowExecutionService calls");
  assertEquals(
    violations,
    [],
    "A workflow's repositories sync durable v2 writes as the repository " +
      "context does: the macOS ordering barrier on the default datastore, " +
      "a full sync elsewhere (swamp-club#4032). A service built without " +
      "the context's writeSync syncs every write in full. Pass " +
      "repoContext.unifiedDataRepo.writeSync.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

Deno.test("every serve workflow run entry point passes the run write fence", async () => {
  const violations: string[] = [];
  const counts = { runDeps: 0, triggered: 0 };
  const serveCli = join(ROOT, "src", "cli", "commands", "serve.ts");

  for await (
    const entry of walk(join(ROOT, "src"), {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    if (!entry.path.startsWith(SERVE_DIR) && entry.path !== serveCli) continue;
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    const check = (args: string[], what: string) => {
      for (const arg of args) {
        if (!arg.includes("runWriteFence")) {
          violations.push(`${rel}: ${what} without runWriteFence`);
        }
      }
      return args.length;
    };
    counts.runDeps += check(
      callBodies(content, /(?<!function )\bcreateWorkflowRunDeps\(/g),
      "createWorkflowRunDeps(...)",
    );
    counts.triggered += check(
      callBodies(content, /\b(?:executeWorkflowWithLocks|execute)\(/g)
        .filter((args) => /triggerSource: "/.test(args)),
      "a triggered executeWorkflowWithLocks(...)",
    );
  }

  assertGreater(counts.runDeps, 0, "expected createWorkflowRunDeps calls");
  assertGreater(counts.triggered, 0, "expected triggered serve runs");
  assertEquals(
    violations,
    [],
    "Serve's shutdown closes the run write fence for the runs it interrupts, " +
      "so an executor that outlived the abort grace cannot save its running " +
      "copy over the interrupt (swamp-club#4101). An executor built without " +
      "the fence keeps saving. Pass serve's fence (ctx.runWriteFence, or the " +
      "one serve.ts creates) to every entry point.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

// a CLI workflow run's steps share one sync service, so their syncs need the
// in-process gate serve runs take: without it a sibling step's commit clears
// the marks of a lock's last publish attempt
Deno.test("CLI workflow runs take step locks through workflowStepLockHook, which gates them", async () => {
  const violations: string[] = [];
  let hooks = 0;

  for await (
    const entry of walk(join(ROOT, "src", "cli"), {
      exts: [".ts"],
      skip: [/_test\.ts$/],
    })
  ) {
    const content = await Deno.readTextFile(entry.path);
    const rel = normalise(relative(ROOT, entry.path));
    const assigned = String.raw`\bstepLockHook\s*(?::[^=\n]+)?=`;
    const all = [...content.matchAll(new RegExp(`${assigned}(?![=>])`, "g"))];
    const built = [
      ...content.matchAll(
        new RegExp(`${assigned}\\s*workflowStepLockHook\\(`, "g"),
      ),
    ];
    hooks += all.length;
    if (all.length !== built.length) {
      violations.push(
        `${rel}: a stepLockHook not built by workflowStepLockHook`,
      );
    }
  }

  const builder = await Deno.readTextFile(
    join(ROOT, "src", "cli", "commands", "workflow_run.ts"),
  );
  const body = builder.match(
    /export function workflowStepLockHook\(([\s\S]*?)\): StepLockHook \{([\s\S]*?)\n\}/,
  );
  if (body === null) {
    violations.push(
      "src/cli/commands/workflow_run.ts: no workflowStepLockHook",
    );
  } else {
    if (!/syncGate: SyncGate = createSyncGate\(\)/.test(body[1])) {
      violations.push(
        "workflowStepLockHook: its syncGate must default to createSyncGate()",
      );
    }
    const open = body[2].indexOf("createStepLockHook(");
    const gateArg = open < 0 ? undefined : callArguments(
      body[2],
      open + "createStepLockHook(".length,
    )[4];
    if (gateArg !== "syncGate") {
      violations.push(
        `workflowStepLockHook: passes '${gateArg}' to createStepLockHook as its gate`,
      );
    }
  }

  assertGreater(hooks, 0, "expected to find CLI step lock hooks");
  assertEquals(
    violations,
    [],
    "A CLI workflow run or resume must build its step lock hook with " +
      "workflowStepLockHook (src/cli/commands/workflow_run.ts), which gives " +
      "the run's steps one sync gate through createStepLockHook.\n\n" +
      "Violations:\n" + violations.join("\n"),
  );
});

Deno.test("method runs under a model lock name the definition they locked", async () => {
  const files = [
    join(ROOT, "src", "serve", "handlers", "model_handlers.ts"),
    join(ROOT, "src", "cli", "commands", "model_method_run.ts"),
  ];
  const violations: string[] = [];
  let calls = 0;
  for (const file of files) {
    const content = await Deno.readTextFile(file);
    const rel = normalise(relative(ROOT, file));
    for (const call of content.matchAll(/(?<!function )\bmodelMethodRun\(/g)) {
      calls++;
      const input = callArguments(content, call.index! + call[0].length)[2];
      if (!input?.includes("lockedDefinitionId")) {
        violations.push(
          `${rel}: a modelMethodRun call without lockedDefinitionId`,
        );
      }
    }
  }
  assertGreater(calls, 0, "expected to find modelMethodRun calls");
  assertEquals(
    violations,
    [],
    "A run looks up its definition before it takes the model lock. Retention " +
      "or a delete can remove the definition in between, and a direct run then " +
      "creates it again under a new id. Pass the id the lock was taken for as " +
      "lockedDefinitionId so such a run is refused.\n\nViolations:\n" +
      violations.join("\n"),
  );
});

// going ahead of queued waiters is safe only for a push of a token's own
// paths: anything else taking it could starve a poller pull
Deno.test("only the login mints take the sync gate ahead of queued waiters", async () => {
  const callers = (name: string) => async () => {
    const found: string[] = [];
    for await (const path of productionSourceFiles(join(ROOT, "src"))) {
      const lines = (await Deno.readTextFile(path)).split("\n");
      const owners = topLevelOwners(lines);
      lines.forEach((line, i) => {
        if (isCommentLine(line)) return;
        if (!new RegExp(`\\b${name}\\(`).test(line)) return;
        if (new RegExp(`function\\s+${name}\\b`).test(line)) return;
        // a method declaration, not a call
        if (new RegExp(`^\\s*${name}\\(.*\\{\\s*$`).test(line)) return;
        found.push(`${normalise(relative(ROOT, path))}:${owners[i]}`);
      });
    }
    return found;
  };
  const policy =
    "Taking the gate ahead of queued waiters is reserved for a login mint's push of its own token paths.";
  assertPinnedSet(
    await callers("acquireSharedAhead")(),
    ["src/serve/sync_gate.ts:runGated"],
    "acquireSharedAhead callers",
    policy,
  );
  assertPinnedSet(
    await callers("withLoginMintSyncGate")(),
    ["src/serve/device_auth_handler.ts:runLoginMint"],
    "withLoginMintSyncGate callers",
    policy,
  );
  const aheadOrders: string[] = [];
  for await (const path of productionSourceFiles(join(ROOT, "src"))) {
    const lines = (await Deno.readTextFile(path)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (!isCommentLine(line) && /\bahead: true\b/.test(line)) {
        aheadOrders.push(`${normalise(relative(ROOT, path))}:${owners[i]}`);
      }
    });
  }
  const laneOrders: string[] = [];
  for await (const path of productionSourceFiles(join(ROOT, "src"))) {
    const lines = (await Deno.readTextFile(path)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      // a lane acquire passes its ahead flag as the third argument
      if (!isCommentLine(line) && /\.acquire\([^()]*,[^()]*,/.test(line)) {
        laneOrders.push(`${normalise(relative(ROOT, path))}:${owners[i]}`);
      }
    });
  }
  assertPinnedSet(
    laneOrders,
    ["src/serve/sync_gate.ts:inRunSyncLane"],
    "run sync lane acquires with an order",
    policy,
  );
  assertPinnedSet(
    aheadOrders,
    ["src/serve/sync_gate.ts:withLoginMintSyncGate"],
    "ahead gate orders",
    policy,
  );
  assertPinnedSet(
    await callers("runLoginMint")(),
    [
      "src/serve/device_auth_handler.ts:createExchangeTokenMinter",
      "src/serve/device_auth_handler.ts:createDeviceAuthDeps",
    ],
    "runLoginMint callers",
    policy,
  );
});
