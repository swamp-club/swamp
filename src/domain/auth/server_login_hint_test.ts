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
  recordWithheldTokenFile,
  resetWithheldTokenFiles,
  serverLoginHint,
  serverTokenRefusedHint,
  workspaceTokenRefusalHint,
} from "./server_login_hint.ts";

Deno.test("serverLoginHint: names server-login with the serve URL as given", () => {
  assertEquals(
    serverLoginHint("wss://serve.example.com"),
    "Authentication failed — run: swamp auth server-login --server wss://serve.example.com",
  );
  assertEquals(
    serverLoginHint("https://serve.example.com:8443"),
    "Authentication failed — run: swamp auth server-login --server https://serve.example.com:8443",
  );
});

Deno.test("serverLoginHint: says the token file was withheld from that serve before the login command", () => {
  resetWithheldTokenFiles();
  try {
    assertEquals(
      recordWithheldTokenFile("https://serve.example.com", "flag-or-env"),
      true,
    );
    assertEquals(
      recordWithheldTokenFile("https://serve.example.com", "env"),
      false,
    );
    assertEquals(
      serverLoginHint("wss://SERVE.example.com:443/"),
      "Authentication failed — SWAMP_SERVER_TOKEN_FILE was not sent to https://serve.example.com because only .swamp.yaml names that address; set SWAMP_SERVE_URL to it or pass --server to send it, or run: swamp auth server-login --server wss://SERVE.example.com:443/",
    );
    assertEquals(
      serverLoginHint("https://other.example.com"),
      "Authentication failed — run: swamp auth server-login --server https://other.example.com",
    );
    assertEquals(
      serverLoginHint("not a url"),
      "Authentication failed — run: swamp auth server-login --server not a url",
    );
  } finally {
    resetWithheldTokenFiles();
  }
});

Deno.test("serverLoginHint: names SWAMP_SERVER_TOKEN when that is the token withheld", () => {
  resetWithheldTokenFiles();
  try {
    recordWithheldTokenFile(
      "https://serve.example.com",
      "flag-or-env",
      "SWAMP_SERVER_TOKEN",
    );
    recordWithheldTokenFile(
      "http://serve.test:9090",
      "env",
      "SWAMP_SERVER_TOKEN",
    );
    recordWithheldTokenFile(
      "http://b.test:9090",
      { invalidUrl: false, unsetBinds: true },
      "SWAMP_SERVER_TOKEN",
    );
    recordWithheldTokenFile(
      "http://c.test:9090",
      { invalidUrl: false, unsetBinds: false },
      "SWAMP_SERVER_TOKEN",
    );
    recordWithheldTokenFile(
      "http://d.test:9090",
      { invalidUrl: true, unsetBinds: false },
      "SWAMP_SERVER_TOKEN",
    );
    assertEquals(
      serverLoginHint("https://serve.example.com"),
      "Authentication failed — SWAMP_SERVER_TOKEN was not sent to https://serve.example.com because only .swamp.yaml names that address; set SWAMP_SERVE_URL to it or pass --server to send it, or run: swamp auth server-login --server https://serve.example.com",
    );
    assertEquals(
      serverLoginHint("http://serve.test:9090"),
      "Authentication failed — SWAMP_SERVER_TOKEN was not sent to http://serve.test:9090 because only .swamp.yaml names that address; set SWAMP_SERVE_URL to it to send it, or run: swamp auth server-login --server http://serve.test:9090",
    );
    assertEquals(
      serverLoginHint("ws://b.test:9090"),
      "Authentication failed — SWAMP_SERVER_TOKEN was not sent to http://b.test:9090 because SWAMP_SERVER_URL pairs it with another server; set SWAMP_SERVER_URL to http://b.test:9090 or unset it to send it, or run: swamp auth server-login --server ws://b.test:9090",
    );
    assertEquals(
      serverLoginHint("http://c.test:9090"),
      "Authentication failed — SWAMP_SERVER_TOKEN was not sent to http://c.test:9090 because SWAMP_SERVER_URL pairs it with another server; set SWAMP_SERVER_URL to http://c.test:9090 to send it, or run: swamp auth server-login --server http://c.test:9090",
    );
    assertEquals(
      serverLoginHint("http://d.test:9090"),
      "Authentication failed — SWAMP_SERVER_TOKEN was not sent to http://d.test:9090 because SWAMP_SERVER_URL is not a valid http(s) or ws(s) URL; set SWAMP_SERVER_URL to http://d.test:9090 to send it, or run: swamp auth server-login --server http://d.test:9090",
    );
  } finally {
    resetWithheldTokenFiles();
  }
});

Deno.test("serverLoginHint: a datastore upstream withheld the token file from names only SWAMP_SERVE_URL", () => {
  resetWithheldTokenFiles();
  try {
    recordWithheldTokenFile("http://serve.test:9090", "env");
    assertEquals(
      serverLoginHint("http://serve.test:9090"),
      "Authentication failed — SWAMP_SERVER_TOKEN_FILE was not sent to http://serve.test:9090 because only .swamp.yaml names that address; set SWAMP_SERVE_URL to it to send it, or run: swamp auth server-login --server http://serve.test:9090",
    );
  } finally {
    resetWithheldTokenFiles();
  }
});

const HOST = "https://host.example";

Deno.test("serverLoginHint: a workspace with no host token names the sign-in to its host", () => {
  assertEquals(
    serverLoginHint("wss://host.example/w/team", {
      hostAddress: HOST,
      kind: "no-host-token",
    }),
    "Authentication failed — run: swamp auth server-login --server https://host.example (one sign-in to the host covers its workspaces)",
  );
  assertEquals(
    serverLoginHint("https://host.example/w/other"),
    "Authentication failed — run: swamp auth server-login --server https://host.example/w/other",
  );
});

Deno.test("serverLoginHint: a host token from SWAMP_SERVER_TOKEN says it is not used for workspaces", () => {
  assertEquals(
    serverLoginHint("https://host.example/w/team", {
      hostAddress: HOST,
      kind: "env-host-token",
    }),
    "Authentication failed — a host token from SWAMP_SERVER_TOKEN is not used to sign in to workspaces; run: swamp auth server-login --server https://host.example",
  );
});

Deno.test("serverLoginHint: an exchanged workspace token refused says to sign in to the host again", () => {
  const note = { hostAddress: HOST, kind: "exchanged-token" } as const;
  assertEquals(
    serverLoginHint("wss://host.example/w/team", note),
    "Authentication failed — the workspace refused the token from your host sign-in; sign in to the host again to replace it: swamp auth server-login --server https://host.example",
  );
  assertEquals(
    workspaceTokenRefusalHint(note),
    "Behind a host this is also how a workspace refusing your token reads; signing in to the host again replaces it: swamp auth server-login --server https://host.example",
  );
  assertEquals(
    workspaceTokenRefusalHint({ hostAddress: HOST, kind: "no-host-token" }),
    undefined,
  );
  assertEquals(workspaceTokenRefusalHint(undefined), undefined);
});

Deno.test("serverLoginHint: a withheld token file comes first and names the host for a workspace sign-in gap", () => {
  resetWithheldTokenFiles();
  try {
    recordWithheldTokenFile("https://host.example/w/team", "flag-or-env");
    assertEquals(
      serverLoginHint("https://host.example/w/team", {
        hostAddress: HOST,
        kind: "no-host-token",
      }),
      "Authentication failed — SWAMP_SERVER_TOKEN_FILE was not sent to https://host.example/w/team because only .swamp.yaml names that address; set SWAMP_SERVE_URL to it or pass --server to send it, or run: swamp auth server-login --server https://host.example",
    );
  } finally {
    resetWithheldTokenFiles();
  }
});

Deno.test("serverTokenRefusedHint: says the token was likely refused and names both fixes, or keeps a workspace's host remedy", () => {
  assertEquals(
    serverTokenRefusedHint("wss://serve.example.com/"),
    "Authentication failed — the server likely refused the token sent to wss://serve.example.com/; check the token, or run: swamp auth server-login --server wss://serve.example.com/",
  );
  assertEquals(
    serverTokenRefusedHint("wss://host.example/w/team", {
      hostAddress: HOST,
      kind: "exchanged-token",
    }),
    "Authentication failed — the workspace refused the token from your host sign-in; sign in to the host again to replace it: swamp auth server-login --server https://host.example",
  );
});

Deno.test("serverLoginHint: a host's token withheld from a workspace names the host to sign in to", () => {
  resetWithheldTokenFiles();
  try {
    const key = "https://host.example/w/team";
    recordWithheldTokenFile(
      key,
      { hostAddress: "https://host.example" },
      "SWAMP_SERVER_TOKEN",
    );
    const hint = serverLoginHint(key);
    assertStringIncludes(hint, "SWAMP_SERVER_TOKEN was not sent to");
    assertStringIncludes(hint, "it is for the host at https://host.example");
    assertEquals(
      hint.endsWith(
        "swamp auth server-login --server https://host.example",
      ),
      true,
    );
    assertEquals(hint.includes(".swamp.yaml"), false);
  } finally {
    resetWithheldTokenFiles();
  }
});
