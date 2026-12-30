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
import {
  type AttachedSettingsInput,
  attachedSettingsRefusals,
  classifyServeOption,
  type ServeOptionSpec,
} from "./attached_settings.ts";

const option = (name: string, hidden = false): ServeOptionSpec => ({
  name,
  flags: [`--${name}`],
  hidden,
});

const OPTIONS = [
  option("repo-dir"),
  option("via-host"),
  option("config"),
  option("port"),
  option("trusted-hosts"),
  option("reuse-port"),
  option("auth-mode"),
  option("no-schedule"),
  option("club-api-key-file"),
  option("root-address", true),
  option("address"),
  option("mcp"),
];

function input(over: Partial<AttachedSettingsInput>): AttachedSettingsInput {
  return {
    options: OPTIONS,
    explicitFlags: new Set(),
    env: {},
    serveVariables: {
      address: "SWAMP_SERVE_ADDRESS",
      trustedHosts: "SWAMP_TRUSTED_HOSTS",
      mcp: "SWAMP_MCP",
      caCert: "SWAMP_CA_CERT",
    },
    sharedVariables: new Set(["SWAMP_CA_CERT"]),
    serveYaml: null,
    serveYamlPath: "/repo/.swamp/serve.yaml",
    hostYamlPath: "/home/u/.config/swamp/host.yaml",
    apiKeyFileVariable: "KEY_FILE_VARIABLE",
    datastoreVariable: "DATASTORE_VARIABLE",
    repoMarkerPath: "/repo/.swamp.yaml",
    envNamesIgnoreCase: false,
    ...over,
  };
}

Deno.test("classifyServeOption: repo-dir and via-host pass, listener flags name host.yaml, hidden ones are the host's, the rest are the repo's", () => {
  assertEquals(classifyServeOption(option("repo-dir")), "allowed");
  assertEquals(classifyServeOption(option("via-host")), "allowed");
  assertEquals(classifyServeOption(option("port")), "host-yaml");
  assertEquals(classifyServeOption(option("cert-file")), "host-yaml");
  assertEquals(classifyServeOption(option("trusted-hosts")), "unsupported");
  assertEquals(classifyServeOption(option("reuse-port")), "unsupported");
  assertEquals(classifyServeOption(option("config")), "config");
  assertEquals(classifyServeOption(option("club-api-key-file")), "shell-env");
  assertEquals(
    classifyServeOption(option("json-log-lines", true)),
    "host-only",
  );
  assertEquals(classifyServeOption(option("no-schedule")), "serve-yaml");
  assertEquals(classifyServeOption(option("a-new-option")), "serve-yaml");
});

Deno.test("attachedSettingsRefusals: nothing given is nothing refused, and repo-dir and via-host pass", () => {
  assertEquals(attachedSettingsRefusals(input({})), []);
  assertEquals(
    attachedSettingsRefusals(
      input({ explicitFlags: new Set(["repo-dir", "via-host"]) }),
    ),
    [],
  );
});

Deno.test("attachedSettingsRefusals: each given flag is refused once, naming the file its setting belongs in", () => {
  const refusals = attachedSettingsRefusals(input({
    explicitFlags: new Set([
      "port",
      "trusted-hosts",
      "auth-mode",
      "no-schedule",
      "schedule",
      "config",
      "root-address",
      "club-api-key-file",
    ]),
  }));
  assertEquals(refusals.length, 7);
  assertStringIncludes(refusals[0], "--config");
  assertStringIncludes(refusals[0], "/repo/.swamp/serve.yaml");
  assertStringIncludes(refusals[1], "--port");
  assertStringIncludes(refusals[1], "/home/u/.config/swamp/host.yaml");
  assertStringIncludes(refusals[2], "--trusted-hosts is not supported");
  assertStringIncludes(refusals[3], "--auth-mode");
  assertStringIncludes(refusals[3], "/repo/.swamp/serve.yaml");
  assertStringIncludes(refusals[4], "--no-schedule");
  assertStringIncludes(refusals[5], "KEY_FILE_VARIABLE");
  assertStringIncludes(
    refusals[6],
    "--root-address is given only by a serve host",
  );
});

Deno.test("attachedSettingsRefusals: a serve variable set in the shell is refused, and SWAMP_CA_CERT passes", () => {
  const refusals = attachedSettingsRefusals(input({
    env: {
      SWAMP_SERVE_ADDRESS: "http://x",
      SWAMP_TRUSTED_HOSTS: "a",
      SWAMP_MCP: "1",
      SWAMP_CA_CERT: "/ca.pem",
      PATH: "/usr/bin",
    },
  }));
  assertEquals(refusals.length, 3);
  assertStringIncludes(refusals[0], "SWAMP_MCP");
  assertStringIncludes(refusals[0], "/repo/.swamp/serve.yaml");
  assertStringIncludes(refusals[1], "SWAMP_SERVE_ADDRESS");
  assertStringIncludes(refusals[1], "host.yaml");
  assertStringIncludes(refusals[2], "SWAMP_TRUSTED_HOSTS");
  assertStringIncludes(refusals[2], "not supported");
});

Deno.test("attachedSettingsRefusals: a name in another case is refused only where names ignore case", () => {
  const env = {
    swamp_serve_address: "http://x",
    datastore_variable: "filesystem:/elsewhere",
  };
  assertEquals(attachedSettingsRefusals(input({ env })), []);
  const windows = attachedSettingsRefusals(
    input({ env, envNamesIgnoreCase: true }),
  );
  assertEquals(windows.length, 2);
  assertStringIncludes(windows[0], "swamp_serve_address");
  assertStringIncludes(windows[1], "datastore_variable");
});

Deno.test("attachedSettingsRefusals: the datastore variable is refused, naming the repo's marker file", () => {
  const refusals = attachedSettingsRefusals(input({
    env: { DATASTORE_VARIABLE: "filesystem:/elsewhere", PATH: "/usr/bin" },
  }));
  assertEquals(refusals.length, 1);
  assertStringIncludes(refusals[0], "DATASTORE_VARIABLE");
  assertStringIncludes(refusals[0], "/repo/.swamp.yaml");
  assertStringIncludes(refusals[0], "swamp datastore setup");
});

Deno.test("attachedSettingsRefusals: an empty datastore variable is unset, so it passes", () => {
  const refusals = attachedSettingsRefusals(input({
    env: { DATASTORE_VARIABLE: "", PATH: "/usr/bin" },
  }));
  assertEquals(refusals, []);
});

Deno.test("attachedSettingsRefusals: listener keys in serve.yaml name host.yaml, unsupported ones are to be removed, and other keys pass", () => {
  const refusals = attachedSettingsRefusals(input({
    serveYaml: {
      port: 9090,
      tls: { "cert-file": "c", "key-file": "k", "ca-cert": "ca" },
      "trust-proxy": true,
      "reuse-port": true,
      auth: { mode: "token" },
      webhooks: [],
    },
  }));
  assertEquals(refusals, [
    "port in /repo/.swamp/serve.yaml is a listener setting, which the serve host sets for every workspace and would override: move it to /home/u/.config/swamp/host.yaml.",
    "trust-proxy in /repo/.swamp/serve.yaml is a listener setting, which the serve host sets for every workspace and would override: move it to /home/u/.config/swamp/host.yaml.",
    "tls.cert-file in /repo/.swamp/serve.yaml is a listener setting, which the serve host sets for every workspace and would override: move it to /home/u/.config/swamp/host.yaml.",
    "tls.key-file in /repo/.swamp/serve.yaml is a listener setting, which the serve host sets for every workspace and would override: move it to /home/u/.config/swamp/host.yaml.",
    "reuse-port in /repo/.swamp/serve.yaml is not supported under a serve host: remove it.",
  ]);
});

Deno.test("attachedSettingsRefusals: a serve.yaml that is not a mapping is left to the workspace's own serve to refuse", () => {
  for (const serveYaml of [null, "text", [1, 2], 3]) {
    assertEquals(attachedSettingsRefusals(input({ serveYaml })), []);
  }
});
