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
import { resolve } from "@std/path";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import { mergeServeOptions } from "../serve_config.ts";
import { SERVE_ENV_MAP } from "../serve_env_map.ts";
import {
  hostChildEnv,
  isHostControlledEnvName,
  withheldServeSettings,
  withWorkspaceEnv,
} from "./child_env.ts";

const HOST_CWD = resolve("host-cwd");
const PINNED = {
  swampHome: "/data/swamp",
  configDir: "/config/swamp",
  cwd: HOST_CWD,
};

Deno.test("hostChildEnv: a child inherits what plain serve would see from its operator", () => {
  const hostEnv = {
    PATH: "/usr/bin",
    TZ: "Asia/Tokyo",
    KUBECONFIG: "/etc/kube",
    SSH_AUTH_SOCK: "/run/ssh.sock",
    AWS_ACCESS_KEY_ID: "akid",
    SWAMP_API_KEY: "swamp_org_key",
    SWAMP_SIGNIN_TOKEN: "signin",
    SWAMP_NESTED_GATE_PASS: "1234.proof.sig",
    SWAMP_CLUB_URL: "https://club.staging.example",
    SWAMP_CA_CERT: "/etc/ssl/ca.pem",
    SWAMP_NO_TELEMETRY: "1",
  };
  assertEquals(hostChildEnv(hostEnv, PINNED), {
    ...hostEnv,
    SWAMP_HOME: "/data/swamp",
    SWAMP_CONFIG_DIR: "/config/swamp",
    SWAMP_SERVE_CERT_FILE: "",
    SWAMP_SERVE_KEY_FILE: "",
  });
});

Deno.test("hostChildEnv: drops what would point every workspace at one repo, datastore or home, in any case", () => {
  const env = hostChildEnv({
    PATH: "/usr/bin",
    SWAMP_REPO_DIR: "/elsewhere",
    SWAMP_DATASTORE: "s3://one-for-all",
    swamp_datastore: "s3://one-for-all",
    SWAMP_HOME: "/wrong",
    SWAMP_CONFIG_DIR: "/wrong",
  }, PINNED);
  assertEquals(env, {
    PATH: "/usr/bin",
    SWAMP_HOME: "/data/swamp",
    SWAMP_CONFIG_DIR: "/config/swamp",
    SWAMP_SERVE_CERT_FILE: "",
    SWAMP_SERVE_KEY_FILE: "",
  });
});

Deno.test("hostChildEnv: drops the serve-via-host gate in any case, so no child takes the attached path", () => {
  const env = hostChildEnv({
    PATH: "/usr/bin",
    [SERVE_VIA_HOST_GATE_VARIABLE]: "1",
    [SERVE_VIA_HOST_GATE_VARIABLE.toLowerCase()]: "1",
  }, PINNED);
  assertEquals(env, {
    PATH: "/usr/bin",
    SWAMP_HOME: "/data/swamp",
    SWAMP_CONFIG_DIR: "/config/swamp",
    SWAMP_SERVE_CERT_FILE: "",
    SWAMP_SERVE_KEY_FILE: "",
  });
});

Deno.test("hostChildEnv: drops the host's started-by marker in any case, so no child passes for a daemon-run host", () => {
  const env = hostChildEnv({
    PATH: "/usr/bin",
    [HOST_STARTED_BY_VARIABLE]: "daemon",
    [HOST_STARTED_BY_VARIABLE.toLowerCase()]: "daemon",
  }, PINNED);
  assertEquals(env, {
    PATH: "/usr/bin",
    SWAMP_HOME: "/data/swamp",
    SWAMP_CONFIG_DIR: "/config/swamp",
    SWAMP_SERVE_CERT_FILE: "",
    SWAMP_SERVE_KEY_FILE: "",
  });
});

Deno.test("hostChildEnv: a relative CA certificate, in any case, is resolved against the host's working directory", () => {
  assertEquals(
    hostChildEnv({ SWAMP_CA_CERT: "certs/ca.pem" }, PINNED).SWAMP_CA_CERT,
    resolve(HOST_CWD, "certs/ca.pem"),
  );
  assertEquals(
    hostChildEnv({ swamp_api_key_file: "secrets/key" }, PINNED)
      .swamp_api_key_file,
    resolve(HOST_CWD, "secrets/key"),
  );
});

Deno.test("hostChildEnv: a relative API key file is resolved against the host's working directory, since a child runs in its repo", () => {
  assertEquals(
    hostChildEnv({ SWAMP_API_KEY_FILE: "secrets/key" }, PINNED)
      .SWAMP_API_KEY_FILE,
    resolve(HOST_CWD, "secrets/key"),
  );
  const absolute = resolve("/run/secrets/key");
  assertEquals(
    hostChildEnv({ SWAMP_API_KEY_FILE: absolute }, PINNED).SWAMP_API_KEY_FILE,
    absolute,
  );
});

Deno.test("hostChildEnv: a child serves plain http however the host or its serve.yaml asks for TLS", () => {
  const env = hostChildEnv({
    SWAMP_SERVE_CERT_FILE: "/etc/ssl/host.crt",
    swamp_serve_key_file: "/etc/ssl/host.key",
  }, PINNED);
  assertEquals(env.SWAMP_SERVE_CERT_FILE, "");
  assertEquals(env.SWAMP_SERVE_KEY_FILE, "");
  assertEquals("swamp_serve_key_file" in env, false);

  const merged = mergeServeOptions(
    { tls: { "cert-file": "certs/serve.crt", "key-file": "certs/serve.key" } },
    {},
    new Set<string>(),
    (name) => env[name],
  );
  assertEquals(merged.certFile, "");
  assertEquals(merged.keyFile, "");
});

Deno.test("hostChildEnv: holds back every serve setting but the CA certificate, so each workspace's serve.yaml decides them", () => {
  const settings = Object.fromEntries(
    Object.values(SERVE_ENV_MAP).map((name) => [name, "host-value"]),
  );
  const hostEnv = {
    PATH: "/usr/bin",
    ...settings,
    SWAMP_OAUTH_CLIENT_SECRET: "secret",
    swamp_oauth_client_secret_file: "/run/secrets/oauth",
  };
  const env = hostChildEnv(hostEnv, PINNED);
  const passed = Object.keys(env).filter((name) =>
    name.toUpperCase().startsWith("SWAMP_")
  ).sort();
  assertEquals(passed, [
    "SWAMP_CA_CERT",
    "SWAMP_CONFIG_DIR",
    "SWAMP_HOME",
    "SWAMP_SERVE_CERT_FILE",
    "SWAMP_SERVE_KEY_FILE",
  ]);
  assertEquals(env.SWAMP_SERVE_CERT_FILE, "");
  assertEquals(env.PATH, "/usr/bin");

  const withheld = withheldServeSettings(hostEnv);
  for (
    const name of [
      "SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT",
      "SWAMP_DISPATCH_ENV_ALLOW",
      "SWAMP_ENABLE_INTERNAL_API",
      "SWAMP_GRANTS_FILE",
      "SWAMP_MAX_RUNS_PER_PRINCIPAL",
      "SWAMP_OAUTH_CLIENT_SECRET",
      "swamp_oauth_client_secret_file",
    ]
  ) {
    assertEquals(withheld.includes(name), true, name);
  }
  assertEquals(withheld.includes("SWAMP_CA_CERT"), false);
  assertEquals(withheld.includes("SWAMP_SERVE_CERT_FILE"), false);
  assertEquals(withheldServeSettings({ PATH: "/usr/bin" }), []);
});

Deno.test("hostChildEnv: a workspace's stricter serve.yaml policy holds against the host's environment", () => {
  const env = hostChildEnv({
    SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT: "false",
  }, PINNED);
  const merged = mergeServeOptions(
    { auth: { "approve-requires-explicit-grant": true } },
    {},
    new Set<string>(),
    (name) => env[name],
  );
  assertEquals(merged.approveRequiresExplicitGrant, true);
});

Deno.test("isHostControlledEnvName: every name the host drops or pins, in any case, and no other", () => {
  for (
    const name of [
      "SWAMP_REPO_DIR",
      "SWAMP_DATASTORE",
      "swamp_home",
      "SWAMP_CONFIG_DIR",
      "SWAMP_SERVE_CERT_FILE",
      "SWAMP_SERVE_KEY_FILE",
      "SWAMP_OAUTH_CLIENT_SECRET",
      "SWAMP_OAUTH_CLIENT_SECRET_FILE",
      SERVE_VIA_HOST_GATE_VARIABLE.toLowerCase(),
      HOST_STARTED_BY_VARIABLE.toLowerCase(),
      ...Object.values(SERVE_ENV_MAP).filter((name) =>
        name !== "SWAMP_CA_CERT"
      ),
    ]
  ) {
    assertEquals(isHostControlledEnvName(name), true, name);
  }
  for (
    const name of [
      "PATH",
      "TZ",
      "KUBECONFIG",
      "AWS_ACCESS_KEY_ID",
      "SWAMP_CA_CERT",
      "SWAMP_API_KEY_FILE",
      "SWAMP_NO_TELEMETRY",
    ]
  ) {
    assertEquals(isHostControlledEnvName(name), false, name);
  }
});

Deno.test("withWorkspaceEnv: a workspace's values add to and override the inherited ones", () => {
  assertEquals(
    withWorkspaceEnv(
      { PATH: "/usr/bin", TZ: "UTC", SWAMP_HOME: "/data/swamp" },
      { TZ: "Asia/Tokyo", KUBECONFIG: "/team/kube" },
      "linux",
    ),
    {
      PATH: "/usr/bin",
      TZ: "Asia/Tokyo",
      SWAMP_HOME: "/data/swamp",
      KUBECONFIG: "/team/kube",
    },
  );
});

Deno.test("withWorkspaceEnv: an empty overlay leaves the inherited environment as it is", () => {
  const inherited = { PATH: "/usr/bin", TZ: "UTC" };
  assertEquals(withWorkspaceEnv(inherited, {}, "linux"), inherited);
});

Deno.test("withWorkspaceEnv: on Windows a name replaces an inherited one spelled in another case", () => {
  assertEquals(
    withWorkspaceEnv(
      { Path: "C:\\Windows", TZ: "UTC" },
      { PATH: "C:\\team" },
      "windows",
    ),
    { TZ: "UTC", PATH: "C:\\team" },
  );
  assertEquals(
    withWorkspaceEnv({ Path: "a" }, { PATH: "b" }, "linux"),
    { Path: "a", PATH: "b" },
  );
});
