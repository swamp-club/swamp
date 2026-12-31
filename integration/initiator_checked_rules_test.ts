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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { APP_RUN_TAG } from "../packages/dashboard/src/apps/broker.ts";
import { isAppStartedRun } from "../src/domain/models/initiator_check.ts";
import {
  callArguments,
  productionSourceFiles,
  repoRelative,
  ROOT,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

/** a method may trust the field only while each of these carries it by name */
const MAY_NAME_IT = [
  "src/domain/models/confined_context.ts",
  "src/domain/models/method_context.ts",
  "src/domain/models/model.ts",
  "src/domain/workflows/execution_service.ts",
  "src/libswamp/models/run.ts",
  "src/libswamp/workflows/run.ts",
  "src/serve/handlers/model_handlers.ts",
  "src/serve/handlers/workflow_handlers.ts",
];

Deno.test("initiatorChecked rules: only the listed files name the field", async () => {
  const naming: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    if (/\binitiatorChecked\b/.test(await Deno.readTextFile(path))) {
      naming.push(repoRelative(path));
    }
  }
  assertEquals(
    naming.sort(),
    MAY_NAME_IT,
    "a new path for the field must be a decision: it says that a person started exactly this run",
  );
});

Deno.test("initiatorChecked rules: only checkedInitiator makes a check, and only the run handlers ask it", async () => {
  const makes: string[] = [];
  const asks: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
    for (let i = 0; i < count(/new InitiatorCheck\(/g); i++) {
      makes.push(repoRelative(path));
    }
    for (let i = 0; i < count(/= checkedInitiator\(/g); i++) {
      asks.push(repoRelative(path));
    }
  }
  assertEquals(makes, ["src/serve/handlers/shared.ts"]);
  assertEquals(asks.sort(), [
    "src/serve/handlers/model_handlers.ts",
    "src/serve/handlers/model_handlers.ts",
    "src/serve/handlers/workflow_handlers.ts",
  ]);
});

Deno.test("initiatorChecked rules: of the callers that start runs, only the four in the run handlers set it", async () => {
  const setting: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    const calls =
      /\b(modelMethodRun|executeWorkflowWithLocks|executeMethodRunWithLock|executeModelMethodWithLocks|startDetachedResume|\w*[sS]ervice\.(?:run|resume|recover))\(/g;
    for (const call of source.matchAll(calls)) {
      const open = call.index + call[0].length - 1;
      const before = source.slice(Math.max(0, call.index - 20), call.index);
      if (/function\*?\s$/.test(before)) continue;
      const args = callArguments(source, open).join(",");
      if (/\binitiatorChecked\b/.test(args)) {
        setting.push(`${repoRelative(path)} ${call[1]}`);
      }
    }
  }
  assertEquals(setting.sort(), [
    "src/libswamp/workflows/run.ts service.run",
    "src/serve/handlers/model_handlers.ts modelMethodRun",
    "src/serve/handlers/model_handlers.ts modelMethodRun",
    "src/serve/handlers/workflow_handlers.ts executeWorkflowWithLocks",
    "src/serve/handlers/workflow_handlers.ts executeWorkflowWithLocks",
  ]);
});

Deno.test("initiatorChecked rules: every request serve sends for someone is marked before anything else sees it", async () => {
  const source = await Deno.readTextFile(
    join(ROOT, "src/serve/request_dispatch.ts"),
  );
  const made = source.indexOf("createCallerReplySocket(\n");
  const marked = source.indexOf("  markDispatched(socket);");
  const prepared = source.indexOf("call.prepare?.(socket)");
  assert(made !== -1 && made < marked && marked < prepared);
});

Deno.test("initiatorChecked rules: serve knows the tag the dashboard puts on an app's runs", () => {
  assert(isAppStartedRun({ [APP_RUN_TAG]: "@acme/cost" }));
});

Deno.test("initiatorLinked rules: the same files name it, only linkedInitiator makes it, and nothing reads it as a check", async () => {
  const naming: string[] = [];
  const makes: string[] = [];
  const asks: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    const file = repoRelative(path);
    if (/\binitiatorLinked\b/.test(source)) naming.push(file);
    for (const _ of source.matchAll(/new LinkedInitiator\(/g)) makes.push(file);
    for (const _ of source.matchAll(/= linkedInitiator\(/g)) asks.push(file);
    assert(
      !/initiatorChecked\s*(?:\?\?|\|\||[:=])\s*[\w.?]*initiatorLinked/.test(
        source,
      ),
      `${file} gives a linked app's run as a checked one`,
    );
  }
  assertEquals(naming.sort(), MAY_NAME_IT);
  assertEquals(makes, ["src/serve/handlers/shared.ts"]);
  assertEquals(asks.sort(), [
    "src/serve/handlers/model_handlers.ts",
    "src/serve/handlers/model_handlers.ts",
    "src/serve/handlers/workflow_handlers.ts",
  ]);
  const shared = await Deno.readTextFile(
    join(SRC_DIR, "serve/handlers/shared.ts"),
  );
  const start = shared.indexOf("export function checkedInitiator(");
  const checked = shared.slice(start, shared.indexOf("\n}\n", start));
  assert(start !== -1 && !/linked/i.test(checked));
});

// it reads text, so a clause folded into an `if` that is there already escapes it
Deno.test("initiatorLinked rules: what checkedInitiator asks of a request, linkedInitiator asks too", async () => {
  const shared = await Deno.readTextFile(
    join(SRC_DIR, "serve/handlers/shared.ts"),
  );
  const bodyOf = (name: string) => {
    const start = shared.indexOf(`export function ${name}(`);
    assert(start !== -1, name);
    const end = shared.indexOf("\n}\n", start);
    return shared.slice(shared.indexOf(" | undefined {\n", start), end);
  };
  const checked = bodyOf("checkedInitiator");
  const linked = bodyOf("linkedInitiator");
  const asked = [
    ...checked.matchAll(
      /\brequest\.\w+|\bctx\.[\w.]+|\bprincipal\?\.\w+|\b(?:is[A-Z]\w*|\w+\.has)\(/g,
    ),
  ].map(([text]) => text);
  assertEquals([...new Set(asked)].sort(), [
    "ctx.authConfig.mode",
    "dispatchedSockets.has(",
    "isAppStartedRun(",
    "isCeilinged(",
    "principal?.kind",
    "request.lastEvaluated",
    "request.lockHolderTokens",
    "request.runtimeTags",
  ]);
  // a linked app always has a ceiling, so there only the agent is left to ask
  const same = asked.map((text) =>
    text === "isCeilinged(" ? "agent !== undefined" : text
  );
  for (const text of same) {
    assert(linked.includes(text), `linkedInitiator does not ask ${text}`);
  }
  assertEquals(
    checked.split("return undefined").length - 1,
    5,
    "a new reason to refuse a person's own run is one to refuse an app's",
  );
});
