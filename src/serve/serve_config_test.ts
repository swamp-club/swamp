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

import {
  assertEquals,
  assertExists,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { configure, type LogRecord } from "@logtape/logtape";
import { stringify as stringifyYaml } from "@std/yaml";
import { join } from "@std/path";
import { UserError } from "../domain/errors.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { assertPathEquals } from "../infrastructure/persistence/path_test_helpers.ts";
import {
  loadServeConfig,
  mergeServeOptions,
  parseAuditConfig,
  parseExplicitFlags,
  parseTokenSecretsKeyConfig,
  parseWebhookConfig,
  readServeConfigFile,
  resolveServePath,
  resolveServeTlsPaths,
  type ServeConfigFile,
  type TriggerOverrideEntry,
  validateTriggerOverrideEntry,
  validateWebhookEntries,
  type WebhookConfigEntry,
  writeServeConfigFile,
} from "./serve_config.ts";
import { SERVE_ENV_MAP } from "./serve_env_map.ts";

await initializeLogging({});

function withTempDir(fn: (dir: string) => void): void {
  const dir = Deno.makeTempDirSync();
  try {
    fn(dir);
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
}

function writeConfig(dir: string, config: Record<string, unknown>): string {
  const swampDir = join(dir, ".swamp");
  Deno.mkdirSync(swampDir, { recursive: true });
  const path = join(swampDir, "serve.yaml");
  Deno.writeTextFileSync(path, stringifyYaml(config));
  return path;
}

Deno.test("loadServeConfig: parses valid full config with all fields", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      port: 8080,
      host: "0.0.0.0",
      auth: {
        mode: "token",
        admins: ["user:admin-1"],
        "allowed-collectives": ["engineering"],
        "allowed-users": ["alice"],
        "restricted-model-types": ["command/shell"],
        "group-refresh-interval": "2h",
        "dashboard-idle-timeout": "7d",
      },
      tls: {
        "cert-file": "/etc/swamp/server.crt",
        "key-file": "/etc/swamp/server.key",
      },
      webhooks: [
        {
          route: "/hooks/ci",
          workflow: "deploy",
          secret: "my-secret",
          scheme: "github",
        },
      ],
      schedule: true,
      "hot-reload": false,
      "detach-runs": true,
      "trust-proxy": true,
      "trusted-hosts": ["host.docker.internal"],
      "grant-reload": "auto",
      "ws-idle-timeout": "2m",
      "queue-timeout": "5m",
      "verify-on-enroll": true,
      "heartbeat-interval": "30s",
      "stale-ttl": "90s",
      "reconciliation-interval": "60s",
      "datastore-poll-interval": "5s",
    });

    const config = loadServeConfig(undefined, dir);
    assertNotEquals(config, null);
    assertEquals(config!.port, 8080);
    assertEquals(config!.host, "0.0.0.0");
    assertEquals(config!.auth?.mode, "token");
    assertEquals(config!.auth?.admins, ["user:admin-1"]);
    assertEquals(config!.auth?.["dashboard-idle-timeout"], "7d");
    assertEquals(config!.tls?.["cert-file"], "/etc/swamp/server.crt");
    assertEquals(config!.webhooks?.length, 1);
    assertEquals(config!.webhooks?.[0].route, "/hooks/ci");
    assertEquals(config!["detach-runs"], true);
    assertEquals(config!["trust-proxy"], true);
    assertEquals(config!["trusted-hosts"], ["host.docker.internal"]);
    assertEquals(config!["datastore-poll-interval"], "5s");
  });
});

Deno.test("loadServeConfig: parses minimal config (just port)", () => {
  withTempDir((dir) => {
    writeConfig(dir, { port: 3000 });
    const config = loadServeConfig(undefined, dir);
    assertNotEquals(config, null);
    assertEquals(config!.port, 3000);
    assertEquals(config!.host, undefined);
    assertEquals(config!.auth, undefined);
  });
});

Deno.test("loadServeConfig: missing config at default location returns null", () => {
  withTempDir((dir) => {
    const config = loadServeConfig(undefined, dir);
    assertEquals(config, null);
  });
});

Deno.test("loadServeConfig: missing config with explicit --config is an error", () => {
  assertThrows(
    () => loadServeConfig("/nonexistent/path.yaml", "/tmp"),
    Error,
    "Serve config file not found",
  );
});

Deno.test("loadServeConfig: a relative --config resolves against the repository", () => {
  withTempDir((dir) => {
    Deno.mkdirSync(join(dir, "conf"));
    Deno.writeTextFileSync(
      join(dir, "conf", "alt.yaml"),
      stringifyYaml({ port: 4100 }),
    );
    const config = loadServeConfig(join("conf", "alt.yaml"), dir);
    assertEquals(config?.port, 4100);
  });
});

Deno.test("loadServeConfig: a missing relative --config names the path under the repository", () => {
  withTempDir((dir) => {
    assertThrows(
      () => loadServeConfig("missing.yaml", dir),
      Error,
      `Serve config file not found: ${join(dir, "missing.yaml")}`,
    );
  });
});

Deno.test("loadServeConfig: an absolute --config is read as given", () => {
  withTempDir((dir) => {
    withTempDir((elsewhere) => {
      const path = join(elsewhere, "abs.yaml");
      Deno.writeTextFileSync(path, stringifyYaml({ port: 4200 }));
      assertEquals(loadServeConfig(path, dir)?.port, 4200);
    });
  });
});

Deno.test("resolveServePath: resolves a relative path against the repository", () => {
  withTempDir((dir) => {
    assertPathEquals(
      resolveServePath(dir, join("certs", "server.pem")),
      join(dir, "certs", "server.pem"),
    );
  });
});

Deno.test("resolveServePath: returns an absolute path unchanged", () => {
  withTempDir((dir) => {
    withTempDir((elsewhere) => {
      const absolute = join(elsewhere, "server.pem");
      assertPathEquals(resolveServePath(dir, absolute), absolute);
    });
  });
});

Deno.test("resolveServeTlsPaths: resolves relative cert-file and key-file against the repository", () => {
  withTempDir((dir) => {
    const merged = mergeServeOptions(
      null,
      { certFile: "certs/server.pem", keyFile: "certs/server.key" },
      new Set(["cert-file", "key-file"]),
      () => undefined,
    );
    const resolved = resolveServeTlsPaths(dir, merged);
    assertPathEquals(resolved.certFile!, join(dir, "certs", "server.pem"));
    assertPathEquals(resolved.keyFile!, join(dir, "certs", "server.key"));
    assertEquals(merged.certFile, "certs/server.pem");
    assertEquals(merged.keyFile, "certs/server.key");
    assertEquals(resolved.port, merged.port);
  });
});

Deno.test("resolveServeTlsPaths: resolves paths that came from env vars", () => {
  withTempDir((dir) => {
    const merged = mergeServeOptions(null, {}, new Set<string>(), (name) => {
      if (name === "SWAMP_SERVE_CERT_FILE") return "env-cert.pem";
      if (name === "SWAMP_SERVE_KEY_FILE") return "env-key.pem";
      return undefined;
    });
    const resolved = resolveServeTlsPaths(dir, merged);
    assertPathEquals(resolved.certFile!, join(dir, "env-cert.pem"));
    assertPathEquals(resolved.keyFile!, join(dir, "env-key.pem"));
  });
});

Deno.test("resolveServeTlsPaths: leaves absolute paths alone", () => {
  withTempDir((dir) => {
    withTempDir((elsewhere) => {
      const cert = join(elsewhere, "server.pem");
      const key = join(elsewhere, "server.key");
      const merged = mergeServeOptions(
        null,
        { certFile: cert, keyFile: key },
        new Set(["cert-file", "key-file"]),
        () => undefined,
      );
      const resolved = resolveServeTlsPaths(dir, merged);
      assertPathEquals(resolved.certFile!, cert);
      assertPathEquals(resolved.keyFile!, key);
    });
  });
});

Deno.test("resolveServeTlsPaths: leaves unset paths unset", () => {
  withTempDir((dir) => {
    const resolved = resolveServeTlsPaths(
      dir,
      mergeServeOptions(null, {}, new Set<string>(), () => undefined),
    );
    assertEquals(resolved.certFile, undefined);
    assertEquals(resolved.keyFile, undefined);
  });
});

Deno.test("resolveServeTlsPaths: an empty env var stays empty, so TLS stays off", () => {
  withTempDir((dir) => {
    const merged = mergeServeOptions(null, {}, new Set<string>(), (name) => {
      if (name === "SWAMP_SERVE_CERT_FILE") return "";
      if (name === "SWAMP_SERVE_KEY_FILE") return "";
      return undefined;
    });
    const resolved = resolveServeTlsPaths(dir, merged);
    assertEquals(resolved.certFile, "");
    assertEquals(resolved.keyFile, "");
  });
});

Deno.test("resolveServeTlsPaths: an empty serve.yaml value stays empty, so TLS stays off", () => {
  withTempDir((dir) => {
    writeConfig(dir, { tls: { "cert-file": "", "key-file": "" } });
    const merged = mergeServeOptions(
      loadServeConfig(undefined, dir),
      {},
      new Set<string>(),
      () => undefined,
    );
    const resolved = resolveServeTlsPaths(dir, merged);
    assertEquals(resolved.certFile, "");
    assertEquals(resolved.keyFile, "");
  });
});

Deno.test("loadServeConfig: invalid YAML produces clear error", () => {
  withTempDir((dir) => {
    const swampDir = join(dir, ".swamp");
    Deno.mkdirSync(swampDir, { recursive: true });
    Deno.writeTextFileSync(
      join(swampDir, "serve.yaml"),
      "port: [invalid: yaml: {",
    );
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid YAML",
    );
  });
});

Deno.test("loadServeConfig: unknown keys produce warning but parsing succeeds", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      port: 9090,
      "unknown-key": "value",
      "another-unknown": 42,
    });
    const config = loadServeConfig(undefined, dir);
    assertNotEquals(config, null);
    assertEquals(config!.port, 9090);
  });
});

Deno.test("loadServeConfig: invalid port produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { port: 99999 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "must be between 1 and 65535",
    );
  });
});

Deno.test("loadServeConfig: non-integer port produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { port: "not-a-number" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected integer",
    );
  });
});

Deno.test("loadServeConfig: array config file produces error", () => {
  withTempDir((dir) => {
    const swampDir = join(dir, ".swamp");
    Deno.mkdirSync(swampDir, { recursive: true });
    Deno.writeTextFileSync(join(swampDir, "serve.yaml"), "- item1\n- item2\n");
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "must be a YAML mapping",
    );
  });
});

Deno.test("loadServeConfig: non-string grant-reload produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "grant-reload": 42 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid grant-reload",
    );
  });
});

Deno.test("loadServeConfig: non-string auth.mode produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { mode: true } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auth.mode",
    );
  });
});

Deno.test("loadServeConfig: non-string tls.cert-file produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { tls: { "cert-file": 123 } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid tls.cert-file",
    );
  });
});

const AUTH_LIST_KEYS = [
  "admins",
  "allowed-collectives",
  "allowed-users",
  "restricted-model-types",
  "restricted-commands",
];

Deno.test("loadServeConfig: a scalar auth list key produces error naming the key", () => {
  for (const key of AUTH_LIST_KEYS) {
    withTempDir((dir) => {
      writeConfig(dir, { auth: { mode: "token", [key]: "alice" } });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        `Invalid auth.${key} in `,
      );
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "expected array of strings, got string",
      );
    });
  }
});

Deno.test("loadServeConfig: a non-string auth list entry produces error naming its index", () => {
  for (const key of AUTH_LIST_KEYS) {
    withTempDir((dir) => {
      writeConfig(dir, { auth: { [key]: ["user:alice", { name: "bob" }] } });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        `Invalid auth.${key}[1] in `,
      );
    });
  }
});

Deno.test("loadServeConfig: a numeric auth list entry gets the quoting hint", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { admins: [42] } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      'expected string, got number; quote the value, e.g. "42"',
    );
  });
});

Deno.test("loadServeConfig: an empty auth list key is unset", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      auth: Object.fromEntries(AUTH_LIST_KEYS.map((key) => [key, null])),
      "trusted-hosts": null,
    });
    const config = loadServeConfig(undefined, dir);
    const merged = mergeServeOptions(config, {}, new Set(), () => undefined);
    assertEquals(merged.admins, undefined);
    assertEquals(merged.allowedCollectives, undefined);
    assertEquals(merged.allowedUsers, undefined);
    assertEquals(merged.restrictedModelTypes, undefined);
    assertEquals(merged.restrictedCommands, undefined);
    assertEquals(merged.trustedHosts, undefined);
  });
});

Deno.test("loadServeConfig: a scalar trusted-hosts produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "trusted-hosts": "host.docker.internal" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid trusted-hosts in ",
    );
  });
});

Deno.test("loadServeConfig: a non-string trusted-hosts entry produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "trusted-hosts": ["host.docker.internal", 8080] });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid trusted-hosts[1] in ",
    );
  });
});

Deno.test("loadServeConfig: a scalar auth or tls block produces error", () => {
  for (const name of ["auth", "tls"]) {
    withTempDir((dir) => {
      writeConfig(dir, { [name]: "token" });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        `Invalid ${name} in `,
      );
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "expected mapping, got string",
      );
    });
  }
});

Deno.test("loadServeConfig: an auth block given as a list produces error naming array", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: ["mode", "token"] });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected mapping, got array",
    );
  });
});

Deno.test("loadServeConfig: an empty auth or tls block loads", () => {
  withTempDir((dir) => {
    writeConfig(dir, { port: 9191, auth: null, tls: null });
    assertEquals(loadServeConfig(undefined, dir)?.port, 9191);
  });
});

Deno.test("loadServeConfig: webhook missing route produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{ workflow: "deploy", secret: "s" }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "route is required",
    );
  });
});

Deno.test("loadServeConfig: webhook route not starting with / produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "hooks/ci",
        workflow: "deploy",
        secret: "s",
      }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "must start with '/'",
    );
  });
});

Deno.test("loadServeConfig: webhook with invalid scheme produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "/hooks/ci",
        workflow: "deploy",
        secret: "s",
        scheme: "invalid",
      }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "scheme must be one of",
    );
  });
});

Deno.test("loadServeConfig: webhook generic scheme without header produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "/hooks/ci",
        workflow: "deploy",
        secret: "s",
        scheme: "generic",
      }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "generic scheme requires a header name",
    );
  });
});

Deno.test("loadServeConfig: webhook extension scheme with config is accepted", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "/hooks/tg",
        workflow: "deploy",
        secret: "s",
        scheme: "@swamp/telegram",
        config: { mode: "strict" },
      }],
    });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.webhooks?.[0].scheme, "@swamp/telegram");
  });
});

Deno.test("loadServeConfig: webhook config on a built-in scheme produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "/hooks/ci",
        workflow: "deploy",
        secret: "s",
        scheme: "github",
        config: {},
      }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "config is only supported for webhook extension schemes",
    );
  });
});

Deno.test("loadServeConfig: webhook non-object config produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      webhooks: [{
        route: "/hooks/tg",
        workflow: "deploy",
        secret: "s",
        scheme: "@swamp/telegram",
        config: ["x"],
      }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "config must be an object",
    );
  });
});

Deno.test("validateWebhookEntries: an absent list is empty", () => {
  assertEquals(validateWebhookEntries(undefined, "/repo/serve.yaml"), []);
});

Deno.test("validateWebhookEntries: a value that is not a list is refused", () => {
  for (const value of [null, { route: "/hooks/a" }, "/hooks/a", 3]) {
    assertThrows(
      () => validateWebhookEntries(value, "/repo/serve.yaml"),
      Error,
      "Invalid webhooks in /repo/serve.yaml: expected array",
    );
  }
});

Deno.test("validateWebhookEntries: returns a valid list unchanged", () => {
  const entries = [
    { route: "/hooks/a", workflow: "deploy", secret: "s" },
    {
      route: "/hooks/b",
      workflow: "deploy",
      secret: "s",
      scheme: "generic",
      header: "X-Sig",
    },
  ];
  assertEquals(validateWebhookEntries(entries, "/repo/serve.yaml"), entries);
});

Deno.test("validateWebhookEntries: names the index and file of a refused entry", () => {
  assertThrows(
    () =>
      validateWebhookEntries([
        { route: "/hooks/a", workflow: "deploy", secret: "s" },
        { route: "hooks/b", workflow: "deploy", secret: "s" },
      ], "/repo/serve.yaml"),
    Error,
    "Invalid webhook at index 1 in /repo/serve.yaml: route must start with '/'",
  );
});

Deno.test("validateWebhookEntries: optional must be true or false", () => {
  for (const optional of ["yes", 1, null]) {
    assertThrows(
      () =>
        validateWebhookEntries([
          { route: "/hooks/a", workflow: "deploy", secret: "s", optional },
        ], "/repo/serve.yaml"),
      Error,
      "Invalid webhook at index 0 in /repo/serve.yaml: optional must be true or false",
    );
  }
  const entries = [
    { route: "/hooks/a", workflow: "deploy", secret: "s", optional: true },
    { route: "/hooks/b", workflow: "deploy", secret: "s", optional: false },
  ];
  assertEquals(validateWebhookEntries(entries, "/repo/serve.yaml"), entries);
});

Deno.test("loadServeConfig: empty file returns null", () => {
  withTempDir((dir) => {
    const swampDir = join(dir, ".swamp");
    Deno.mkdirSync(swampDir, { recursive: true });
    Deno.writeTextFileSync(join(swampDir, "serve.yaml"), "");
    const config = loadServeConfig(undefined, dir);
    assertEquals(config, null);
  });
});

Deno.test("parseWebhookConfig: parses github scheme webhook", async () => {
  const entry: WebhookConfigEntry = {
    route: "/hooks/ci",
    workflow: "deploy-pipeline",
    secret: "my-secret",
  };
  const endpoint = await parseWebhookConfig(entry);
  assertEquals(endpoint.route, "/hooks/ci");
  assertEquals(endpoint.workflowIdOrName, "deploy-pipeline");
  assertEquals(endpoint.secret, "my-secret");
  assertEquals(endpoint.verifier, { scheme: "github" });
});

Deno.test("parseWebhookConfig: parses linear scheme webhook", async () => {
  const entry: WebhookConfigEntry = {
    route: "/hooks/linear",
    workflow: "triage",
    secret: "linear-secret",
    scheme: "linear",
  };
  const endpoint = await parseWebhookConfig(entry);
  assertEquals(endpoint.verifier, { scheme: "linear" });
});

Deno.test("parseWebhookConfig: parses generic scheme with header and prefix", async () => {
  const entry: WebhookConfigEntry = {
    route: "/hooks/custom",
    workflow: "process",
    secret: "generic-secret",
    scheme: "generic",
    header: "X-Signature",
    prefix: "sha256=",
  };
  const endpoint = await parseWebhookConfig(entry);
  assertEquals(endpoint.verifier, {
    scheme: "generic",
    header: "X-Signature",
    prefix: "sha256=",
  });
});

Deno.test("parseExplicitFlags: detects simple flags", () => {
  const flags = parseExplicitFlags(["--port", "9090", "--host", "0.0.0.0"]);
  assertEquals(flags.has("port"), true);
  assertEquals(flags.has("host"), true);
  assertEquals(flags.has("auth-mode"), false);
});

Deno.test("parseExplicitFlags: handles --flag=value form", () => {
  const flags = parseExplicitFlags(["--port=9090"]);
  assertEquals(flags.has("port"), true);
});

Deno.test("parseExplicitFlags: handles --no-flag negation", () => {
  const flags = parseExplicitFlags(["--no-schedule"]);
  assertEquals(flags.has("schedule"), true);
  assertEquals(flags.has("no-schedule"), true);
});

Deno.test("parseExplicitFlags: ignores non-flag args", () => {
  const flags = parseExplicitFlags(["serve", "9090", "-v"]);
  assertEquals(flags.size, 0);
});

Deno.test("mergeServeOptions: CLI flag wins over env var and config file", () => {
  const config: ServeConfigFile = { port: 3000 };
  const cliOptions = { port: 8080 };
  const explicitFlags = new Set(["port"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.port, 8080);
});

Deno.test("mergeServeOptions: env var wins over config file when CLI not explicit", () => {
  const config: ServeConfigFile = {
    tls: { "cert-file": "/from/config.crt" },
  };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_SERVE_CERT_FILE" ? "/from/env.crt" : undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.certFile, "/from/env.crt");
});

Deno.test("mergeServeOptions: an empty SWAMP_OAUTH_CLIENT_ID does not erase the configured client id", () => {
  const envLookup = (name: string) =>
    name === "SWAMP_OAUTH_CLIENT_ID" ? "" : undefined;
  assertEquals(
    mergeServeOptions(
      { auth: { "oauth-client-id": "from-config" } },
      {},
      new Set<string>(),
      envLookup,
    ).oauthClientId,
    "from-config",
  );
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), envLookup).oauthClientId,
    undefined,
  );
});

Deno.test("mergeServeOptions: SWAMP_OAUTH_CLIENT_ID is trimmed, and whitespace alone keeps the configured id", () => {
  const withEnv = (value: string) => (name: string) =>
    name === "SWAMP_OAUTH_CLIENT_ID" ? value : undefined;
  const config: ServeConfigFile = {
    auth: { "oauth-client-id": "from-config" },
  };
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), withEnv("from-env\n"))
      .oauthClientId,
    "from-env",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), withEnv(" \n"))
      .oauthClientId,
    "from-config",
  );
});

Deno.test("mergeServeOptions: keep-oauth-client-in-vault is off by default and read from flag, env and config", () => {
  const none = () => undefined;
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), none).keepOauthClientInVault,
    false,
  );
  assertEquals(
    mergeServeOptions(
      { auth: { "keep-oauth-client-in-vault": true } },
      {},
      new Set<string>(),
      none,
    ).keepOauthClientInVault,
    true,
  );
  assertEquals(
    mergeServeOptions(
      null,
      {},
      new Set<string>(),
      (name) =>
        name === "SWAMP_KEEP_OAUTH_CLIENT_IN_VAULT" ? "true" : undefined,
    ).keepOauthClientInVault,
    true,
  );
  assertEquals(
    mergeServeOptions(
      null,
      { keepOauthClientInVault: true },
      new Set(["keep-oauth-client-in-vault"]),
      none,
    ).keepOauthClientInVault,
    true,
  );
});

Deno.test("mergeServeOptions: SWAMP_OAUTH_CLIENT_ID sits between the flag and the config file", () => {
  const config: ServeConfigFile = {
    auth: { "oauth-client-id": "from-config" },
  };
  const envLookup = (name: string) =>
    name === "SWAMP_OAUTH_CLIENT_ID" ? "from-env" : undefined;

  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), envLookup).oauthClientId,
    "from-env",
  );
  assertEquals(
    mergeServeOptions(
      config,
      { oauthClientId: "from-flag" },
      new Set(["oauth-client-id"]),
      envLookup,
    ).oauthClientId,
    "from-flag",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined)
      .oauthClientId,
    "from-config",
  );
});

Deno.test("mergeServeOptions: config file wins over default when neither CLI nor env var set", () => {
  const config: ServeConfigFile = { port: 3000, host: "0.0.0.0" };
  const cliOptions = { port: 9090, host: "127.0.0.1" };
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.port, 3000);
  assertEquals(merged.host, "0.0.0.0");
});

Deno.test("mergeServeOptions: defaults used when no config and no explicit flags", () => {
  const cliOptions = { port: 9090, host: "127.0.0.1" };
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(null, cliOptions, explicitFlags, envLookup);
  assertEquals(merged.port, 9090);
  assertEquals(merged.host, "127.0.0.1");
  assertEquals(merged.schedule, true);
  assertEquals(merged.trustProxy, false);
  assertEquals(merged.detachRuns, false);
  assertEquals(merged.hotReload, false);
});

Deno.test("mergeServeOptions: auth config arrays converted to comma-separated strings", () => {
  const config: ServeConfigFile = {
    auth: {
      mode: "oauth",
      admins: ["alice", "bob"],
      "allowed-collectives": ["eng", "ops"],
      "allowed-users": ["carol"],
      "restricted-model-types": ["command/shell", "command/exec"],
      "restricted-commands": ["extension.install", "vault.put"],
    },
  };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.authMode, "oauth");
  assertEquals(merged.admins, "alice,bob");
  assertEquals(merged.allowedCollectives, "eng,ops");
  assertEquals(merged.allowedUsers, "carol");
  assertEquals(merged.restrictedModelTypes, "command/shell,command/exec");
  assertEquals(merged.restrictedCommands, "extension.install,vault.put");
});

Deno.test("mergeServeOptions: CLI webhooks replace config webhooks", () => {
  const config: ServeConfigFile = {
    webhooks: [{
      route: "/hooks/config",
      workflow: "config-wf",
      secret: "config-secret",
    }],
  };
  const cliOptions = { webhook: ["/hooks/cli:cli-wf:cli-secret"] };
  const explicitFlags = new Set(["webhook"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.webhook, ["/hooks/cli:cli-wf:cli-secret"]);
  assertEquals(merged.webhookConfigs, undefined);
});

Deno.test("mergeServeOptions: config webhooks passed as raw entries for deferred resolution", () => {
  const config: ServeConfigFile = {
    webhooks: [{
      route: "/hooks/config",
      workflow: "config-wf",
      secret: "config-secret",
    }],
  };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.webhook, undefined);
  assertNotEquals(merged.webhookConfigs, undefined);
  assertEquals(merged.webhookConfigs!.length, 1);
  assertEquals(merged.webhookConfigs![0].route, "/hooks/config");
  assertEquals(merged.webhookConfigs![0].workflow, "config-wf");
});

Deno.test("mergeServeOptions: env var fallback works with no config file (backwards compat)", () => {
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) => {
    if (name === "SWAMP_SERVE_CERT_FILE") return "/env/cert.pem";
    if (name === "SWAMP_SERVE_KEY_FILE") return "/env/key.pem";
    if (name === "SWAMP_WS_IDLE_TIMEOUT") return "60";
    return undefined;
  };

  const merged = mergeServeOptions(null, cliOptions, explicitFlags, envLookup);
  assertEquals(merged.certFile, "/env/cert.pem");
  assertEquals(merged.keyFile, "/env/key.pem");
  assertEquals(merged.wsIdleTimeout, "60");
});

Deno.test("mergeServeOptions: boolean env var handling for verify-on-enroll", () => {
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_VERIFY_ON_ENROLL" ? "true" : undefined;

  const merged = mergeServeOptions(null, cliOptions, explicitFlags, envLookup);
  assertEquals(merged.verifyOnEnroll, true);
});

Deno.test("mergeServeOptions: trusted-hosts config array joined to comma string", () => {
  const config: ServeConfigFile = {
    "trusted-hosts": ["host.docker.internal", "host.minikube.internal"],
  };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(
    merged.trustedHosts,
    "host.docker.internal,host.minikube.internal",
  );
});

Deno.test("mergeServeOptions: grants-file CLI flag wins over config and env", () => {
  const config: ServeConfigFile = { "grants-file": "/from/config.yaml" };
  const cliOptions = { grantsFile: "/from/cli.yaml" };
  const explicitFlags = new Set(["grants-file"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsFile, "/from/cli.yaml");
});

Deno.test("mergeServeOptions: grants-file env var wins over config when CLI not explicit", () => {
  const config: ServeConfigFile = { "grants-file": "/from/config.yaml" };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_GRANTS_FILE" ? "/from/env.yaml" : undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsFile, "/from/env.yaml");
});

Deno.test("mergeServeOptions: grants-file from config when no CLI or env", () => {
  const config: ServeConfigFile = { "grants-file": "/from/config.yaml" };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsFile, "/from/config.yaml");
});

Deno.test("mergeServeOptions: grants-file undefined when not specified anywhere", () => {
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(null, cliOptions, explicitFlags, envLookup);
  assertEquals(merged.grantsFile, undefined);
});

Deno.test("loadServeConfig: grants-file field is parsed", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "grants-file": "/etc/swamp/grants.yaml" });
    const config = loadServeConfig(undefined, dir);
    assertNotEquals(config, null);
    assertEquals(config!["grants-file"], "/etc/swamp/grants.yaml");
  });
});

Deno.test("loadServeConfig: non-string grants-file produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "grants-file": 42 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected string",
    );
  });
});

Deno.test("mergeServeOptions: grants-dir CLI flag wins over config and env", () => {
  const config: ServeConfigFile = { "grants-dir": "/from/config" };
  const cliOptions = { grantsDir: "/from/cli" };
  const explicitFlags = new Set(["grants-dir"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsDir, "/from/cli");
});

Deno.test("mergeServeOptions: grants-dir env var wins over config when CLI not explicit", () => {
  const config: ServeConfigFile = { "grants-dir": "/from/config" };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_GRANTS_DIR" ? "/from/env" : undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsDir, "/from/env");
});

Deno.test("mergeServeOptions: grants-dir from config when no CLI or env", () => {
  const config: ServeConfigFile = { "grants-dir": "/from/config" };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.grantsDir, "/from/config");
});

Deno.test("mergeServeOptions: grants-dir undefined when not specified anywhere", () => {
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(null, cliOptions, explicitFlags, envLookup);
  assertEquals(merged.grantsDir, undefined);
});

Deno.test("loadServeConfig: grants-dir field is parsed", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "grants-dir": "/etc/swamp/grants/" });
    const config = loadServeConfig(undefined, dir);
    assertNotEquals(config, null);
    assertEquals(config!["grants-dir"], "/etc/swamp/grants/");
  });
});

Deno.test("loadServeConfig: non-string grants-dir produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "grants-dir": 42 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected string",
    );
  });
});

Deno.test("mergeServeOptions: max-concurrent-runs from CLI flag", () => {
  const cliOptions = { maxConcurrentRuns: 50 };
  const explicitFlags = new Set(["max-concurrent-runs"]);
  const merged = mergeServeOptions(
    null,
    cliOptions,
    explicitFlags,
    () => undefined,
  );
  assertEquals(merged.maxConcurrentRuns, 50);
});

Deno.test("mergeServeOptions: max-concurrent-runs from env var", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_RUNS" ? "25" : undefined,
  );
  assertEquals(merged.maxConcurrentRuns, 25);
});

Deno.test("mergeServeOptions: max-concurrent-runs from config file", () => {
  const config: ServeConfigFile = { "max-concurrent-runs": 75 };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentRuns, 75);
});

Deno.test("mergeServeOptions: max-concurrent-runs defaults to undefined", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentRuns, undefined);
});

Deno.test("mergeServeOptions: min-workers from flag, env var and config file, unset by default", () => {
  assertEquals(
    mergeServeOptions(
      { "min-workers": 3 },
      { minWorkers: 2 },
      new Set(["min-workers"]),
      (name) => name === "SWAMP_MIN_WORKERS" ? "4" : undefined,
    ).minWorkers,
    2,
  );
  assertEquals(
    mergeServeOptions(
      { "min-workers": 3 },
      {},
      new Set<string>(),
      (name) => name === "SWAMP_MIN_WORKERS" ? "4" : undefined,
    ).minWorkers,
    4,
  );
  assertEquals(
    mergeServeOptions(
      { "min-workers": 3 },
      {},
      new Set<string>(),
      () => undefined,
    ).minWorkers,
    3,
  );
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), () => undefined)
      .minWorkers,
    undefined,
  );
});

Deno.test("mergeServeOptions: max-concurrent-scheduled-runs from CLI flag", () => {
  const merged = mergeServeOptions(
    null,
    { maxConcurrentScheduledRuns: 4 },
    new Set(["max-concurrent-scheduled-runs"]),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentScheduledRuns, 4);
});

Deno.test("mergeServeOptions: max-concurrent-scheduled-runs from env var", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_SCHEDULED_RUNS" ? "3" : undefined,
  );
  assertEquals(merged.maxConcurrentScheduledRuns, 3);
});

Deno.test("mergeServeOptions: max-concurrent-scheduled-runs from config file", () => {
  const config: ServeConfigFile = { "max-concurrent-scheduled-runs": 2 };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentScheduledRuns, 2);
});

Deno.test("mergeServeOptions: max-concurrent-scheduled-runs is independent of max-concurrent-runs", () => {
  const merged = mergeServeOptions(
    { "max-concurrent-runs": 50 },
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_RUNS" ? "25" : undefined,
  );
  assertEquals(merged.maxConcurrentScheduledRuns, undefined);
});

Deno.test("mergeServeOptions: max-concurrent-webhook-runs from CLI flag", () => {
  const merged = mergeServeOptions(
    null,
    { maxConcurrentWebhookRuns: 4 },
    new Set(["max-concurrent-webhook-runs"]),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentWebhookRuns, 4);
});

Deno.test("mergeServeOptions: max-concurrent-webhook-runs from env var", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_WEBHOOK_RUNS" ? "3" : undefined,
  );
  assertEquals(merged.maxConcurrentWebhookRuns, 3);
});

Deno.test("mergeServeOptions: max-concurrent-webhook-runs from config file", () => {
  const config: ServeConfigFile = { "max-concurrent-webhook-runs": 2 };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.maxConcurrentWebhookRuns, 2);
});

Deno.test("mergeServeOptions: max-concurrent-webhook-runs is independent of the other run limits", () => {
  const merged = mergeServeOptions(
    { "max-concurrent-runs": 50, "max-concurrent-scheduled-runs": 4 },
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_RUNS" ? "25" : undefined,
  );
  assertEquals(merged.maxConcurrentWebhookRuns, undefined);
});

Deno.test("mergeServeOptions: max-concurrent-signal-runs from CLI flag, env var or config file", () => {
  assertEquals(
    mergeServeOptions(
      null,
      { maxConcurrentSignalRuns: 4 },
      new Set(["max-concurrent-signal-runs"]),
      () => undefined,
    ).maxConcurrentSignalRuns,
    4,
  );
  assertEquals(
    mergeServeOptions(
      null,
      {},
      new Set<string>(),
      (name) => name === "SWAMP_MAX_CONCURRENT_SIGNAL_RUNS" ? "3" : undefined,
    ).maxConcurrentSignalRuns,
    3,
  );
  assertEquals(
    mergeServeOptions(
      { "max-concurrent-signal-runs": 2 },
      {},
      new Set<string>(),
      () => undefined,
    ).maxConcurrentSignalRuns,
    2,
  );
  assertEquals(
    mergeServeOptions(
      { "max-concurrent-webhook-runs": 5 },
      {},
      new Set<string>(),
      () => undefined,
    ).maxConcurrentSignalRuns,
    undefined,
  );
});

Deno.test("mergeServeOptions: max-runs-per-principal from CLI flag", () => {
  const cliOptions = { maxRunsPerPrincipal: 5 };
  const explicitFlags = new Set(["max-runs-per-principal"]);
  const merged = mergeServeOptions(
    null,
    cliOptions,
    explicitFlags,
    () => undefined,
  );
  assertEquals(merged.maxRunsPerPrincipal, 5);
});

Deno.test("mergeServeOptions: max-run-duration from CLI flag", () => {
  const cliOptions = { maxRunDuration: "1h" };
  const explicitFlags = new Set(["max-run-duration"]);
  const merged = mergeServeOptions(
    null,
    cliOptions,
    explicitFlags,
    () => undefined,
  );
  assertEquals(merged.maxRunDuration, "1h");
});

Deno.test("mergeServeOptions: max-run-duration from config file", () => {
  const config: ServeConfigFile = { "max-run-duration": "30m" };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.maxRunDuration, "30m");
});

const BOOLEAN_ENV_KEYS = [
  "verifyOnEnroll",
  "enableInternalApi",
  "mcp",
  "remoteOnly",
  "reusePort",
  "dashboard",
  "autoResume",
  "restartOnHeapPressure",
  "approveRequiresExplicitGrant",
  "keepOauthClientInVault",
  "signalRequiresExplicitGrant",
  "tagRequiresExplicitGrant",
  "stepsRequireExplicitGrant",
] as const;

const NUMERIC_ENV_KEYS = [
  "maxConcurrentRuns",
  "minWorkers",
  "maxConcurrentScheduledRuns",
  "maxConcurrentWebhookRuns",
  "maxConcurrentSignalRuns",
  "maxRunsPerPrincipal",
] as const;

const AUTH_KEYS: ReadonlySet<string> = new Set([
  "approveRequiresExplicitGrant",
  "keepOauthClientInVault",
  "signalRequiresExplicitGrant",
  "tagRequiresExplicitGrant",
  "stepsRequireExplicitGrant",
]);

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function fileSetting(key: string, value: boolean | number): ServeConfigFile {
  const setting = { [kebab(key)]: value };
  return (AUTH_KEYS.has(key) ? { auth: setting } : setting) as ServeConfigFile;
}

function mergeWithEnv(
  key: string,
  envValue: string | undefined,
  config: ServeConfigFile | null = null,
) {
  return mergeServeOptions(
    config,
    {},
    new Set<string>(),
    (name) => name === SERVE_ENV_MAP[key] ? envValue : undefined,
  );
}

Deno.test("mergeServeOptions: the boolean env vars under test are all of them", () => {
  const defaults = new Map<string, unknown>(
    Object.entries(
      mergeServeOptions(null, {}, new Set<string>(), () => undefined),
    ),
  );
  assertEquals(
    Object.keys(SERVE_ENV_MAP)
      .filter((key) => typeof defaults.get(key) === "boolean").sort(),
    [...BOOLEAN_ENV_KEYS].sort(),
  );
});

Deno.test("mergeServeOptions: every boolean env var takes true, 1, false, 0, no and off in any case", () => {
  for (const key of BOOLEAN_ENV_KEYS) {
    for (const value of ["true", "TRUE", "True", " true ", "1"]) {
      assertEquals(mergeWithEnv(key, value)[key], true, `${key}=${value}`);
    }
    for (const value of ["false", "FALSE", "0", "no", "No", "off", " OFF"]) {
      assertEquals(
        mergeWithEnv(key, value, fileSetting(key, true))[key],
        false,
        `${key}=${value}`,
      );
    }
  }
});

Deno.test("mergeServeOptions: a blank boolean env var leaves the setting to serve.yaml, then the default", () => {
  for (const key of BOOLEAN_ENV_KEYS) {
    for (const value of ["", "   "]) {
      assertEquals(
        mergeWithEnv(key, value, fileSetting(key, true))[key],
        true,
        key,
      );
      assertEquals(mergeWithEnv(key, value)[key], false, key);
    }
  }
});

Deno.test("mergeServeOptions: an unknown boolean env value is refused, naming the variable and not the value", () => {
  for (const key of BOOLEAN_ENV_KEYS) {
    for (const value of ["yes", "on", "2", "s3cret-t0ken"]) {
      for (const config of [null, fileSetting(key, true)]) {
        const error = assertThrows(
          () => mergeWithEnv(key, value, config),
          UserError,
        );
        assertEquals(
          error.message,
          `Invalid ${
            SERVE_ENV_MAP[key]
          } environment variable: expected true or false`,
        );
      }
    }
  }
});

Deno.test("mergeServeOptions: a numeric env var is read, left to serve.yaml when blank, and refused when not a number", () => {
  for (const key of NUMERIC_ENV_KEYS) {
    const config = fileSetting(key, 7);
    assertEquals(mergeWithEnv(key, " 3 ", config)[key], 3, key);
    assertEquals(mergeWithEnv(key, " ", config)[key], 7, key);
    const error = assertThrows(
      () => mergeWithEnv(key, "s3cret-t0ken", config),
      UserError,
    );
    assertEquals(
      error.message,
      `Invalid ${SERVE_ENV_MAP[key]} environment variable: expected a number`,
    );
  }
});

Deno.test("mergeServeOptions: an explicit flag wins over an env value that would be refused", () => {
  for (const key of [...BOOLEAN_ENV_KEYS, ...NUMERIC_ENV_KEYS]) {
    const value = NUMERIC_ENV_KEYS.some((numeric) => numeric === key)
      ? 4
      : true;
    const merged = mergeServeOptions(
      null,
      { [key]: value },
      new Set([kebab(key)]),
      (name) => name === SERVE_ENV_MAP[key] ? "nonsense" : undefined,
    );
    assertEquals(merged[key], value, key);
  }
});

Deno.test("mergeServeOptions: CLI flag zero for max-concurrent-runs passes through", () => {
  const cliOptions = { maxConcurrentRuns: 0 };
  const explicitFlags = new Set(["max-concurrent-runs"]);
  const merged = mergeServeOptions(
    null,
    cliOptions,
    explicitFlags,
    () => undefined,
  );
  assertEquals(merged.maxConcurrentRuns, 0);
});

Deno.test("mergeServeOptions: empty env var for max-concurrent-runs is ignored", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_RUNS" ? "" : undefined,
  );
  assertEquals(merged.maxConcurrentRuns, undefined);
});

Deno.test("mergeServeOptions: whitespace-only env var for max-concurrent-runs is ignored", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_MAX_CONCURRENT_RUNS" ? "   " : undefined,
  );
  assertEquals(merged.maxConcurrentRuns, undefined);
});

Deno.test("mergeServeOptions: hydration-timeout from CLI flag", () => {
  const merged = mergeServeOptions(
    null,
    { hydrationTimeout: "5m" },
    new Set(["hydration-timeout"]),
    () => undefined,
  );
  assertEquals(merged.hydrationTimeout, "5m");
});

Deno.test("mergeServeOptions: hydration-timeout from config file", () => {
  const config: ServeConfigFile = { "hydration-timeout": "10m" };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.hydrationTimeout, "10m");
});

Deno.test("mergeServeOptions: hydration-timeout from env var", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_HYDRATION_TIMEOUT" ? "3m" : undefined,
  );
  assertEquals(merged.hydrationTimeout, "3m");
});

Deno.test("mergeServeOptions: hydration-timeout defaults to undefined", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.hydrationTimeout, undefined);
});

Deno.test("mergeServeOptions: shutdown-drain-timeout CLI flag wins over env and config", () => {
  const config: ServeConfigFile = { "shutdown-drain-timeout": "10m" };
  const merged = mergeServeOptions(
    config,
    { shutdownDrainTimeout: "2m" },
    new Set(["shutdown-drain-timeout"]),
    (name) => name === "SWAMP_SHUTDOWN_DRAIN_TIMEOUT" ? "3m" : undefined,
  );
  assertEquals(merged.shutdownDrainTimeout, "2m");
});

Deno.test("mergeServeOptions: shutdown-drain-timeout env var wins over config file", () => {
  const config: ServeConfigFile = { "shutdown-drain-timeout": "10m" };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    (name) => name === "SWAMP_SHUTDOWN_DRAIN_TIMEOUT" ? "3m" : undefined,
  );
  assertEquals(merged.shutdownDrainTimeout, "3m");
});

Deno.test("mergeServeOptions: shutdown-drain-timeout from config file", () => {
  const config: ServeConfigFile = { "shutdown-drain-timeout": "10m" };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.shutdownDrainTimeout, "10m");
});

Deno.test("mergeServeOptions: shutdown-drain-timeout defaults to undefined", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.shutdownDrainTimeout, undefined);
});

Deno.test("mergeServeOptions: datastore-poll-interval CLI flag wins over env and config", () => {
  const merged = mergeServeOptions(
    { "datastore-poll-interval": "10s" },
    { datastorePollInterval: "2s" },
    new Set(["datastore-poll-interval"]),
    (name) => name === "SWAMP_DATASTORE_POLL_INTERVAL" ? "5s" : undefined,
  );
  assertEquals(merged.datastorePollInterval, "2s");
});

Deno.test("mergeServeOptions: datastore-poll-interval env var wins over config", () => {
  const merged = mergeServeOptions(
    { "datastore-poll-interval": "10s" },
    {},
    new Set<string>(),
    (name) => name === "SWAMP_DATASTORE_POLL_INTERVAL" ? "5s" : undefined,
  );
  assertEquals(merged.datastorePollInterval, "5s");
});

Deno.test("mergeServeOptions: datastore-poll-interval from config", () => {
  const merged = mergeServeOptions(
    { "datastore-poll-interval": "10s" },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.datastorePollInterval, "10s");
});

Deno.test("mergeServeOptions: datastore-poll-interval defaults to undefined", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.datastorePollInterval, undefined);
});

Deno.test("loadServeConfig: datastore-poll-interval is a known key", async () => {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["serve", "config"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
    ],
    reset: true,
  });
  try {
    withTempDir((dir) => {
      writeConfig(dir, { "datastore-poll-interval": "5s" });
      loadServeConfig(undefined, dir);
    });
    const unknownKeyWarnings = captured.filter((r) =>
      r.message.map((p) => String(p)).join("").includes("Unknown key")
    );
    assertEquals(unknownKeyWarnings, []);
  } finally {
    await initializeLogging({ _reset: true });
  }
});

Deno.test("loadServeConfig: a number where a string is expected suggests quoting it (swamp-club#2535)", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "token-gc-grace-period": 0 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      'expected string, got number; quote the value, e.g. "0"',
    );
  });
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "group-refresh-interval": 300 } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      'expected string, got number; quote the value, e.g. "300"',
    );
  });
});

Deno.test("loadServeConfig: a non-number where a string is expected gets no quoting hint", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "token-gc-interval": true });
    const err = assertThrows(() => loadServeConfig(undefined, dir), Error);
    assertEquals(
      err.message.endsWith("expected string, got boolean"),
      true,
    );
  });
});

Deno.test("loadServeConfig: non-string datastore-poll-interval produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "datastore-poll-interval": 30 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected string",
    );
  });
});

for (
  const [key, field, envVar] of [
    ["token-gc-interval", "tokenGcInterval", "SWAMP_TOKEN_GC_INTERVAL"],
    [
      "continuation-sweep-interval",
      "continuationSweepInterval",
      "SWAMP_CONTINUATION_SWEEP_INTERVAL",
    ],
    [
      "max-signal-wait-timeout",
      "maxSignalWaitTimeout",
      "SWAMP_MAX_SIGNAL_WAIT_TIMEOUT",
    ],
    [
      "token-gc-grace-period",
      "tokenGcGracePeriod",
      "SWAMP_TOKEN_GC_GRACE_PERIOD",
    ],
  ] as const
) {
  Deno.test(`mergeServeOptions: ${key} CLI flag wins over env and config`, () => {
    const merged = mergeServeOptions(
      { [key]: "10s" },
      { [field]: "2s" },
      new Set([key]),
      (name) => name === envVar ? "5s" : undefined,
    );
    assertEquals(merged[field], "2s");
  });

  Deno.test(`mergeServeOptions: ${key} env var wins over config`, () => {
    const merged = mergeServeOptions(
      { [key]: "10s" },
      {},
      new Set<string>(),
      (name) => name === envVar ? "5s" : undefined,
    );
    assertEquals(merged[field], "5s");
  });

  Deno.test(`mergeServeOptions: ${key} from config`, () => {
    const merged = mergeServeOptions(
      { [key]: "10s" },
      {},
      new Set<string>(),
      () => undefined,
    );
    assertEquals(merged[field], "10s");
  });

  Deno.test(`mergeServeOptions: ${key} defaults to undefined`, () => {
    const merged = mergeServeOptions(
      null,
      {},
      new Set<string>(),
      () => undefined,
    );
    assertEquals(merged[field], undefined);
  });

  Deno.test(`loadServeConfig: ${key} is a known key`, async () => {
    const captured: LogRecord[] = [];
    await configure({
      sinks: { capture: (record: LogRecord) => captured.push(record) },
      loggers: [
        {
          category: ["serve", "config"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
      ],
      reset: true,
    });
    try {
      withTempDir((dir) => {
        writeConfig(dir, { [key]: "5s" });
        loadServeConfig(undefined, dir);
      });
      const unknownKeyWarnings = captured.filter((r) =>
        r.message.map((p) => String(p)).join("").includes("Unknown key")
      );
      assertEquals(unknownKeyWarnings, []);
    } finally {
      await initializeLogging({ _reset: true });
    }
  });

  Deno.test(`loadServeConfig: non-string ${key} produces error`, () => {
    withTempDir((dir) => {
      writeConfig(dir, { [key]: 30 });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "expected string",
      );
    });
  });
}

Deno.test("loadServeConfig: parses valid triggers section", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "scan-cves": { schedule: "0 3 * * *" },
        "@swamp/cve/researcher/scan": {
          schedule: "0 12 * * 1",
          inputs: { channel: "#security" },
        },
      },
    });
    const config = loadServeConfig(undefined, dir)!;
    assertEquals(Object.keys(config.triggers!).length, 2);
    assertEquals(config.triggers!["scan-cves"].schedule, "0 3 * * *");
    assertEquals(
      config.triggers!["@swamp/cve/researcher/scan"].inputs?.channel,
      "#security",
    );
  });
});

Deno.test("loadServeConfig: rejects triggers with invalid cron expression", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "my-workflow": { schedule: "not-a-cron" },
      },
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "invalid cron expression",
    );
  });
});

Deno.test("loadServeConfig: rejects trigger override that is not an object", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "my-workflow": "0 3 * * *",
      },
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected object",
    );
  });
});

Deno.test("loadServeConfig: rejects trigger override with neither schedule nor inputs", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "my-workflow": {},
      },
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "must specify at least",
    );
  });
});

Deno.test("loadServeConfig: rejects triggers that is an array", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: [{ schedule: "0 3 * * *" }],
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "expected mapping",
    );
  });
});

Deno.test("loadServeConfig: accepts trigger override with inputs only", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "my-workflow": { inputs: { count: 5 } },
      },
    });
    const config = loadServeConfig(undefined, dir)!;
    assertEquals(config.triggers!["my-workflow"].inputs, { count: 5 });
    assertEquals(config.triggers!["my-workflow"].schedule, undefined);
  });
});

Deno.test("loadServeConfig: rejects a trigger override with catchUp but no schedule", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      triggers: {
        "my-workflow": { catchUp: { policy: "latest", maxDelay: "6h" } },
      },
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "catchUp requires 'schedule' in the same override",
    );
  });
});

Deno.test("validateTriggerOverrideEntry: catchUp needs a schedule beside it, inputs alone are not enough", () => {
  for (
    const entry of [{ catchUp: { policy: "none" } }, {
      inputs: { count: 5 },
      catchUp: { policy: "latest", maxDelay: "6h" },
    }]
  ) {
    assertThrows(
      () =>
        validateTriggerOverrideEntry(
          entry,
          "/repo/.swamp/serve.yaml",
          "my-workflow",
        ),
      Error,
      "catchUp requires 'schedule' in the same override",
    );
  }
  validateTriggerOverrideEntry(
    { schedule: "0 9 1 * *", catchUp: { policy: "latest", maxDelay: "6h" } },
    "/repo/.swamp/serve.yaml",
    "my-workflow",
  );
});

Deno.test("validateTriggerOverrideEntry: timezone needs a schedule beside it and an IANA name", () => {
  const path = "/repo/.swamp/serve.yaml";
  assertThrows(
    () =>
      validateTriggerOverrideEntry(
        { inputs: { count: 5 }, timezone: "Europe/Berlin" },
        path,
        "my-workflow",
      ),
    Error,
    "timezone requires 'schedule' in the same override",
  );
  for (const timezone of ["+02:00", "Nowhere/Land", 7]) {
    assertThrows(
      () =>
        validateTriggerOverrideEntry(
          { schedule: "0 7 * * *", timezone },
          path,
          "my-workflow",
        ),
      Error,
      "timezone must be an IANA time zone name",
    );
  }
  validateTriggerOverrideEntry(
    { schedule: "0 7 * * *", timezone: "Europe/Berlin" },
    path,
    "my-workflow",
    "reject",
  );
});

Deno.test("validateTriggerOverrideEntry: an invalid catchUp names catchUp in the error", () => {
  const cases: [unknown, string][] = [
    [
      { policy: "latest" },
      "catchUp.maxDelay: policy 'latest' requires maxDelay",
    ],
    [{ policy: "latest", maxDelay: "32d" }, "catchUp.maxDelay"],
    [{ policy: "sometimes" }, "catchUp.policy"],
    [{ policy: "none", extra: 1 }, "catchUp"],
    ["latest", "catchUp"],
  ];
  for (const [catchUp, expected] of cases) {
    assertThrows(
      () =>
        validateTriggerOverrideEntry(
          { schedule: "0 9 1 * *", catchUp },
          "/repo/.swamp/serve.yaml",
          "my-workflow",
        ),
      Error,
      expected,
    );
  }
});

Deno.test("validateTriggerOverrideEntry: catchUp is a known key and does not warn", async () => {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["serve", "config"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
    ],
    reset: true,
  });
  const unknownKeyWarnings = () =>
    captured.filter((r) =>
      r.message.map((p) => String(p)).join("").includes("Unknown key")
    );
  try {
    validateTriggerOverrideEntry(
      { schedule: "0 9 1 * *", catchUp: { policy: "none" } },
      "/repo/.swamp/serve.yaml",
      "my-workflow",
    );
    assertEquals(unknownKeyWarnings(), []);

    validateTriggerOverrideEntry(
      { schedule: "0 9 1 * *", catchup: { policy: "none" } },
      "/repo/.swamp/serve.yaml",
      "my-workflow",
    );
    assertEquals(unknownKeyWarnings().length, 1);
  } finally {
    await initializeLogging({ _reset: true });
  }
});

Deno.test("mergeServeOptions: triggerOverrides from config", () => {
  const triggers: Record<string, TriggerOverrideEntry> = {
    "scan-cves": { schedule: "0 3 * * *" },
  };
  const config: ServeConfigFile = { triggers };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.triggerOverrides, triggers);
});

Deno.test("mergeServeOptions: triggerOverrides undefined when not configured", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.triggerOverrides, undefined);
});

Deno.test("mergeServeOptions: triggerOverrides undefined when empty", () => {
  const config: ServeConfigFile = { triggers: {} };
  const merged = mergeServeOptions(
    config,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.triggerOverrides, undefined);
});

Deno.test("writeServeConfigFile: creates file when it does not exist", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeServeConfigFile(dir, {
      triggers: { "my-workflow": { schedule: "0 3 * * *" } },
    });
    const result = await readServeConfigFile(dir);
    assertEquals(result?.triggers?.["my-workflow"]?.schedule, "0 3 * * *");
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("readServeConfigFile/writeServeConfigFile: an explicit config path is used instead of .swamp/serve.yaml", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const configPath = join(dir, "cfg", "serve.yaml");
    await writeServeConfigFile(dir, {
      triggers: { "my-workflow": { schedule: "0 3 * * *" } },
    }, configPath);
    const result = await readServeConfigFile(dir, configPath);
    assertEquals(result?.triggers?.["my-workflow"]?.schedule, "0 3 * * *");
    assertEquals(await readServeConfigFile(dir), null);
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test({
  name:
    "writeServeConfigFile: writes through a symlinked config path and keeps the symlink",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const target = join(dir, "managed", "serve.yaml");
      await Deno.mkdir(join(dir, "managed"));
      await Deno.writeTextFile(target, "port: 9090\n");
      const link = join(dir, "serve.yaml");
      await Deno.symlink(target, link, { type: "file" });

      await writeServeConfigFile(dir, {
        port: 9090,
        triggers: { "my-workflow": { schedule: "0 3 * * *" } },
      }, link);

      assertEquals((await Deno.lstat(link)).isSymlink, true);
      assertStringIncludes(await Deno.readTextFile(target), "0 3 * * *");
    } finally {
      try {
        await Deno.remove(dir, { recursive: true });
      } catch { /* Windows EBUSY */ }
    }
  },
});

Deno.test({
  name:
    "writeServeConfigFile: the default path does not write through a symlinked .swamp/serve.yaml",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const outside = join(dir, "outside.yaml");
      await Deno.writeTextFile(outside, "port: 9090\n");
      const repoDir = join(dir, "repo");
      await Deno.mkdir(join(repoDir, ".swamp"), { recursive: true });
      await Deno.symlink(outside, join(repoDir, ".swamp", "serve.yaml"), {
        type: "file",
      });

      await writeServeConfigFile(repoDir, {
        triggers: { "my-workflow": { schedule: "0 3 * * *" } },
      });

      assertEquals(await Deno.readTextFile(outside), "port: 9090\n");
    } finally {
      try {
        await Deno.remove(dir, { recursive: true });
      } catch { /* Windows EBUSY */ }
    }
  },
});

Deno.test({
  name: "writeServeConfigFile: an existing file keeps its permission bits",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      const configPath = join(dir, "serve.yaml");
      await Deno.writeTextFile(configPath, "port: 9090\n");
      await Deno.chmod(configPath, 0o600);

      await writeServeConfigFile(dir, {
        port: 9090,
        triggers: { "my-workflow": { schedule: "0 3 * * *" } },
      }, configPath);

      assertEquals((await Deno.stat(configPath)).mode! & 0o777, 0o600);
    } finally {
      try {
        await Deno.remove(dir, { recursive: true });
      } catch { /* Windows EBUSY */ }
    }
  },
});

Deno.test("writeServeConfigFile: preserves other config sections", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeServeConfigFile(dir, {
      port: 9090,
      host: "0.0.0.0",
      triggers: { "scan-cves": { schedule: "0 3 * * *" } },
    });
    const result = await readServeConfigFile(dir);
    assertEquals(result?.port, 9090);
    assertEquals(result?.host, "0.0.0.0");
    assertEquals(result?.triggers?.["scan-cves"]?.schedule, "0 3 * * *");
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("writeServeConfigFile: replace semantics for trigger entries", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeServeConfigFile(dir, {
      triggers: {
        "my-workflow": { schedule: "0 3 * * *", inputs: { channel: "#ops" } },
      },
    });

    const config = await readServeConfigFile(dir);
    config!.triggers!["my-workflow"] = { schedule: "0 6 * * *" };
    await writeServeConfigFile(dir, config!);

    const result = await readServeConfigFile(dir);
    assertEquals(result?.triggers?.["my-workflow"]?.schedule, "0 6 * * *");
    assertEquals(result?.triggers?.["my-workflow"]?.inputs, undefined);
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("mergeServeOptions: remote-only defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.remoteOnly, false);
});

Deno.test("mergeServeOptions: remote-only CLI flag wins over config and env", () => {
  const config: ServeConfigFile = { "remote-only": false };
  const cliOptions = { remoteOnly: true };
  const explicitFlags = new Set(["remote-only"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.remoteOnly, true);
});

Deno.test("mergeServeOptions: remote-only env var wins over config when CLI not explicit", () => {
  const config: ServeConfigFile = { "remote-only": false };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_REMOTE_ONLY" ? "true" : undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.remoteOnly, true);
});

Deno.test("mergeServeOptions: remote-only from config when no CLI or env", () => {
  const config: ServeConfigFile = { "remote-only": true };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.remoteOnly, true);
});

Deno.test("loadServeConfig: non-boolean remote-only produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "remote-only": "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid remote-only",
    );
  });
});

Deno.test("loadServeConfig: boolean remote-only is accepted", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "remote-only": true });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.["remote-only"], true);
  });
});

Deno.test("mergeServeOptions: reuse-port defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.reusePort, false);
});

Deno.test("mergeServeOptions: reuse-port CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { "reuse-port": false },
    { reusePort: true },
    new Set(["reuse-port"]),
    (name: string) => name === "SWAMP_REUSE_PORT" ? "false" : undefined,
  );
  assertEquals(merged.reusePort, true);
});

Deno.test("mergeServeOptions: reuse-port env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { "reuse-port": false },
    {},
    new Set<string>(),
    (name: string) => name === "SWAMP_REUSE_PORT" ? "true" : undefined,
  );
  assertEquals(merged.reusePort, true);
});

Deno.test("mergeServeOptions: reuse-port from config when no CLI or env", () => {
  const merged = mergeServeOptions(
    { "reuse-port": true },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.reusePort, true);
});

Deno.test("loadServeConfig: non-boolean reuse-port produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "reuse-port": "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid reuse-port",
    );
  });
});

Deno.test("mergeServeOptions: shutdown-listener-grace CLI flag wins over env and config", () => {
  const merged = mergeServeOptions(
    { "shutdown-listener-grace": "20s" },
    { shutdownListenerGrace: "2s" },
    new Set(["shutdown-listener-grace"]),
    (name: string) =>
      name === "SWAMP_SHUTDOWN_LISTENER_GRACE" ? "10s" : undefined,
  );
  assertEquals(merged.shutdownListenerGrace, "2s");
});

Deno.test("mergeServeOptions: shutdown-listener-grace env var wins over config", () => {
  const merged = mergeServeOptions(
    { "shutdown-listener-grace": "20s" },
    {},
    new Set<string>(),
    (name: string) =>
      name === "SWAMP_SHUTDOWN_LISTENER_GRACE" ? "10s" : undefined,
  );
  assertEquals(merged.shutdownListenerGrace, "10s");
});

Deno.test("mergeServeOptions: shutdown-listener-grace from config, unset by default", () => {
  const fromConfig = mergeServeOptions(
    { "shutdown-listener-grace": "20s" },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(fromConfig.shutdownListenerGrace, "20s");
  const unset = mergeServeOptions(null, {}, new Set<string>(), () => undefined);
  assertEquals(unset.shutdownListenerGrace, undefined);
});

Deno.test("loadServeConfig: non-string shutdown-listener-grace produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "shutdown-listener-grace": 5 });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "shutdown-listener-grace",
    );
  });
});

Deno.test("mergeServeOptions: auto-resume defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.autoResume, false);
});

Deno.test("mergeServeOptions: auto-resume CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { "auto-resume": false },
    { autoResume: true },
    new Set(["auto-resume"]),
    (name: string) => name === "SWAMP_AUTO_RESUME" ? "false" : undefined,
  );
  assertEquals(merged.autoResume, true);
});

Deno.test("mergeServeOptions: auto-resume env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { "auto-resume": false },
    {},
    new Set<string>(),
    (name: string) => name === "SWAMP_AUTO_RESUME" ? "true" : undefined,
  );
  assertEquals(merged.autoResume, true);
});

Deno.test("mergeServeOptions: auto-resume from config when no CLI or env", () => {
  const merged = mergeServeOptions(
    { "auto-resume": true },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.autoResume, true);
});

Deno.test("mergeServeOptions: restart-on-heap-pressure is off unless a flag, env var or serve.yaml sets it", () => {
  const none = () => undefined;
  const env = (value: string) => (name: string) =>
    name === "SWAMP_RESTART_ON_HEAP_PRESSURE" ? value : undefined;
  const file = { "restart-on-heap-pressure": true };
  const merge = (...args: Parameters<typeof mergeServeOptions>) =>
    mergeServeOptions(...args).restartOnHeapPressure;
  assertEquals(merge(null, {}, new Set(), none), false);
  assertEquals(merge(file, {}, new Set(), none), true);
  assertEquals(merge(null, {}, new Set(), env("true")), true);
  assertEquals(merge(file, {}, new Set(), env("false")), false);
  assertEquals(
    merge(
      null,
      { restartOnHeapPressure: true },
      new Set(["restart-on-heap-pressure"]),
      env("false"),
    ),
    true,
  );
});

Deno.test("loadServeConfig: non-boolean restart-on-heap-pressure produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "restart-on-heap-pressure": "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid restart-on-heap-pressure",
    );
  });
});

Deno.test("mergeServeOptions: mcp defaults to off", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.mcp, false);
});

Deno.test("mergeServeOptions: mcp turns on from the CLI flag, SWAMP_MCP or serve.yaml", () => {
  assertEquals(
    mergeServeOptions(null, { mcp: true }, new Set(["mcp"]), () => undefined)
      .mcp,
    true,
  );
  assertEquals(
    mergeServeOptions(
      null,
      {},
      new Set<string>(),
      (name: string) => name === "SWAMP_MCP" ? "true" : undefined,
    ).mcp,
    true,
  );
  assertEquals(
    mergeServeOptions({ mcp: true }, {}, new Set<string>(), () => undefined)
      .mcp,
    true,
  );
});

Deno.test("loadServeConfig: non-boolean mcp produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { mcp: "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid mcp",
    );
  });
});

Deno.test("loadServeConfig: non-boolean auto-resume produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "auto-resume": "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auto-resume",
    );
  });
});

Deno.test("mergeServeOptions: approve-requires-explicit-grant defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.approveRequiresExplicitGrant, false);
});

Deno.test("mergeServeOptions: approve-requires-explicit-grant CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { auth: { "approve-requires-explicit-grant": false } },
    { approveRequiresExplicitGrant: true },
    new Set(["approve-requires-explicit-grant"]),
    (name: string) =>
      name === "SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT" ? "false" : undefined,
  );
  assertEquals(merged.approveRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: approve-requires-explicit-grant env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { auth: { "approve-requires-explicit-grant": false } },
    {},
    new Set<string>(),
    (name: string) =>
      name === "SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT" ? "true" : undefined,
  );
  assertEquals(merged.approveRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: approve-requires-explicit-grant from auth config when no CLI or env", () => {
  const merged = mergeServeOptions(
    { auth: { "approve-requires-explicit-grant": true } },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.approveRequiresExplicitGrant, true);
});

Deno.test("loadServeConfig: reads auth.approve-requires-explicit-grant", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "approve-requires-explicit-grant": true } });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.auth?.["approve-requires-explicit-grant"], true);
  });
});

Deno.test("loadServeConfig: non-boolean auth.approve-requires-explicit-grant produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "approve-requires-explicit-grant": "false" } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auth.approve-requires-explicit-grant",
    );
  });
});

Deno.test("mergeServeOptions: signal-requires-explicit-grant defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.signalRequiresExplicitGrant, false);
});

Deno.test("mergeServeOptions: signal-requires-explicit-grant CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { auth: { "signal-requires-explicit-grant": false } },
    { signalRequiresExplicitGrant: true },
    new Set(["signal-requires-explicit-grant"]),
    (name: string) =>
      name === "SWAMP_SIGNAL_REQUIRES_EXPLICIT_GRANT" ? "false" : undefined,
  );
  assertEquals(merged.signalRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: signal-requires-explicit-grant env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { auth: { "signal-requires-explicit-grant": false } },
    {},
    new Set<string>(),
    (name: string) =>
      name === "SWAMP_SIGNAL_REQUIRES_EXPLICIT_GRANT" ? "true" : undefined,
  );
  assertEquals(merged.signalRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: signal-requires-explicit-grant from auth config when no CLI or env", () => {
  const merged = mergeServeOptions(
    { auth: { "signal-requires-explicit-grant": true } },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.signalRequiresExplicitGrant, true);
});

Deno.test("loadServeConfig: reads auth.signal-requires-explicit-grant", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "signal-requires-explicit-grant": true } });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.auth?.["signal-requires-explicit-grant"], true);
  });
});

Deno.test("loadServeConfig: non-boolean auth.signal-requires-explicit-grant produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "signal-requires-explicit-grant": "false" } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auth.signal-requires-explicit-grant",
    );
  });
});

Deno.test("mergeServeOptions: tag-requires-explicit-grant defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.tagRequiresExplicitGrant, false);
});

Deno.test("mergeServeOptions: tag-requires-explicit-grant CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { auth: { "tag-requires-explicit-grant": false } },
    { tagRequiresExplicitGrant: true },
    new Set(["tag-requires-explicit-grant"]),
    (name: string) =>
      name === "SWAMP_TAG_REQUIRES_EXPLICIT_GRANT" ? "false" : undefined,
  );
  assertEquals(merged.tagRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: tag-requires-explicit-grant env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { auth: { "tag-requires-explicit-grant": false } },
    {},
    new Set<string>(),
    (name: string) =>
      name === "SWAMP_TAG_REQUIRES_EXPLICIT_GRANT" ? "true" : undefined,
  );
  assertEquals(merged.tagRequiresExplicitGrant, true);
});

Deno.test("mergeServeOptions: tag-requires-explicit-grant from auth config when no CLI or env", () => {
  const merged = mergeServeOptions(
    { auth: { "tag-requires-explicit-grant": true } },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.tagRequiresExplicitGrant, true);
});

Deno.test("loadServeConfig: reads auth.tag-requires-explicit-grant", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "tag-requires-explicit-grant": true } });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.auth?.["tag-requires-explicit-grant"], true);
  });
});

Deno.test("loadServeConfig: non-boolean auth.tag-requires-explicit-grant produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "tag-requires-explicit-grant": "false" } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auth.tag-requires-explicit-grant",
    );
  });
});

Deno.test("mergeServeOptions: dashboard defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.dashboard, false);
});

Deno.test("mergeServeOptions: dashboard CLI flag wins over config and env", () => {
  const config: ServeConfigFile = { dashboard: false };
  const cliOptions = { dashboard: true };
  const explicitFlags = new Set(["dashboard"]);
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.dashboard, true);
});

Deno.test("mergeServeOptions: dashboard env var wins over config when CLI not explicit", () => {
  const config: ServeConfigFile = { dashboard: false };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = (name: string) =>
    name === "SWAMP_DASHBOARD" ? "true" : undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.dashboard, true);
});

Deno.test("mergeServeOptions: dashboard from config when no CLI or env", () => {
  const config: ServeConfigFile = { dashboard: true };
  const cliOptions = {};
  const explicitFlags = new Set<string>();
  const envLookup = () => undefined;

  const merged = mergeServeOptions(
    config,
    cliOptions,
    explicitFlags,
    envLookup,
  );
  assertEquals(merged.dashboard, true);
});

Deno.test("parseAuditConfig: returns null when no audit block", () => {
  assertEquals(parseAuditConfig(null), null);
  assertEquals(parseAuditConfig({}), null);
  assertEquals(parseAuditConfig({ audit: {} }), null);
  assertEquals(parseAuditConfig({ audit: { stores: [] } }), null);
});

Deno.test("parseAuditConfig: parses minimal config with defaults", () => {
  const result = parseAuditConfig({
    audit: { stores: [{ target: "default" }] },
  });
  assertEquals(result?.stores, [{ target: "default" }]);
  assertEquals(result?.batchSize, 100);
  assertEquals(result?.flushIntervalMs, 5_000);
});

Deno.test("parseAuditConfig: parses custom batch-size and flush-interval", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "default" }],
      "batch-size": 50,
      "flush-interval": "10s",
    },
  });
  assertEquals(result?.batchSize, 50);
  assertEquals(result?.flushIntervalMs, 10_000);
});

Deno.test("parseAuditConfig: parses ms and m flush-interval", () => {
  assertEquals(
    parseAuditConfig({
      audit: { stores: [{ target: "a" }], "flush-interval": "500ms" },
    })?.flushIntervalMs,
    500,
  );
  assertEquals(
    parseAuditConfig({
      audit: { stores: [{ target: "a" }], "flush-interval": "2m" },
    })?.flushIntervalMs,
    120_000,
  );
});

Deno.test("loadServeConfig: rejects invalid audit.stores type", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({ audit: { stores: "not-an-array" } }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "audit.stores",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid audit.flush-interval format", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          "flush-interval": "5seconds",
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "flush-interval",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects audit store without target", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({ audit: { stores: [{}] } }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "target is required",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects audit.batch-size of zero", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          "batch-size": 0,
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "batch-size",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects negative audit.batch-size", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          "batch-size": -5,
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "batch-size",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects non-numeric audit.batch-size", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          "batch-size": "fifty",
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "batch-size",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects non-object audit block", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({ audit: "enabled" }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "audit",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("parseAuditConfig: returns Phase 2 defaults", () => {
  const result = parseAuditConfig({
    audit: { stores: [{ target: "default" }] },
  });
  assertEquals(result?.failOpen, true);
  assertEquals(result?.walDir, ".swamp/audit-wal");
  assertEquals(result?.walMaxBytes, 100 * 1024 * 1024);
  assertEquals(result?.policyDefaultLevel, "metadata");
  assertEquals(result?.policyRules, []);
});

Deno.test("parseAuditConfig: parses fail-open false", () => {
  const result = parseAuditConfig({
    audit: { stores: [{ target: "a" }], "fail-open": false },
  });
  assertEquals(result?.failOpen, false);
});

Deno.test("parseAuditConfig: parses wal config", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a" }],
      wal: { directory: "custom/wal", "max-size": "50MB" },
    },
  });
  assertEquals(result?.walDir, "custom/wal");
  assertEquals(result?.walMaxBytes, 50 * 1024 * 1024);
});

Deno.test("parseAuditConfig: parses wal max-size KB", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a" }],
      wal: { "max-size": "512KB" },
    },
  });
  assertEquals(result?.walMaxBytes, 512 * 1024);
});

Deno.test("parseAuditConfig: parses wal max-size GB", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a" }],
      wal: { "max-size": "1GB" },
    },
  });
  assertEquals(result?.walMaxBytes, 1024 * 1024 * 1024);
});

Deno.test("parseAuditConfig: parses wal max-size case-insensitive", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a" }],
      wal: { "max-size": "100mb" },
    },
  });
  assertEquals(result?.walMaxBytes, 100 * 1024 * 1024);
});

Deno.test("parseAuditConfig: parses policy config", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a" }],
      policy: {
        "default-level": "requestResponse",
        rules: [
          { category: "secrets", level: "requestResponse" },
          { tier: "management", level: "none" },
          { action: "vault.get", level: "request" },
        ],
      },
    },
  });
  assertEquals(result?.policyDefaultLevel, "requestResponse");
  assertEquals(result?.policyRules.length, 3);
  assertEquals(result?.policyRules[0], {
    category: "secrets",
    level: "requestResponse",
  });
  assertEquals(result?.policyRules[1], {
    tier: "management",
    level: "none",
  });
});

Deno.test("parseAuditConfig: parses store retention", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "a", retention: { days: 90 } }],
    },
  });
  const store = result?.stores[0] as { retention?: { days: number } };
  assertEquals(store?.retention?.days, 90);
});

Deno.test("loadServeConfig: rejects non-boolean fail-open", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: { stores: [{ target: "default" }], "fail-open": "yes" },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "fail-open",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid policy default-level", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          policy: { "default-level": "verbose" },
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "default-level",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid policy rule level", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          policy: { rules: [{ level: "invalid" }] },
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "level",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid policy rule tier", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          policy: { rules: [{ level: "metadata", tier: "invalid" }] },
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "tier",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid wal max-size format", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          wal: { "max-size": "100bytes" },
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "max-size",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects non-integer retention days", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default", retention: { days: 0 } }],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "retention.days",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects non-string wal directory", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          wal: { directory: 123 },
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "directory",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("readServeConfigFile: returns null when file does not exist", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const result = await readServeConfigFile(dir);
    assertEquals(result, null);
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("parseAuditConfig: parses valid alert rules", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "default" }],
      alerts: [
        {
          name: "brute-force",
          description: "Multiple denied auth attempts",
          match: { category: "auth", outcome: "denied" },
          threshold: { count: 5, "window-seconds": 60 },
          action: { type: "log" },
        },
      ],
    },
  });
  assertEquals(result?.alerts.length, 1);
  assertEquals(result?.alerts[0].name, "brute-force");
  assertEquals(result?.alerts[0].threshold.count, 5);
  assertEquals(result?.alerts[0].threshold["window-seconds"], 60);
  assertEquals(result?.alerts[0].action.type, "log");
});

Deno.test("parseAuditConfig: parses webhook alert action with url", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "default" }],
      alerts: [
        {
          name: "secret-spike",
          match: { category: "secrets" },
          threshold: { count: 10, "window-seconds": 300 },
          action: {
            type: "webhook",
            url: "https://pagerduty.example.com/alert",
          },
        },
      ],
    },
  });
  assertEquals(result?.alerts[0].action.type, "webhook");
  assertEquals(
    result?.alerts[0].action.url,
    "https://pagerduty.example.com/alert",
  );
});

Deno.test("parseAuditConfig: empty alerts array parses to empty", () => {
  const result = parseAuditConfig({
    audit: {
      stores: [{ target: "default" }],
      alerts: [],
    },
  });
  assertEquals(result?.alerts.length, 0);
});

Deno.test("parseAuditConfig: no alerts key defaults to empty", () => {
  const result = parseAuditConfig({
    audit: { stores: [{ target: "default" }] },
  });
  assertEquals(result?.alerts.length, 0);
});

Deno.test("loadServeConfig: rejects alert rule without name", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              match: { category: "auth" },
              threshold: { count: 5, "window-seconds": 60 },
              action: { type: "log" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "name",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects alert rule with invalid threshold count", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              name: "bad-threshold",
              match: { category: "auth" },
              threshold: { count: 0, "window-seconds": 60 },
              action: { type: "log" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "threshold.count",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects alert without window-seconds", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              name: "no-window",
              match: { category: "auth" },
              threshold: { count: 5 },
              action: { type: "log" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "window-seconds",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects webhook alert action without url", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              name: "no-url",
              match: { category: "auth" },
              threshold: { count: 5, "window-seconds": 60 },
              action: { type: "webhook" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "url",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects alert webhook with invalid URL", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              name: "bad-url",
              match: { category: "auth" },
              threshold: { count: 5, "window-seconds": 60 },
              action: { type: "webhook", url: "not-a-url" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "is not a valid URL",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("loadServeConfig: rejects invalid alert action type", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const path = join(dir, ".swamp", "serve.yaml");
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    Deno.writeTextFileSync(
      path,
      stringifyYaml({
        audit: {
          stores: [{ target: "default" }],
          alerts: [
            {
              name: "bad-action",
              match: { category: "auth" },
              threshold: { count: 5, "window-seconds": 60 },
              action: { type: "email" },
            },
          ],
        },
      }),
    );
    assertThrows(
      () => loadServeConfig(path, dir),
      Error,
      "action.type",
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch { /* Windows EBUSY */ }
  }
});

Deno.test("parseWebhookConfig: lowercases an extension scheme and passes config through", async () => {
  const endpoint = await parseWebhookConfig({
    route: "/hooks/tg",
    workflow: "bot",
    secret: "tok",
    scheme: "@Swamp/Telegram",
    config: { mode: "strict" },
  });
  assertEquals(endpoint.verifier, {
    scheme: "@swamp/telegram",
    config: { mode: "strict" },
  });
});

Deno.test("parseTokenSecretsKeyConfig: returns the vault and key from a token-secrets block", () => {
  withTempDir((dir) => {
    const path = writeConfig(dir, {
      "token-secrets": { vault: "prod-secrets", key: "swamp-token-key" },
    });
    assertEquals(
      parseTokenSecretsKeyConfig(loadServeConfig(undefined, dir), path),
      { vault: "prod-secrets", key: "swamp-token-key" },
    );
  });
});

Deno.test("parseTokenSecretsKeyConfig: undefined without a block or config file", () => {
  assertEquals(parseTokenSecretsKeyConfig(null, "serve.yaml"), undefined);
  assertEquals(
    parseTokenSecretsKeyConfig({ port: 1 }, "serve.yaml"),
    undefined,
  );
});

Deno.test("loadServeConfig: token-secrets requires both vault and key", () => {
  for (const block of [{ vault: "prod-secrets" }, { key: "k" }, "vault"]) {
    withTempDir((dir) => {
      writeConfig(dir, { "token-secrets": block });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "Invalid token-secrets",
      );
    });
  }
});

Deno.test("loadServeConfig: token-secrets values with surrounding whitespace are rejected", () => {
  for (
    const block of [
      { vault: " _token-secrets", key: "k" },
      { vault: "prod-secrets", key: "k " },
    ]
  ) {
    withTempDir((dir) => {
      writeConfig(dir, { "token-secrets": block });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "without surrounding whitespace",
      );
    });
  }
});

Deno.test("loadServeConfig: token-secrets cannot name _token-secrets as its vault", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      "token-secrets": { vault: "_token-secrets", key: "k" },
    });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "the vault it encrypts",
    );
  });
});

Deno.test("loadServeConfig: token-secrets is a known key and warns about unknown fields inside it", async () => {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["serve", "config"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
    ],
    reset: true,
  });
  try {
    withTempDir((dir) => {
      writeConfig(dir, {
        "token-secrets": { vault: "prod-secrets", key: "k", rotate: true },
      });
      loadServeConfig(undefined, dir);
    });
    const unknownKeys = captured
      .filter((r) =>
        r.message.map((p) => String(p)).join("").includes("Unknown key")
      )
      .map((r) => r.properties.key);
    assertEquals(unknownKeys, ["token-secrets.rotate"]);
  } finally {
    await initializeLogging({ _reset: true });
  }
});

async function auditSinkFilterWarnings(
  sink: Record<string, unknown>,
): Promise<{ entry: unknown; problem: unknown }[]> {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["serve", "config"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
    ],
    reset: true,
  });
  try {
    withTempDir((dir) => {
      writeConfig(dir, {
        audit: {
          sinks: [
            { type: "syslog", host: "collector", port: 514 },
            sink,
          ],
        },
      });
      assertExists(loadServeConfig(undefined, dir));
    });
    return captured
      .filter((r) => r.properties.entry !== undefined)
      .map((r) => ({
        entry: r.properties.entry,
        problem: r.properties.problem,
      }));
  } finally {
    await initializeLogging({ _reset: true });
  }
}

Deno.test("loadServeConfig: a misspelt audit sink filter warns, naming the sink entry, and still loads", async () => {
  const warnings = await auditSinkFilterWarnings({
    type: "webhook",
    url: "https://siem.example.com/hook",
    filter: { tier: "managment", categories: "auth", outcome: ["denied"] },
  });
  assertEquals(warnings.map((w) => w.entry), [
    "audit.sinks[1]",
    "audit.sinks[1]",
    "audit.sinks[1]",
  ]);
  const problems = warnings.map((w) => String(w.problem));
  assertStringIncludes(problems[0], "filter has unknown key outcome");
  assertStringIncludes(problems[1], "filter.categories must be a list");
  assertStringIncludes(
    problems[2],
    'filter.tier has unknown value "managment"',
  );
});

Deno.test("loadServeConfig: a valid audit sink filter does not warn", async () => {
  const warnings = await auditSinkFilterWarnings({
    type: "webhook",
    url: "https://siem.example.com/hook",
    filter: {
      tier: "all",
      categories: ["auth", "secrets"],
      outcomes: ["denied"],
    },
  });
  assertEquals(warnings, []);
});

Deno.test("mergeServeOptions: dispatch-env-allow config list joined to a comma string", () => {
  const merged = mergeServeOptions(
    { "dispatch-env-allow": ["DEPLOY_ENV", "AWS_REGION"] },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.dispatchEnvAllow, "DEPLOY_ENV,AWS_REGION");
});

Deno.test("mergeServeOptions: an empty dispatch-env-allow list is kept, not unset", () => {
  const merged = mergeServeOptions(
    { "dispatch-env-allow": [] },
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.dispatchEnvAllow, "");
});

Deno.test("mergeServeOptions: dispatch-env-allow is unset by default", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.dispatchEnvAllow, undefined);
});

Deno.test("mergeServeOptions: dispatch-env-allow flag wins over env and config", () => {
  const merged = mergeServeOptions(
    { "dispatch-env-allow": ["FROM_CONFIG"] },
    { dispatchEnvAllow: "" },
    new Set(["dispatch-env-allow"]),
    (name) => name === "SWAMP_DISPATCH_ENV_ALLOW" ? "FROM_ENV" : undefined,
  );
  assertEquals(merged.dispatchEnvAllow, "");
});

Deno.test("mergeServeOptions: SWAMP_DISPATCH_ENV_ALLOW wins over config", () => {
  const merged = mergeServeOptions(
    { "dispatch-env-allow": ["FROM_CONFIG"] },
    {},
    new Set<string>(),
    (name) => name === "SWAMP_DISPATCH_ENV_ALLOW" ? "FROM_ENV" : undefined,
  );
  assertEquals(merged.dispatchEnvAllow, "FROM_ENV");
});

Deno.test("loadServeConfig: dispatch-env-allow must be a list of names", () => {
  for (
    const bad of [
      "dispatch-env-allow: DEPLOY_ENV",
      'dispatch-env-allow: [""]',
      "dispatch-env-allow: [1]",
      'dispatch-env-allow: ["A,B"]',
    ]
  ) {
    withTempDir((dir) => {
      const swampDir = join(dir, ".swamp");
      Deno.mkdirSync(swampDir, { recursive: true });
      Deno.writeTextFileSync(join(swampDir, "serve.yaml"), bad);
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "Invalid dispatch-env-allow",
      );
    });
  }
});

Deno.test("mergeServeOptions: reserved-worker-labels comes from the flag, then the env var, then serve.yaml", () => {
  const config = { "reserved-worker-labels": ["fleet", "region"] };
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined)
      .reservedWorkerLabels,
    "fleet,region",
  );
  const fromEnv = (name: string) =>
    name === "SWAMP_RESERVED_WORKER_LABELS" ? "tier" : undefined;
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), fromEnv)
      .reservedWorkerLabels,
    "tier",
  );
  assertEquals(
    mergeServeOptions(
      config,
      { reservedWorkerLabels: "gpu" },
      new Set(["reserved-worker-labels"]),
      fromEnv,
    ).reservedWorkerLabels,
    "gpu",
  );
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), () => undefined)
      .reservedWorkerLabels,
    undefined,
  );
});

Deno.test("loadServeConfig: reserved-worker-labels must be a list of label keys", () => {
  for (
    const bad of [
      "reserved-worker-labels: fleet",
      'reserved-worker-labels: [""]',
      "reserved-worker-labels: [1]",
      'reserved-worker-labels: ["a,b"]',
      'reserved-worker-labels: ["fleet=a"]',
    ]
  ) {
    withTempDir((dir) => {
      const swampDir = join(dir, ".swamp");
      Deno.mkdirSync(swampDir, { recursive: true });
      Deno.writeTextFileSync(join(swampDir, "serve.yaml"), bad);
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "Invalid reserved-worker-labels",
      );
    });
  }
});

Deno.test("mergeServeOptions: address comes from the CLI flag, then SWAMP_SERVE_ADDRESS, then serve.yaml", () => {
  const config: ServeConfigFile = {
    address: "https://from-config.example.com",
  };
  const env = (name: string) =>
    name === "SWAMP_SERVE_ADDRESS" ? "https://from-env.example.com" : undefined;
  assertEquals(
    mergeServeOptions(
      config,
      { address: "https://from-cli.example.com" },
      new Set(["address"]),
      env,
    ).address,
    "https://from-cli.example.com",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), env).address,
    "https://from-env.example.com",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined).address,
    "https://from-config.example.com",
  );
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), () => undefined).address,
    undefined,
  );
});

Deno.test("loadServeConfig: reads address and refuses one that is not a string", () => {
  withTempDir((dir) => {
    writeConfig(dir, { address: "https://swamp.example.com" });
    assertEquals(
      loadServeConfig(undefined, dir)?.address,
      "https://swamp.example.com",
    );
    writeConfig(dir, { address: 42 });
    assertThrows(() => loadServeConfig(undefined, dir));
  });
});

Deno.test("mergeServeOptions: advertise-address comes from the CLI flag, then SWAMP_SERVE_ADVERTISE_ADDRESS, then serve.yaml", () => {
  const config: ServeConfigFile = {
    "advertise-address": "https://from-config.internal:9090",
  };
  const env = (name: string) =>
    name === "SWAMP_SERVE_ADVERTISE_ADDRESS"
      ? "https://from-env.internal:9090"
      : undefined;
  assertEquals(
    mergeServeOptions(
      config,
      { advertiseAddress: "https://from-cli.internal:9090" },
      new Set(["advertise-address"]),
      env,
    ).advertiseAddress,
    "https://from-cli.internal:9090",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), env).advertiseAddress,
    "https://from-env.internal:9090",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined)
      .advertiseAddress,
    "https://from-config.internal:9090",
  );
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), () => undefined)
      .advertiseAddress,
    undefined,
  );
});

Deno.test("mergeServeOptions: ca-cert comes from the CLI flag, then SWAMP_CA_CERT, then tls.ca-cert, relative to the repository", () => {
  withTempDir((dir) => {
    const config: ServeConfigFile = { tls: { "ca-cert": "certs/team.pem" } };
    const env = (name: string) =>
      name === "SWAMP_CA_CERT" ? "/etc/swamp/env.pem" : undefined;
    assertEquals(
      mergeServeOptions(
        config,
        { caCert: "/etc/swamp/cli.pem" },
        new Set(["ca-cert"]),
        env,
      ).caCert,
      "/etc/swamp/cli.pem",
    );
    assertEquals(
      mergeServeOptions(config, {}, new Set<string>(), env).caCert,
      "/etc/swamp/env.pem",
    );
    const fromConfig = resolveServeTlsPaths(
      dir,
      mergeServeOptions(config, {}, new Set<string>(), () => undefined),
    );
    assertPathEquals(fromConfig.caCert!, join(dir, "certs", "team.pem"));
  });
});

Deno.test("loadServeConfig: reads advertise-address and tls.ca-cert, and refuses them when not strings", () => {
  withTempDir((dir) => {
    writeConfig(dir, {
      "advertise-address": "https://node-1.internal:9090",
      tls: { "ca-cert": "team.pem" },
    });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.["advertise-address"], "https://node-1.internal:9090");
    assertEquals(config?.tls?.["ca-cert"], "team.pem");
    writeConfig(dir, { "advertise-address": 9090 });
    assertThrows(() => loadServeConfig(undefined, dir));
    writeConfig(dir, { tls: { "ca-cert": true } });
    assertThrows(() => loadServeConfig(undefined, dir));
  });
});

Deno.test("mergeServeOptions: webhook-routes-dir defaults to webhook-routes", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.webhookRoutesDir, "webhook-routes");
});

Deno.test("mergeServeOptions: an empty webhook-routes-dir reads as unset", () => {
  const env = (name: string) =>
    name === "SWAMP_WEBHOOK_ROUTES_DIR" ? "" : undefined;
  assertEquals(
    mergeServeOptions(null, {}, new Set<string>(), env).webhookRoutesDir,
    "webhook-routes",
  );
});

Deno.test("mergeServeOptions: webhook-routes-poll is unset by default", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.webhookRoutesPoll, undefined);
});

Deno.test("mergeServeOptions: webhook-routes-poll resolves CLI, then env, then config", () => {
  const config: ServeConfigFile = { "webhook-routes-poll": "1m" };
  const env = (name: string) =>
    name === "SWAMP_WEBHOOK_ROUTES_POLL" ? "45s" : undefined;

  assertEquals(
    mergeServeOptions(
      config,
      { webhookRoutesPoll: "10s" },
      new Set(["webhook-routes-poll"]),
      env,
    ).webhookRoutesPoll,
    "10s",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), env).webhookRoutesPoll,
    "45s",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined)
      .webhookRoutesPoll,
    "1m",
  );
});

Deno.test("mergeServeOptions: webhook-routes-dir resolves CLI, then env, then config", () => {
  const config: ServeConfigFile = { "webhook-routes-dir": "from-config" };
  const env = (name: string) =>
    name === "SWAMP_WEBHOOK_ROUTES_DIR" ? "from-env" : undefined;

  assertEquals(
    mergeServeOptions(
      config,
      { webhookRoutesDir: "from-cli" },
      new Set(["webhook-routes-dir"]),
      env,
    )
      .webhookRoutesDir,
    "from-cli",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), env).webhookRoutesDir,
    "from-env",
  );
  assertEquals(
    mergeServeOptions(config, {}, new Set<string>(), () => undefined)
      .webhookRoutesDir,
    "from-config",
  );
});

Deno.test("loadServeConfig: webhook-routes-dir must be a string", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "serve.yaml");
    await Deno.writeTextFile(path, "webhook-routes-dir: 3\n");
    assertThrows(() => loadServeConfig(path, dir), Error, "webhook-routes-dir");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("mergeServeOptions: steps-require-explicit-grant defaults to false", () => {
  const merged = mergeServeOptions(
    null,
    {},
    new Set<string>(),
    () => undefined,
  );
  assertEquals(merged.stepsRequireExplicitGrant, false);
});

Deno.test("mergeServeOptions: steps-require-explicit-grant CLI flag wins over config and env", () => {
  const merged = mergeServeOptions(
    { auth: { "steps-require-explicit-grant": false } },
    { stepsRequireExplicitGrant: true },
    new Set(["steps-require-explicit-grant"]),
    (name: string) =>
      name === "SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT" ? "false" : undefined,
  );
  assertEquals(merged.stepsRequireExplicitGrant, true);
});

Deno.test("mergeServeOptions: steps-require-explicit-grant env var wins over config when CLI not explicit", () => {
  const merged = mergeServeOptions(
    { auth: { "steps-require-explicit-grant": false } },
    {},
    new Set<string>(),
    (name: string) =>
      name === "SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT" ? "true" : undefined,
  );
  assertEquals(merged.stepsRequireExplicitGrant, true);
});

Deno.test("loadServeConfig: reads auth.steps-require-explicit-grant", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "steps-require-explicit-grant": true } });
    const config = loadServeConfig(undefined, dir);
    assertEquals(config?.auth?.["steps-require-explicit-grant"], true);
  });
});

Deno.test("loadServeConfig: non-boolean auth.steps-require-explicit-grant produces error", () => {
  withTempDir((dir) => {
    writeConfig(dir, { auth: { "steps-require-explicit-grant": "true" } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid auth.steps-require-explicit-grant",
    );
  });
});

Deno.test("loadServeConfig: mcp-oauth is validated and passed through raw", () => {
  withTempDir((dir) => {
    const block = { clients: [{ builtin: "claude" }] };
    writeConfig(dir, { "mcp-oauth": block });
    const merged = mergeServeOptions(
      loadServeConfig(undefined, dir),
      {},
      new Set<string>(),
      () => undefined,
    );
    assertEquals(merged.mcpOAuth, block);
  });
});

Deno.test("loadServeConfig: an invalid mcp-oauth names the key", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "mcp-oauth": { clients: [{ builtin: "nope" }] } });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid mcp-oauth.clients[0]: builtin must be one of",
    );
  });
});

Deno.test("loadServeConfig: trusted-proxy-hops must be an integer of at least 1", () => {
  for (const value of [0, -1, 1.5, "2", true]) {
    withTempDir((dir) => {
      writeConfig(dir, { "trust-proxy": true, "trusted-proxy-hops": value });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        "Invalid trusted-proxy-hops",
      );
    });
  }
  withTempDir((dir) => {
    writeConfig(dir, { "trust-proxy": true, "trusted-proxy-hops": 2 });
    assertEquals(loadServeConfig(undefined, dir)?.["trusted-proxy-hops"], 2);
  });
});

Deno.test("mergeServeOptions: trusted-proxy-hops defaults to 1, takes the file's value, and an explicit flag wins", () => {
  const cliOptions = { port: 9090, host: "127.0.0.1", trustedProxyHops: 3 };
  const envLookup = () => undefined;
  assertEquals(
    mergeServeOptions(null, { port: 9090 }, new Set(), envLookup)
      .trustedProxyHops,
    1,
  );
  const config: ServeConfigFile = { "trusted-proxy-hops": 2 };
  assertEquals(
    mergeServeOptions(config, cliOptions, new Set(), envLookup)
      .trustedProxyHops,
    2,
  );
  assertEquals(
    mergeServeOptions(
      config,
      cliOptions,
      new Set(["trusted-proxy-hops"]),
      envLookup,
    ).trustedProxyHops,
    3,
  );
});

Deno.test("loadServeConfig: allow-cleartext-advertise must be a boolean", () => {
  withTempDir((dir) => {
    writeConfig(dir, { "allow-cleartext-advertise": "yes" });
    assertThrows(
      () => loadServeConfig(undefined, dir),
      Error,
      "Invalid allow-cleartext-advertise",
    );
  });
  withTempDir((dir) => {
    writeConfig(dir, { "allow-cleartext-advertise": true });
    assertEquals(
      loadServeConfig(undefined, dir)?.["allow-cleartext-advertise"],
      true,
    );
  });
});

Deno.test("mergeServeOptions: allow-cleartext-advertise defaults to false, takes the file's value, and an explicit flag wins", () => {
  const envLookup = () => undefined;
  assertEquals(
    mergeServeOptions(null, { port: 9090 }, new Set(), envLookup)
      .allowCleartextAdvertise,
    false,
  );
  const config: ServeConfigFile = { "allow-cleartext-advertise": true };
  assertEquals(
    mergeServeOptions(config, { port: 9090 }, new Set(), envLookup)
      .allowCleartextAdvertise,
    true,
  );
  assertEquals(
    mergeServeOptions(
      config,
      { port: 9090, allowCleartextAdvertise: false },
      new Set(["allow-cleartext-advertise"]),
      envLookup,
    ).allowCleartextAdvertise,
    false,
  );
});

for (
  const [key, field] of [
    ["lifecycle-timers", "lifecycleTimers"],
    ["lifecycle-triggers", "lifecycleTriggers"],
  ] as const
) {
  Deno.test(`mergeServeOptions: ${key} is on by default`, () => {
    const merged = mergeServeOptions(
      null,
      {},
      new Set<string>(),
      () => undefined,
    );
    assertEquals(merged[field], true);
  });

  Deno.test(`mergeServeOptions: --no-${key} and ${key}: false in serve.yaml both turn it off`, () => {
    const fromFlag = mergeServeOptions(
      null,
      { [field]: false },
      parseExplicitFlags([`--no-${key}`]),
      () => undefined,
    );
    const fromFile = mergeServeOptions(
      { [key]: false },
      { [field]: true },
      new Set<string>(),
      () => undefined,
    );
    assertEquals([fromFlag[field], fromFile[field]], [false, false]);
  });

  Deno.test(`mergeServeOptions: an explicit --${key} flag wins over ${key}: false in serve.yaml`, () => {
    const merged = mergeServeOptions(
      { [key]: false },
      { [field]: true },
      parseExplicitFlags([`--${key}`]),
      () => undefined,
    );
    assertEquals(merged[field], true);
  });

  Deno.test(`loadServeConfig: a non-boolean ${key} is refused`, () => {
    withTempDir((dir) => {
      writeConfig(dir, { [key]: "no" });
      assertThrows(
        () => loadServeConfig(undefined, dir),
        Error,
        `Invalid ${key}`,
      );
    });
  });
}

Deno.test("validateWebhookEntries: reject-repeats must be true or false", () => {
  for (const value of ["yes", 1, null]) {
    assertThrows(
      () =>
        validateWebhookEntries([
          {
            route: "/hooks/a",
            workflow: "deploy",
            secret: "s",
            "reject-repeats": value,
          },
        ], "/repo/serve.yaml"),
      Error,
      "Invalid webhook at index 0 in /repo/serve.yaml: reject-repeats must be true or false",
    );
  }
});

Deno.test("parseWebhookConfig: reject-repeats true marks the endpoint, and false or absent leaves it unmarked", async () => {
  const base = { route: "/hooks/ci", workflow: "deploy", secret: "s" };
  assertEquals(
    (await parseWebhookConfig({ ...base, "reject-repeats": true }))
      .rejectRepeats,
    true,
  );
  assertEquals(
    "rejectRepeats" in
      await parseWebhookConfig({ ...base, "reject-repeats": false }),
    false,
  );
  assertEquals("rejectRepeats" in await parseWebhookConfig(base), false);
});

function loadAuditSink(sink: Record<string, unknown>, version = 1) {
  let sinks: unknown;
  withTempDir((dir) => {
    writeConfig(dir, {
      ...(version === 2 ? { version } : {}),
      audit: {
        stores: [{ target: "repo" }],
        sinks: [sink],
      },
    });
    sinks = parseAuditConfig(loadServeConfig(undefined, dir))?.sinks;
  });
  return sinks;
}

Deno.test("loadServeConfig: an audit sink can name an extension type and carry its config", () => {
  const sink = {
    type: "@acme/kafka",
    config: { topic: "audit" },
    filter: { tier: "all" },
  };
  assertEquals(loadAuditSink(sink, 2), [{ type: "@acme/kafka", config: sink }]);
});

Deno.test("loadServeConfig: refuses an audit sink type that is neither built in nor an extension type", () => {
  for (const type of ["kafka", "@acme", "@acme/Kafka", "@acme/a/b", 5]) {
    assertThrows(
      () => loadAuditSink({ type }),
      Error,
      "expected webhook, syslog, or an audit sink extension type",
    );
  }
});

Deno.test("loadServeConfig: a syslog audit sink takes a hostname of 1 to 255 printable ASCII characters", () => {
  for (const version of [1, 2]) {
    for (const hostname of ["a", "node-7.example.com", "x".repeat(255)]) {
      const sink = { type: "syslog", host: "h", port: 514, hostname };
      assertEquals(loadAuditSink(sink, version), [
        { type: "syslog", config: sink },
      ]);
    }
  }
});

Deno.test("loadServeConfig: refuses a syslog audit sink hostname the message header cannot carry", () => {
  const cases: [unknown, string][] = [
    [7, 'expected string, got number; quote the value, e.g. "7"'],
    [null, "expected string"],
    [["a"], "expected string"],
    ...["", "a b", "a\n", "a\nb", "a\tb", "nöde", "x".repeat(256)].map((
      hostname,
    ): [unknown, string] => [
      hostname,
      "expected 1 to 255 printable ASCII characters without spaces",
    ]),
  ];
  for (const version of [1, 2]) {
    for (const [hostname, message] of cases) {
      const error = assertThrows(
        () =>
          loadAuditSink(
            { type: "syslog", host: "h", port: 514, hostname },
            version,
          ),
        Error,
        message,
        JSON.stringify(hostname),
      );
      assertStringIncludes(
        error.message,
        "Invalid audit.sinks[0].hostname in",
      );
    }
  }
});

Deno.test("loadServeConfig: refuses an extension audit sink config that is not a mapping", () => {
  for (const config of ["x", ["x"], null]) {
    assertThrows(
      () => loadAuditSink({ type: "@acme/kafka", config }),
      Error,
      "expected a mapping",
    );
  }
});

Deno.test("loadServeConfig: version 2 refuses a setting beside config on an extension audit sink", () => {
  assertThrows(
    () => loadAuditSink({ type: "@acme/kafka", topic: "audit" }, 2),
    Error,
    "audit.sinks[0].topic",
  );
});

Deno.test("mergeServeOptions: event sources come from the file, and --no-event-sources or event-sources-enabled: false turns them off", () => {
  const sources = [{
    name: "orders",
    type: "@acme/kafka",
    signal: { workflow: "w", key: "k" },
  }];
  const merge = (
    config: Parameters<typeof mergeServeOptions>[0],
    cli: Record<string, unknown>,
    flags: string[],
  ) =>
    mergeServeOptions(config, cli, parseExplicitFlags(flags), () => undefined);
  const plain = merge({ "event-sources": sources }, { eventSources: true }, []);
  assertEquals(plain.eventSources, sources);
  assertEquals(plain.eventSourcesEnabled, true);
  assertEquals("eventSources" in merge(null, {}, []), false);
  assertEquals(
    merge(
      { "event-sources": sources, "event-sources-enabled": true },
      { eventSources: false },
      ["--no-event-sources"],
    ).eventSourcesEnabled,
    false,
  );
  assertEquals(
    merge({ "event-sources-enabled": false }, { eventSources: true }, [])
      .eventSourcesEnabled,
    false,
  );
});

Deno.test("loadServeConfig: a bad event source is refused, and its unknown key follows the file's version", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "serve.yaml");
    const load = (text: string) => {
      Deno.writeTextFileSync(file, text);
      return loadServeConfig(file, dir);
    };
    const source = (extra: string) =>
      `event-sources:\n  - name: orders\n    type: "@acme/kafka"\n${extra}`;
    const signal =
      '    signal:\n      workflow: w\n      key: k\n      filter: ${{ event.attributes.kind == "created" }}\n';
    assertEquals(
      load(source(signal))?.["event-sources"]?.[0].signal.filter,
      '${{ event.attributes.kind == "created" }}',
    );
    assertThrows(
      () => load(source("")),
      Error,
      "Invalid event-sources[0].signal",
    );
    assertThrows(
      () => load("event-sources-enabled: 1\n"),
      Error,
      "Invalid event-sources-enabled",
    );
    const unknown = source(`    topic: x\n${signal}`);
    assertEquals(load(unknown)?.["event-sources"]?.length, 1);
    assertThrows(
      () => load(`version: 2\n${unknown}`),
      Error,
      "event-sources[0].topic",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
