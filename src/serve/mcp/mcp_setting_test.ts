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
import { McpOAuthClientPolicy } from "../../domain/access/mcp_oauth_client_policy.ts";
import {
  MCP_OAUTH_HOST_WARNING,
  MCP_OAUTH_NO_CLIENTS_WARNING,
  MCP_REFUSED_WITHOUT_AUTH,
  mcpOAuthClientWarnings,
  mcpOAuthHostWarning,
  mcpSettingRefusal,
} from "./mcp_setting.ts";

Deno.test("mcpSettingRefusal: mcp is refused under auth mode none", () => {
  assertEquals(mcpSettingRefusal(true, "none"), MCP_REFUSED_WITHOUT_AUTH);
});

Deno.test("mcpSettingRefusal: mcp stands under token and oauth, and off is never refused", () => {
  assertEquals(mcpSettingRefusal(true, "token"), null);
  assertEquals(mcpSettingRefusal(true, "oauth"), null);
  assertEquals(mcpSettingRefusal(false, "none"), null);
});

Deno.test("mcpOAuthHostWarning: warns only for mcp in oauth mode with no trusted host", () => {
  const base = {
    mcp: true,
    authMode: "oauth",
    bindHost: "0.0.0.0",
    trustProxy: false,
  };
  assertEquals(mcpOAuthHostWarning(base), MCP_OAUTH_HOST_WARNING);
  assertEquals(
    mcpOAuthHostWarning({ ...base, trustedHosts: "serve.example.com" }),
    null,
  );
  assertEquals(mcpOAuthHostWarning({ ...base, mcp: false }), null);
  assertEquals(mcpOAuthHostWarning({ ...base, authMode: "token" }), null);
});

Deno.test("mcpOAuthHostWarning: a loopback bind without a trusted proxy signs in at a loopback name, so it does not warn", () => {
  const base = { mcp: true, authMode: "oauth", trustProxy: false };
  for (const bindHost of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
    assertEquals(mcpOAuthHostWarning({ ...base, bindHost }), null, bindHost);
  }
});

Deno.test("mcpOAuthHostWarning: a trusted proxy or a non-loopback bind still needs a trusted host", () => {
  const base = { mcp: true, authMode: "oauth" };
  assertEquals(
    mcpOAuthHostWarning({ ...base, bindHost: "127.0.0.1", trustProxy: true }),
    MCP_OAUTH_HOST_WARNING,
  );
  for (const bindHost of ["0.0.0.0", "::", "192.168.1.20", "serve.lan"]) {
    assertEquals(
      mcpOAuthHostWarning({ ...base, bindHost, trustProxy: false }),
      MCP_OAUTH_HOST_WARNING,
      bindHost,
    );
  }
});

Deno.test("mcpOAuthClientWarnings: an empty list in oauth mode, and each * outside loopback", () => {
  const none = McpOAuthClientPolicy.parse(undefined);
  const base = { mcp: true, authMode: "oauth" };
  assertEquals(mcpOAuthClientWarnings({ ...base, policy: none }), [
    MCP_OAUTH_NO_CLIENTS_WARNING,
  ]);
  assertEquals(
    mcpOAuthClientWarnings({ ...base, mcp: false, policy: none }),
    [],
  );
  assertEquals(
    mcpOAuthClientWarnings({ ...base, authMode: "token", policy: none }),
    [],
  );
  const listed = McpOAuthClientPolicy.parse({
    clients: [{ builtin: "claude" }, { builtin: "local" }],
  });
  assertEquals(mcpOAuthClientWarnings({ ...base, policy: listed }), []);
  const wide = McpOAuthClientPolicy.parse({
    clients: [{ name: "wide", "redirect-uris": ["https://app.example/*"] }],
  });
  const [warning, ...rest] = mcpOAuthClientWarnings({ ...base, policy: wide });
  assertEquals(rest, []);
  assertStringIncludes(warning!, '"wide" allows "https://app.example/*"');
});
