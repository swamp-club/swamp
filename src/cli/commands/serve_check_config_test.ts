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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

async function checkConfigJson(
  serveYaml: string,
  prepare?: (repoDir: string) => Promise<void>,
): Promise<Record<string, unknown>> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-check-config-" });
  try {
    await Deno.mkdir(join(dir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(join(dir, ".swamp", "serve.yaml"), serveYaml);
    await prepare?.(dir);
    const { checkConfigCommand } = await import("./serve_check_config.ts");
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => logs.push(msg);
    try {
      await new Command()
        .throwErrors()
        .globalOption("--json", "JSON output")
        .command("check-config", checkConfigCommand)
        .parse(["check-config", "--json", "--repo-dir", dir]);
    } finally {
      console.log = originalLog;
      Deno.exitCode = 0;
    }
    return JSON.parse(logs[logs.length - 1]);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("checkConfigCommand: JSON reports the config version", async () => {
  assertEquals((await checkConfigJson("port: 9090\n")).configVersion, 1);
  assertEquals(
    (await checkConfigJson("version: 2\nport: 9090\n")).configVersion,
    2,
  );
});

const RESTRICTED = "auth:\n  restricted-commands:\n" +
  "    - federation.token.create\n    - federation.made.up\n";

function restrictionEntries(data: Record<string, unknown>): string[] {
  return ((data.restrictionWarnings ?? []) as Array<{ entry: string }>)
    .map((warning) => warning.entry);
}

Deno.test("checkConfigCommand: a version 2 hub knows the federation request types; any other serve does not", async () => {
  const hubYaml = "version: 2\nfederation:\n  role: hub\n" + RESTRICTED;
  assertEquals(restrictionEntries(await checkConfigJson(hubYaml)), [
    "federation.made.up",
  ]);
  assertEquals(restrictionEntries(await checkConfigJson(RESTRICTED)), [
    "federation.token.create",
    "federation.made.up",
  ]);
});

async function runUpgrade(
  serveYaml: string | null,
  args: string[],
  outputMode: "json" | "log" = "json",
): Promise<
  {
    logs: string[];
    exitCode: number;
    file: string | null;
    dir: string;
    error?: string;
  }
> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-check-config-upgrade-" });
  await Deno.mkdir(join(dir, ".swamp"), { recursive: true });
  const path = join(dir, ".swamp", "serve.yaml");
  if (serveYaml !== null) await Deno.writeTextFile(path, serveYaml);
  const { checkConfigCommand } = await import("./serve_check_config.ts");
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  let exitCode = 0;
  let error: string | undefined;
  try {
    await new Command()
      .throwErrors()
      .globalOption("--json", "JSON output")
      .command("check-config", checkConfigCommand)
      .parse([
        "check-config",
        ...(outputMode === "json" ? ["--json"] : []),
        "--repo-dir",
        dir,
        ...args,
      ]);
    exitCode = Number(Deno.exitCode ?? 0);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    console.log = originalLog;
    Deno.exitCode = 0;
  }
  const file = await Deno.readTextFile(path).catch(() => null);
  return {
    logs,
    exitCode,
    file,
    dir,
    ...(error === undefined ? {} : { error }),
  };
}

async function removeDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

const COMMENTED_V1 =
  "# eu edge\nport: 9090 # load balancer\nauth:\n  mode: token\n";

Deno.test("checkConfigCommand: a version 1 file reports whether version 2 would load it", async () => {
  assertEquals((await checkConfigJson("port: 9090\n")).version2, {
    ready: true,
    refusals: [],
  });
  assertEquals((await checkConfigJson("prot: 9090\n")).version2, {
    ready: false,
    refusals: [{ key: "prot", suggestion: "port" }],
  });
  assertEquals("version2" in await checkConfigJson("version: 2\n"), false);
});

Deno.test("checkConfigCommand --upgrade: stamps version 2 in place and keeps every other line", async () => {
  const run = await runUpgrade(COMMENTED_V1, ["--upgrade"]);
  try {
    assertEquals(run.exitCode, 0);
    assertEquals(run.file, `version: 2\n${COMMENTED_V1}`);
    const data = JSON.parse(run.logs.at(-1)!);
    assertEquals(data.fromVersion, 1);
    assertEquals(data.refusals, []);
    assertEquals(typeof data.written, "string");
  } finally {
    await removeDir(run.dir);
  }
});

Deno.test("checkConfigCommand --upgrade: writes nothing and fails when version 2 would refuse a key", async () => {
  const run = await runUpgrade("prot: 9090\n", ["--upgrade"]);
  try {
    assertEquals(run.exitCode, 1);
    assertEquals(run.file, "prot: 9090\n");
    const data = JSON.parse(run.logs.at(-1)!);
    assertEquals(data.written, null);
    assertEquals(data.refusals, [{ key: "prot", suggestion: "port" }]);
  } finally {
    await removeDir(run.dir);
  }
});

Deno.test("checkConfigCommand --upgrade --output -: prints the upgraded file and leaves it alone", async () => {
  const json = await runUpgrade(COMMENTED_V1, ["--upgrade", "--output", "-"]);
  const log = await runUpgrade(
    COMMENTED_V1,
    ["--upgrade", "--output", "-"],
    "log",
  );
  try {
    assertEquals(json.file, COMMENTED_V1);
    assertEquals(
      JSON.parse(json.logs.at(-1)!).text,
      `version: 2\n${COMMENTED_V1}`,
    );
    assertEquals(log.logs.join("\n"), `version: 2\n${COMMENTED_V1}`.trimEnd());
  } finally {
    await removeDir(json.dir);
    await removeDir(log.dir);
  }
});

Deno.test("checkConfigCommand --upgrade --output <path>: writes the copy there", async () => {
  const run = await runUpgrade(COMMENTED_V1, [
    "--upgrade",
    "--output",
    "deploy/serve.yaml",
  ]);
  try {
    assertEquals(run.error, undefined);
    assertEquals(run.file, COMMENTED_V1);
    assertEquals(
      await Deno.readTextFile(join(run.dir, "deploy", "serve.yaml")),
      `version: 2\n${COMMENTED_V1}`,
    );
  } finally {
    await removeDir(run.dir);
  }
});

Deno.test("checkConfigCommand --upgrade: a version 2 file is left as it is, and no file is an error", async () => {
  const run = await runUpgrade("version: 2\nport: 1\n", ["--upgrade"]);
  try {
    assertEquals(run.file, "version: 2\nport: 1\n");
    assertEquals(JSON.parse(run.logs.at(-1)!).fromVersion, 2);
  } finally {
    await removeDir(run.dir);
  }
  const missing = await runUpgrade(null, ["--upgrade"]);
  try {
    assert(missing.error?.includes("no serve.yaml to upgrade"));
  } finally {
    await removeDir(missing.dir);
  }
});

Deno.test("checkConfigCommand: accepts builtin antigravity, and refuses a misspelled one naming it among the built-ins", async () => {
  const listed = await checkConfigJson(
    "mcp: true\nmcp-oauth:\n  clients:\n    - builtin: antigravity\n",
  );
  assertEquals(listed.passed, true, JSON.stringify(listed));
  assertEquals(listed.wouldStart, true);
  assertEquals(listed.mcpOAuthClientWarnings, undefined);
  await assertRejects(
    () =>
      checkConfigJson(
        "mcp: true\nmcp-oauth:\n  clients:\n    - builtin: antigravty\n",
      ),
    Error,
    "builtin must be one of claude, claude-code, codex, antigravity,",
  );
});

Deno.test("checkConfigCommand: a version 2 webhooks entry may be optional, and only as true or false", async () => {
  const route = "webhooks:\n  - route: /hooks/a\n    workflow: deploy\n" +
    '    secret: "@vault=hooks:a"\n';
  const passed = await checkConfigJson(
    `version: 2\n${route}    optional: true\n`,
  );
  assertEquals(passed.passed, true, JSON.stringify(passed));
  await assertRejects(
    () => checkConfigJson(`version: 2\n${route}    optional: "yes"\n`),
    Error,
    "optional must be true or false",
  );
});

const eventSourcesYaml = (extra = "") =>
  "version: 2\n" + extra +
  "event-sources:\n" +
  "  - name: orders\n" +
  "    type: '@acme/not-installed'\n" +
  "    signal: { workflow: absent, key: order-event }\n";

Deno.test("checkConfigCommand: an event source serve could not run fails the check though serve would start, unless event sources are off", async () => {
  const data = await checkConfigJson(eventSourcesYaml());
  assertEquals(data.passed, false);
  assertEquals(data.wouldStart, true);
  const issues = data.eventSourceErrors as { source: string }[];
  assertEquals(issues.map(({ source }) => source), ["orders", "orders"]);

  const off = await checkConfigJson(
    eventSourcesYaml("event-sources-enabled: false\n"),
  );
  assertEquals(off.passed, true);
  assertEquals("eventSourceErrors" in off, false);
});

Deno.test("checkConfigCommand: warns of an event source no grant file lets signal its workflow, where grants are needed", async () => {
  const warnings = async (mode: string, grant?: string) => {
    const data = await checkConfigJson(
      `version: 2\nauth:\n  mode: ${mode}\n  admins: ["user:adam"]\n` +
        eventSourcesYaml().replace("version: 2\n", ""),
      async (dir) => {
        await new YamlWorkflowRepository(dir).save(Workflow.create({
          name: "absent",
          jobs: [Job.create({
            name: "main",
            steps: [Step.create({
              name: "wait",
              task: StepTask.waitForSignal(
                60,
                { type: "object", properties: {} },
                "order-event",
              ),
            })],
          })],
        }));
        if (grant === undefined) return;
        await Deno.mkdir(join(dir, "grants"));
        await Deno.writeTextFile(join(dir, "grants", "a.yaml"), grant);
      },
    );
    return ((data.eventSourceWarnings ?? []) as { message: string }[])
      .map(({ message }) => message);
  };
  const missing = await warnings("token");
  assertEquals(missing.length, 1);
  assert(missing[0].includes("no grant file lets service:event-source"));
  assertEquals(
    await warnings(
      "token",
      "grants:\n  - subject: service:event-source\n    effect: allow\n" +
        "    actions: [signal]\n    resource: workflow:absent\n",
    ),
    [],
  );
  assertEquals(await warnings("none"), []);
});
