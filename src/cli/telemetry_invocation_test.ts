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

import { assertEquals } from "@std/assert";
import { Command } from "@cliffy/command";
import { resolve } from "@std/path";
import {
  buildKnownSensitiveValues,
  methodRunTelemetry,
  REDACTED,
  resolveTelemetryInvocation,
  toRecordedInvocation,
  UNKNOWN_OPTION,
} from "./telemetry_invocation.ts";

const noop = () => {};

function buildTree() {
  const history = new Command()
    .command(
      "get",
      new Command().arguments("<model_id_or_name:string>").action(noop),
    )
    .command(
      "search",
      new Command().alias("find").arguments("[query:string]").action(noop),
    );

  const method = new Command()
    .command(
      "run",
      new Command()
        .arguments("<model_id_or_name:string> <method_name:string>")
        .option("--input <value:string>", "input", { collect: true })
        .option("--last-evaluated", "flag")
        .action(noop),
    )
    .command("history", history);

  const model = new Command()
    .command(
      "get",
      new Command().arguments("<model_id_or_name:string>").action(noop),
    )
    .command("method", method);

  // behavior run (alias behaviour) declares the run leaf's positionals directly
  // under a two-word path; its argument names follow the spelling
  const behavior = new Command()
    .alias("behaviour")
    .command(
      "run",
      new Command()
        .arguments(
          "<behavior_or_type:string> <method_name:string> [definition_name:string]",
        )
        .option("--input <value:string>", "input", { collect: true })
        .option("--token <token:string>", "token")
        .action(noop),
    )
    .command(
      "get",
      new Command().arguments("<behavior_id_or_name:string>").action(noop),
    )
    .command(
      "output",
      new Command()
        .arguments("<output_id_or_behavior_name:string>")
        .action(noop),
    );

  return new Command()
    .name("swamp")
    .globalOption("--json", "json")
    .globalOption("--log-level <level:string>", "level")
    .globalOption("-v, --verbose", "verbose")
    .globalOption("-q, --quiet", "quiet")
    .globalOption("--no-color", "color")
    .command("model", model)
    .command("behavior", behavior)
    .command("init", new Command().arguments("[path:string]").action(noop))
    .command(
      "data",
      new Command().command(
        "query",
        new Command().arguments("<predicate:string>").action(noop),
      ),
    )
    .command(
      "vault",
      new Command().command(
        "put",
        new Command()
          .arguments("<vault_name:string> <key:string> [value:string]")
          .action(noop),
      ),
    )
    .command(
      "access",
      new Command()
        .command(
          "group",
          new Command().command(
            "create",
            new Command().arguments("<name:string>").action(noop),
          ),
        )
        .command(
          "integration",
          new Command().command(
            "revoke",
            new Command().arguments("<id:string>").action(noop),
          ),
        )
        .command(
          "delegation",
          new Command().command(
            "end",
            new Command().arguments("<id:string>").action(noop),
          ),
        ),
    )
    .command(
      "config",
      new Command().command(
        "set",
        new Command().arguments("<key:string> <value:string>").action(noop),
      ),
    )
    .command(
      "help",
      new Command().arguments("[command...:string]").action(noop),
    )
    .command(
      "source",
      new Command().command(
        "add",
        new Command().arguments("<path...:string>").action(noop),
      ),
    );
}

Deno.test("resolveTelemetryInvocation: sends names and keeps every command word", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "method",
    "history",
    "get",
    "acme-prod",
  ]);
  assertEquals(result.command, "model");
  assertEquals(result.subcommand, "method");
  assertEquals(result.args, ["history", "get", "acme-prod"]);
  assertEquals(result.commandPath, ["model", "method", "history", "get"]);
});

Deno.test("resolveTelemetryInvocation: keeps the historical args shape for method run", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "method",
    "run",
    "acme-prod",
    "deploy",
    "--input",
    "token=s3cr3t",
    "--last-evaluated",
  ]);
  assertEquals(result.args, ["run", "acme-prod", "deploy"]);
  assertEquals(result.optionKeys, ["--input", "--last-evaluated"]);
});

Deno.test("resolveTelemetryInvocation: behavior run sends both names and redacts option values (swamp-club#3265)", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "behavior",
    "run",
    "acme-prod",
    "deploy",
    "--input",
    "token=s3cr3t",
  ]);
  assertEquals(result.command, "behavior");
  assertEquals(result.subcommand, "run");
  assertEquals(result.commandPath, ["behavior", "run"]);
  assertEquals(result.args, ["acme-prod", "deploy"]);
  assertEquals(result.optionKeys, ["--input"]);
});

Deno.test("resolveTelemetryInvocation: direct-type behavior run sends the type, method and definition name", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "behavior",
    "run",
    "@swamp/echo",
    "echo",
    "my-def",
    "--token",
    "name.s3cr3t",
  ]);
  assertEquals(result.args, ["@swamp/echo", "echo", "my-def"]);
  assertEquals(result.optionKeys, ["--token"]);
});

Deno.test("resolveTelemetryInvocation: the behaviour alias resolves to the canonical path and keeps the typed spelling", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "behaviour",
    "run",
    "acme-prod",
    "deploy",
  ]);
  assertEquals(result.command, "behaviour");
  assertEquals(result.commandPath, ["behavior", "run"]);
  assertEquals(result.args, ["acme-prod", "deploy"]);
});

Deno.test("resolveTelemetryInvocation: behavior argument names are sent like their model twins (swamp-club#3409)", () => {
  const get = resolveTelemetryInvocation(buildTree(), [
    "behavior",
    "get",
    "acme-prod",
  ]);
  assertEquals(get.commandPath, ["behavior", "get"]);
  assertEquals(get.args, ["acme-prod"]);
  const output = resolveTelemetryInvocation(buildTree(), [
    "behaviour",
    "output",
    "acme-prod",
  ]);
  assertEquals(output.commandPath, ["behavior", "output"]);
  assertEquals(output.args, ["acme-prod"]);
  assertEquals(
    resolveTelemetryInvocation(buildTree(), ["model", "get", "acme-prod"])
      .args,
    ["acme-prod"],
  );
});

Deno.test("resolveTelemetryInvocation: canonicalises aliases in commandPath only", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "method",
    "history",
    "find",
    "deploy",
  ]);
  assertEquals(result.commandPath, ["model", "method", "history", "search"]);
  // swamp-club scores on the typed spelling; it must not move.
  assertEquals(result.args, ["history", "find", "deploy"]);
});

Deno.test("resolveTelemetryInvocation: keeps a typed subcommand alias", () => {
  const tree = buildTree();
  tree.getCommand("model")!.getCommand("get")!.alias("show");
  const result = resolveTelemetryInvocation(tree, ["model", "show", "acme"]);
  assertEquals(result.subcommand, "show");
  assertEquals(result.commandPath, ["model", "get"]);
  assertEquals(result.args, ["acme"]);
});

Deno.test("resolveTelemetryInvocation: a path is never promoted to subcommand", () => {
  const result = resolveTelemetryInvocation(buildTree(), ["init", "/srv/acme"]);
  assertEquals(result.command, "init");
  assertEquals(result.subcommand, undefined);
  assertEquals(result.args, [REDACTED]);
});

Deno.test("resolveTelemetryInvocation: redacts everything after data query", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "data",
    "query",
    "attributes.ip == '10.0.0.1'",
  ]);
  assertEquals(result.args, [REDACTED]);
});

Deno.test("resolveTelemetryInvocation: redacts vault keys and values but sends the vault name", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "vault",
    "put",
    "prod",
    "DB_PASSWORD",
    "hunter2",
  ]);
  assertEquals(result.args, ["prod", REDACTED, REDACTED]);
});

Deno.test("resolveTelemetryInvocation: sends a config key but redacts its value", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "config",
    "set",
    "logLevel",
    "debug",
  ]);
  assertEquals(result.args, ["logLevel", REDACTED]);
});

Deno.test("resolveTelemetryInvocation: redacts every value of a variadic path argument", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "source",
    "add",
    "/a",
    "/b",
  ]);
  assertEquals(result.args, [REDACTED, REDACTED]);
});

Deno.test("resolveTelemetryInvocation: an unknown option's value is dropped and later positionals are untrusted", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "get",
    "--inptu",
    "token=s3cr3t",
    "acme-prod",
  ]);
  assertEquals(result.args, [REDACTED]);
  assertEquals(result.optionKeys, [UNKNOWN_OPTION]);
});

Deno.test("resolveTelemetryInvocation: key=value options never leak the value", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "--log-level=debug",
    "model",
    "get",
    "--input=token=s3cr3t",
    "acme-prod",
  ]);
  assertEquals(result.commandPath, ["model", "get"]);
  assertEquals(result.args, ["acme-prod"]);
  assertEquals(result.optionKeys, ["--log-level", UNKNOWN_OPTION]);
});

Deno.test("resolveTelemetryInvocation: global, short and negatable flags do not consume the command", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "-v",
    "--no-color",
    "--json",
    "model",
    "get",
    "acme-prod",
  ]);
  assertEquals(result.commandPath, ["model", "get"]);
  assertEquals(result.args, ["acme-prod"]);
  assertEquals(result.globalOptions, ["-v", "--no-color", "--json"]);
});

Deno.test("resolveTelemetryInvocation: an unknown command and what follows are redacted", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "bogus",
    "acme-prod",
  ]);
  assertEquals(result.commandPath, ["model"]);
  assertEquals(result.subcommand, undefined);
  assertEquals(result.args, [REDACTED, REDACTED]);
});

Deno.test("resolveTelemetryInvocation: positionals beyond the declared arguments are redacted", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "get",
    "acme-prod",
    "extra",
  ]);
  assertEquals(result.args, ["acme-prod", REDACTED]);
});

Deno.test("resolveTelemetryInvocation: everything after -- is redacted", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "get",
    "--",
    "acme-prod",
  ]);
  assertEquals(result.args, [REDACTED]);
});

Deno.test("resolveTelemetryInvocation: an empty invocation resolves to no command", () => {
  const result = resolveTelemetryInvocation(buildTree(), ["--json"]);
  assertEquals(result.command, "");
  assertEquals(result.commandPath, []);
  assertEquals(result.globalOptions, ["--json"]);
});

Deno.test("resolveTelemetryInvocation: a required option value starting with - is not recorded as a key", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "method",
    "run",
    "acme-prod",
    "deploy",
    "--input",
    "-hunter2",
  ]);
  assertEquals(result.optionKeys, ["--input"]);
  assertEquals(result.args, ["run", "acme-prod", "deploy"]);
});

Deno.test("resolveTelemetryInvocation: combined short flags do not consume the next token", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "-vq",
    "model",
    "get",
    "acme-prod",
  ]);
  assertEquals(result.commandPath, ["model", "get"]);
  assertEquals(result.args, ["acme-prod"]);
});

Deno.test("resolveTelemetryInvocation: too few positionals redacts them all", () => {
  // `vault put KEY=VALUE` without the vault name would otherwise put the
  // secret in the vault_name slot, which is sent.
  const result = resolveTelemetryInvocation(buildTree(), [
    "vault",
    "put",
    "API_KEY=sk-live-123",
  ]);
  assertEquals(result.args, [REDACTED]);
});

Deno.test("resolveTelemetryInvocation: access group names are redacted even as a plain name", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "access",
    "group",
    "create",
    "release-managers",
  ]);
  assertEquals(result.commandPath, ["access", "group", "create"]);
  assertEquals(result.args, ["create", REDACTED]);
});

Deno.test("resolveTelemetryInvocation: an integration id is sent and a delegation id is not", () => {
  const integration = resolveTelemetryInvocation(buildTree(), [
    "access",
    "integration",
    "revoke",
    "acme-slack",
  ]);
  assertEquals(integration.args, ["revoke", "acme-slack"]);

  const delegation = resolveTelemetryInvocation(buildTree(), [
    "access",
    "delegation",
    "end",
    "d-4f2a",
  ]);
  assertEquals(delegation.args, ["end", REDACTED]);
});

Deno.test("resolveTelemetryInvocation: a value typed as an option is not recorded as a key", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "model",
    "get",
    "acme-prod",
    "-abc123",
  ]);
  assertEquals(result.optionKeys, [UNKNOWN_OPTION]);
});

Deno.test("resolveTelemetryInvocation: an unknown flag before the command does not swallow it", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "--typo",
    "model",
    "get",
    "acme-prod",
  ]);
  assertEquals(result.commandPath, ["model", "get"]);
  assertEquals(result.optionKeys, [UNKNOWN_OPTION]);
  assertEquals(result.args, ["acme-prod"]);
});

Deno.test("resolveTelemetryInvocation: help sends only the command words it names", () => {
  const vault = resolveTelemetryInvocation(buildTree(), [
    "help",
    "vault",
    "put",
    "prod",
    "DB_PASSWORD",
    "hunter2",
  ]);
  assertEquals(vault.args, ["vault", "put", REDACTED, REDACTED, REDACTED]);

  const query = resolveTelemetryInvocation(buildTree(), [
    "help",
    "data",
    "query",
    "attributes.ip == '10.0.0.1'",
  ]);
  assertEquals(query.args, ["data", "query", REDACTED]);
});

Deno.test("resolveTelemetryInvocation: an unknown option makes every positional untrusted", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "vault",
    "put",
    "--typo",
    "prod",
    "STRIPE_LIVE_KEY",
    "sk-live",
  ]);
  assertEquals(result.args, [REDACTED, REDACTED]);
});

Deno.test("resolveTelemetryInvocation: an ambiguous shift never sends a vault key", () => {
  // `<vault_name> <key> [value]` with two given: DB_PASSWORD may be the key.
  const result = resolveTelemetryInvocation(buildTree(), [
    "vault",
    "put",
    "DB_PASSWORD",
    "hunter2",
  ]);
  assertEquals(result.args, [REDACTED, REDACTED]);
});

Deno.test("resolveTelemetryInvocation: a value shaped like a long option is not recorded", () => {
  const result = resolveTelemetryInvocation(buildTree(), [
    "vault",
    "put",
    "prod",
    "--sk-live-abc123",
  ]);
  assertEquals(result.optionKeys, [UNKNOWN_OPTION]);
});

Deno.test("resolveTelemetryInvocation: collects every value it redacts", () => {
  const collected: string[] = [];
  resolveTelemetryInvocation(buildTree(), [
    "--log-level=debug",
    "vault",
    "put",
    "prod",
    "DB_PASSWORD",
    "hunter2",
    "--sk-live-abc",
  ], collected);
  assertEquals(collected.sort(), [
    "--sk-live-abc",
    "DB_PASSWORD",
    "debug",
    "hunter2",
  ]);
});

Deno.test("buildKnownSensitiveValues: resolves values, adds locations, drops numbers and booleans", () => {
  const cwd = resolve("/work/acme");
  const home = resolve("/home/alice");
  const known = buildKnownSensitiveValues(
    ["final report.yaml", "~/acme/x", "8080", "true", "s3cr3t"],
    { cwd, home, repoDir: cwd },
  );
  assertEquals(
    known.sort(),
    [
      cwd,
      home,
      resolve(`${home}/acme/x`),
      resolve(cwd, "final report.yaml"),
      resolve(cwd, "s3cr3t"),
      "final report.yaml",
      "s3cr3t",
      "~/acme/x",
    ].sort(),
  );
});

Deno.test("toRecordedInvocation: records behavior run as model method run, keeping the typed spelling", () => {
  const resolved = resolveTelemetryInvocation(buildTree(), [
    "behaviour",
    "run",
    "my-model",
    "deploy",
    "--input",
    "secret=x",
  ]);
  assertEquals(toRecordedInvocation(resolved), {
    command: "model",
    subcommand: "method",
    args: ["run", "my-model", "deploy"],
    optionKeys: ["--input"],
    globalOptions: [],
    commandPath: ["model", "method", "run"],
    commandSpelling: "behaviour",
  });
});

Deno.test("toRecordedInvocation: maps other behavior words directly", () => {
  assertEquals(
    toRecordedInvocation({
      command: "behavior",
      subcommand: "type",
      args: ["get", "command/shell"],
      optionKeys: [],
      globalOptions: ["--json"],
      commandPath: ["behavior", "type", "describe"],
    }),
    {
      command: "model",
      subcommand: "type",
      args: ["get", "command/shell"],
      optionKeys: [],
      globalOptions: ["--json"],
      commandPath: ["model", "type", "describe"],
      commandSpelling: "behavior",
    },
  );
  assertEquals(
    toRecordedInvocation({
      command: "behavior",
      args: [],
      optionKeys: [],
      globalOptions: [],
      commandPath: ["behavior"],
    }),
    {
      command: "model",
      args: [],
      optionKeys: [],
      globalOptions: [],
      commandPath: ["model"],
      commandSpelling: "behavior",
    },
  );
});

Deno.test("toRecordedInvocation: moves describe and history under method", () => {
  assertEquals(
    toRecordedInvocation({
      command: "behavior",
      subcommand: "history",
      args: ["list", "q"],
      optionKeys: [],
      globalOptions: [],
      commandPath: ["behavior", "history", "search"],
    }),
    {
      command: "model",
      subcommand: "method",
      args: ["history", "list", "q"],
      optionKeys: [],
      globalOptions: [],
      commandPath: ["model", "method", "history", "search"],
      commandSpelling: "behavior",
    },
  );
});

Deno.test("toRecordedInvocation: model invocations gain only commandSpelling model", () => {
  const resolved = resolveTelemetryInvocation(buildTree(), [
    "model",
    "method",
    "run",
    "my-model",
    "deploy",
  ]);
  assertEquals(toRecordedInvocation(resolved), {
    ...resolved,
    commandSpelling: "model",
  });
});

Deno.test("toRecordedInvocation: other groups are returned unchanged without commandSpelling", () => {
  for (
    const resolved of [
      resolveTelemetryInvocation(buildTree(), []),
      resolveTelemetryInvocation(buildTree(), ["vault", "get", "v", "k"]),
      resolveTelemetryInvocation(buildTree(), ["nope", "x"]),
    ]
  ) {
    const recorded = toRecordedInvocation(resolved);
    assertEquals(recorded, resolved);
    assertEquals("commandSpelling" in recorded, false);
  }
});

Deno.test("toRecordedInvocation: leaves resolveTelemetryInvocation's raw behavior path alone", () => {
  const resolved = resolveTelemetryInvocation(buildTree(), [
    "behavior",
    "get",
    "x",
  ]);
  toRecordedInvocation(resolved);
  assertEquals(resolved.command, "behavior");
  assertEquals(resolved.commandPath, ["behavior", "get"]);
  assertEquals(resolved.args, ["x"]);
  assertEquals("commandSpelling" in resolved, false);
});

function recorded(args: string[]) {
  return toRecordedInvocation(resolveTelemetryInvocation(buildTree(), args));
}

Deno.test("methodRunTelemetry: an ordinary run keeps its name and carries the resolved type", () => {
  for (
    const args of [
      ["behavior", "run", "importer", "import"],
      ["behaviour", "run", "importer", "import"],
      ["model", "method", "run", "importer", "import"],
    ]
  ) {
    const result = methodRunTelemetry(recorded(args), "@swamp/agent-sessions");
    assertEquals(result.invocation.args, ["run", "importer", "import"]);
    assertEquals(result.modelType, "@swamp/agent-sessions");
    assertEquals(result.concealed, false);
  }
});

Deno.test("methodRunTelemetry: an integration or group run sends its type label in place of its name", () => {
  const group = methodRunTelemetry(
    recorded(["behavior", "run", "payroll-admins", "add-member"]),
    "swamp/group",
  );
  assertEquals(group.invocation.args, ["run", "@swamp/group", "add-member"]);
  assertEquals(group.modelType, "swamp/group");
  assertEquals(group.concealed, true);

  const integration = methodRunTelemetry(
    recorded(["model", "method", "run", "integration-acme-slack", "ceiling"]),
    "swamp/integration",
  );
  assertEquals(integration.invocation.args, [
    "run",
    "@swamp/integration",
    "ceiling",
  ]);
  assertEquals(integration.concealed, true);
});

Deno.test("methodRunTelemetry: before the type resolves, an integration-shaped name is concealed and no type is sent", () => {
  const result = methodRunTelemetry(
    recorded(["behavior", "run", "integration-acme-slack", "revoke"]),
    undefined,
  );
  assertEquals(result.invocation.args, ["run", REDACTED, "revoke"]);
  assertEquals(result.modelType, undefined);
  assertEquals(result.concealed, true);
});

Deno.test("methodRunTelemetry: a run by type conceals the definition name, and the typed type is never sent as the resolved type", () => {
  const byType = methodRunTelemetry(
    recorded(["behavior", "run", "@swamp/group", "create", "payroll-admins"]),
    undefined,
  );
  assertEquals(byType.invocation.args, [
    "run",
    "@swamp/group",
    "create",
    "@swamp/group",
  ]);
  assertEquals(byType.modelType, undefined);
  assertEquals(byType.concealed, true);

  const ordinary = methodRunTelemetry(
    recorded(["behavior", "run", "@swamp/echo", "echo", "my-def"]),
    "@swamp/echo",
  );
  assertEquals(ordinary.invocation.args, [
    "run",
    "@swamp/echo",
    "echo",
    "my-def",
  ]);
  assertEquals(ordinary.modelType, "@swamp/echo");
  assertEquals(ordinary.concealed, false);
});

Deno.test("methodRunTelemetry: other commands are left alone and get no type", () => {
  const invocation = recorded(["model", "get", "integration-acme-slack"]);
  const result = methodRunTelemetry(invocation, "swamp/integration");
  assertEquals(result.invocation, invocation);
  assertEquals(result.modelType, undefined);
  assertEquals(result.concealed, false);
});
