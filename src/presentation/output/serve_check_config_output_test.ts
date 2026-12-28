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
import { assertFalse } from "@std/assert/false";
import { stripAnsiCode } from "@std/fmt/colors";
import {
  renderServeCheckConfig,
  type ServeCheckConfigData,
} from "./serve_check_config_output.ts";

function captureLogs(run: () => void): string {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return logs.join("\n");
}

const PROVIDER = "https://provider.test";

const partial: ServeCheckConfigData = {
  passed: false,
  authMode: "oauth",
  oauthProvider: PROVIDER,
  entries: [
    {
      kind: "admin",
      entry: "alice",
      username: "alice",
      status: "resolved",
      sub: "sub-alice",
    },
    { kind: "admin", entry: "alic_e", username: "alic_e", status: "not-found" },
    {
      kind: "allowed-user",
      entry: "alice",
      username: "alice",
      status: "resolved",
      sub: "sub-alice",
    },
  ],
  allowedCollectives: [],
  wouldStart: true,
};

Deno.test("renderServeCheckConfig: json mode outputs the data as-is", () => {
  const output = captureLogs(() => renderServeCheckConfig(partial, "json"));
  assertEquals(JSON.parse(output), partial);
});

Deno.test("renderServeCheckConfig: log mode marks unknown names and fails", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(partial, "log")),
  );
  assertStringIncludes(output, "Auth mode: oauth");
  assertStringIncludes(output, `OAuth provider: ${PROVIDER}`);
  assertStringIncludes(output, "✓ alice → sub-alice");
  assertStringIncludes(output, `✗ alic_e → not found on ${PROVIDER}`);
  assertStringIncludes(output, "Allowed users:");
  assertStringIncludes(
    output,
    "Result: FAILED (1 unknown name(s); swamp serve would start without them)",
  );
});

Deno.test("renderServeCheckConfig: log mode shows why serve would refuse to start", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        ...partial,
        wouldStart: false,
        refusal: "Failed to resolve admin 'alic_e': none exist",
      }, "log")
    ),
  );
  assertStringIncludes(output, "swamp serve would refuse to start:");
  assertStringIncludes(output, "Failed to resolve admin 'alic_e'");
  assertStringIncludes(
    output,
    "Result: FAILED (swamp serve would refuse to start)",
  );
});

Deno.test("renderServeCheckConfig: log mode passes when every name resolves", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        ...partial,
        passed: true,
        entries: [partial.entries[0]],
        allowedCollectives: ["eng"],
      }, "log")
    ),
  );
  assertStringIncludes(output, "Allowed collectives: eng");
  assertFalse(output.includes("Allowed users:"));
  assertStringIncludes(output, "Result: PASSED");
});

Deno.test("renderServeCheckConfig: log mode outside oauth has nothing to resolve", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        passed: true,
        authMode: "token",
        entries: [],
        allowedCollectives: [],
        wouldStart: true,
      }, "log")
    ),
  );
  assertStringIncludes(output, "Auth mode: token");
  assertStringIncludes(output, "No usernames to resolve in this mode.");
  assertStringIncludes(output, "Result: PASSED");
  assertFalse(output.includes("Token secrets key:"));
});

const tokenMode: ServeCheckConfigData = {
  passed: true,
  authMode: "token",
  entries: [],
  allowedCollectives: [],
  wouldStart: true,
};

Deno.test("renderServeCheckConfig: log mode reports a usable token secrets key", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        ...tokenMode,
        tokenSecretsKey: { vault: "prod-secrets", key: "k", status: "ok" },
      }, "log")
    ),
  );
  assertStringIncludes(output, "Token secrets key: vault prod-secrets, key k");
  assertStringIncludes(output, "✓ resolves to a usable 32-byte key");
  assertStringIncludes(output, "Result: PASSED");
});

Deno.test("renderServeCheckConfig: log mode fails when the token secrets key is unusable", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        ...tokenMode,
        passed: false,
        wouldStart: false,
        tokenSecretsKey: {
          vault: "prod-secrets",
          key: "k",
          status: "failed",
          error: "Could not read the token secrets key",
        },
      }, "log")
    ),
  );
  assertStringIncludes(output, "✗ Could not read the token secrets key");
  assertStringIncludes(
    output,
    "Result: FAILED (swamp serve would refuse to start)",
  );
});

Deno.test("renderServeCheckConfig: json mode includes the token secrets key check", () => {
  const data: ServeCheckConfigData = {
    ...tokenMode,
    tokenSecretsKey: { vault: "prod-secrets", key: "k", status: "ok" },
  };
  const output = captureLogs(() => renderServeCheckConfig(data, "json"));
  assertEquals(JSON.parse(output), data);
});

Deno.test("renderServeCheckConfig: log mode outside oauth shows why serve would refuse to start", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        passed: false,
        authMode: "token",
        entries: [],
        allowedCollectives: [],
        wouldStart: false,
        refusal:
          'Invalid restricted-model-types entry "@": it names no model type',
      }, "log")
    ),
  );
  assertStringIncludes(output, "swamp serve would refuse to start:");
  assertStringIncludes(output, 'Invalid restricted-model-types entry "@"');
  assertStringIncludes(
    output,
    "Result: FAILED (swamp serve would refuse to start)",
  );
});

Deno.test("renderServeCheckConfig: restriction warnings are shown in every mode and do not fail the check", () => {
  const message =
    'restricted-commands entry "vault.putt" is not a server command and restricts nothing — command names match exactly';
  const warning = {
    option: "restricted-commands",
    entry: "vault.putt",
    reason: "unknown-command",
    message,
  } as const;
  for (const data of [tokenMode, { ...partial, passed: true }]) {
    const output = stripAnsiCode(
      captureLogs(() =>
        renderServeCheckConfig(
          { ...data, restrictionWarnings: [warning] },
          "log",
        )
      ),
    );
    assertStringIncludes(output, "Restriction warnings:");
    assertStringIncludes(output, `! ${message}`);
    assertStringIncludes(output, "Result: PASSED");
  }
  const json = JSON.parse(
    captureLogs(() =>
      renderServeCheckConfig(
        { ...tokenMode, restrictionWarnings: [warning] },
        "json",
      )
    ),
  );
  assertEquals(json.restrictionWarnings, [warning]);
});

Deno.test("renderServeCheckConfig: admin warnings are shown and do not fail the check", () => {
  const warning = {
    entry: "idp-group:ops",
    message:
      '--admins entry "idp-group:ops" matches no one in token mode: token-mode tokens carry IdP groups only on a hosted workspace whose root signs users in with OAuth; list these admins as user:<id> or group:<name>',
  };
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({ ...tokenMode, adminWarnings: [warning] }, "log")
    ),
  );
  assertStringIncludes(output, "Admin warnings:");
  assertStringIncludes(output, `! ${warning.message}`);
  assertStringIncludes(output, "Result: PASSED");
  const json = JSON.parse(
    captureLogs(() =>
      renderServeCheckConfig({ ...tokenMode, adminWarnings: [warning] }, "json")
    ),
  );
  assertEquals(json.adminWarnings, [warning]);
  assertEquals(json.passed, true);
});

Deno.test("renderServeCheckConfig: no admin warnings heading without admin warnings", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(tokenMode, "log")),
  );
  assertEquals(output.includes("Admin warnings:"), false);
});

Deno.test("renderServeCheckConfig: log mode lists grant-file errors and warnings (swamp-club#3130)", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({
        passed: false,
        authMode: "token",
        entries: [],
        allowedCollectives: [],
        wouldStart: false,
        grantErrors: [{
          reason: "invalid",
          file: "bad.yaml",
          entry: 1,
          message: "bad action",
        }],
        grantWarnings: [{
          reason: "spelling",
          file: "spelled.yaml",
          entry: 2,
          message: "model:AWS::EC2::* names types spelled model:aws/ec2/*",
        }],
      }, "log")
    ),
  );
  assertStringIncludes(output, "Grant files:");
  assertStringIncludes(output, "✗ bad.yaml entry 1: bad action");
  assertStringIncludes(output, "! spelled.yaml entry 2: model:AWS::EC2::*");
  assertStringIncludes(output, "FAILED (swamp serve would refuse to start)");
});

Deno.test("renderServeCheckConfig: grant warnings alone do not fail the check", () => {
  const data: ServeCheckConfigData = {
    passed: true,
    authMode: "token",
    entries: [],
    allowedCollectives: [],
    wouldStart: true,
    grantWarnings: [{
      reason: "missing-source",
      file: "/etc/grants",
      message: "not found here",
    }],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "! /etc/grants: not found here");
  assertStringIncludes(output, "Result: PASSED");
  assertEquals(
    JSON.parse(captureLogs(() => renderServeCheckConfig(data, "json"))),
    data,
  );
});

Deno.test("renderServeCheckConfig: a clean grant check says how many files it read", () => {
  const data: ServeCheckConfigData = {
    passed: true,
    authMode: "token",
    entries: [],
    allowedCollectives: [],
    wouldStart: true,
    grantFilesChecked: 3,
    grantErrors: [],
    grantWarnings: [],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "Grant files: 3 file(s) checked, no problems");
  assertEquals(
    JSON.parse(captureLogs(() => renderServeCheckConfig(data, "json"))),
    data,
  );
});

Deno.test("renderServeCheckConfig: a shadowed route file is a warning and does not fail the check", () => {
  const warning = {
    route: "/hooks/github",
    workflow: "deploy",
    reason: "shadowed by the serve config",
    message:
      "Shadowed webhook route file github.yaml (route /hooks/github): the serve config defines the same route, which serve uses instead",
  };
  const output = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig(
        { ...tokenMode, webhookWarnings: [warning] },
        "log",
      )
    ),
  );
  assertStringIncludes(output, "Webhook warnings:");
  assertStringIncludes(output, `! ${warning.message}`);
  assertStringIncludes(output, "Result: PASSED");
  const json = JSON.parse(
    captureLogs(() =>
      renderServeCheckConfig(
        { ...tokenMode, webhookWarnings: [warning] },
        "json",
      )
    ),
  );
  assertEquals(json.webhookWarnings, [warning]);
});

Deno.test("renderServeCheckConfig: route file errors are shown in log and json", () => {
  const error = {
    file: "push.yaml",
    route: "/hooks/push",
    message:
      "Refused webhook route file push.yaml (route /hooks/push): the secret must be a vault reference (@vault=<vault>:<key>); route files refuse literal, @env= and @file= secrets",
  };
  const data = { ...tokenMode, passed: false, webhookRouteFileErrors: [error] };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "Webhook route file errors:");
  assertStringIncludes(output, `✗ ${error.message}`);
  assertStringIncludes(
    output,
    "Result: FAILED (1 webhook route file(s) refused; swamp serve would start without them)",
  );
  const json = JSON.parse(
    captureLogs(() => renderServeCheckConfig(data, "json")),
  );
  assertEquals(json.webhookRouteFileErrors, [error]);
});

Deno.test("renderServeCheckConfig: a refused routes directory is named in the result", () => {
  const data = {
    ...tokenMode,
    passed: false,
    webhookRoutesDirError:
      "Webhook routes directory /r/extensions/routes is or sits inside /r/extensions, which holds extension code",
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "Webhook route file errors:");
  assertStringIncludes(
    output,
    "✗ Webhook routes directory /r/extensions/routes",
  );
  assertStringIncludes(
    output,
    "Result: FAILED (webhook routes directory refused; swamp serve would start without them)",
  );
  const json = JSON.parse(
    captureLogs(() => renderServeCheckConfig(data, "json")),
  );
  assertEquals(json.webhookRoutesDirError, data.webhookRoutesDirError);
});

Deno.test("renderServeCheckConfig: personal collective warnings are shown in every mode and do not fail the check", () => {
  const personal = {
    slug: "webframp",
    username: "webframp",
    message:
      "allowed collective 'webframp' is the personal collective of user 'webframp'",
  };
  const data: ServeCheckConfigData = {
    ...partial,
    passed: true,
    entries: [partial.entries[0]],
    allowedCollectives: ["webframp", "eng"],
    personalCollectiveWarnings: [personal],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "Allowed collectives: webframp, eng");
  assertStringIncludes(output, `! ${personal.message}`);
  assertStringIncludes(output, "Result: PASSED");
  assertEquals(
    JSON.parse(captureLogs(() => renderServeCheckConfig(data, "json")))
      .personalCollectiveWarnings,
    [personal],
  );
});

Deno.test("renderServeCheckConfig: json mode has no personal collective key when none were found", () => {
  const output = JSON.parse(captureLogs(() =>
    renderServeCheckConfig({
      ...partial,
      allowedCollectives: ["eng"],
    }, "json")
  ));
  assertFalse("personalCollectiveWarnings" in output);
});

Deno.test("renderServeCheckConfig: log mode shows the config version only when reported", () => {
  const base: ServeCheckConfigData = {
    passed: true,
    authMode: "none",
    entries: [],
    allowedCollectives: [],
    wouldStart: true,
  };
  const without = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(base, "log")),
  );
  assertFalse(without.includes("Config version"));
  const withVersion = stripAnsiCode(
    captureLogs(() =>
      renderServeCheckConfig({ ...base, configVersion: 2 }, "log")
    ),
  );
  assertStringIncludes(withVersion, "Config version: 2");
});

Deno.test("renderServeCheckConfig: log mode shows each MCP client allowlist warning, json carries them", () => {
  const data: ServeCheckConfigData = {
    ...partial,
    mcpOAuthClientWarnings: ["No app can sign in to /mcp", "entry wide"],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "! No app can sign in to /mcp");
  assertStringIncludes(output, "! entry wide");
  const json = JSON.parse(
    captureLogs(() => renderServeCheckConfig(data, "json")),
  );
  assertEquals(json.mcpOAuthClientWarnings, data.mcpOAuthClientWarnings);
});

Deno.test("renderServeCheckConfig: event source errors and warnings are shown in log and json, escaped", () => {
  const data = {
    ...tokenMode,
    passed: false,
    eventSourceErrors: [
      { source: "orders", message: "not provided\u001b[2J by any extension" },
      { source: "orders", message: "no workflow" },
    ],
    eventSourceWarnings: [{ source: "audit", message: "was not checked" }],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderServeCheckConfig(data, "log")),
  );
  assertStringIncludes(output, "Event sources:");
  assertStringIncludes(output, "✗ orders: not provided");
  assertEquals(output.includes("\u001b"), false);
  assertStringIncludes(output, "! audit: was not checked");
  assertStringIncludes(
    output,
    "Result: FAILED (1 event source(s) that cannot run; swamp serve would start without them)",
  );
  const json = JSON.parse(
    captureLogs(() => renderServeCheckConfig(data, "json")),
  );
  assertEquals(json.eventSourceErrors, data.eventSourceErrors);
  assertEquals(json.eventSourceWarnings, data.eventSourceWarnings);
});
