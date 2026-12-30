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
import { stripAnsiCode } from "@std/fmt/colors";
import type { ServerTokenCreateData } from "../../libswamp/access/token_create.ts";
import type {
  ServerTokenListData,
  ServerTokenListItem,
} from "../../libswamp/access/token_list.ts";
import type { ServerTokenRevealData } from "../../libswamp/access/token_reveal.ts";
import type { ServerTokenRotateData } from "../../libswamp/access/token_rotate.ts";
import {
  renderServerTokenCreate,
  renderServerTokenList,
  renderServerTokenReveal,
  renderServerTokenRevoke,
  renderServerTokenRotate,
} from "./access_token_output.ts";

function captureLogs(fn: () => void): string {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(logs.join("\n"));
}

const createData: ServerTokenCreateData = {
  name: "swamp-ui",
  principalId: "user:sntxrr",
  expiresAt: "2027-08-07T00:00:00Z",
  vaultRef: { vaultName: "serve-local", secretKey: "server-token-swamp-ui" },
};

const rotateData: ServerTokenRotateData = {
  name: "swamp-ui",
  principalId: "user:sntxrr",
  expiresAt: "2027-08-07T00:00:00Z",
  vaultRef: { vaultName: "serve-local", secretKey: "server-token-swamp-ui" },
};

const revealData: ServerTokenRevealData = {
  name: "swamp-ui",
  token: "swamp-ui.abc123secret",
  expired: false,
  vaultRef: { vaultName: "serve-local", secretKey: "server-token-swamp-ui" },
};

Deno.test("renderServerTokenCreate: hint uses access token reveal", () => {
  const output = captureLogs(() => renderServerTokenCreate(createData, "log"));
  assertStringIncludes(output, "swamp access token reveal swamp-ui --yes");
});

Deno.test("renderServerTokenRotate: hint uses access token reveal", () => {
  const output = captureLogs(() => renderServerTokenRotate(rotateData, "log"));
  assertStringIncludes(output, "swamp access token reveal swamp-ui --yes");
});

Deno.test("renderServerTokenReveal: log mode shows token credential", () => {
  const output = captureLogs(() => renderServerTokenReveal(revealData, "log"));
  assertStringIncludes(output, "swamp-ui.abc123secret");
  assertStringIncludes(output, "Store this token securely");
});

Deno.test("renderServerTokenReveal: json mode outputs name and token", () => {
  const output = captureLogs(() => renderServerTokenReveal(revealData, "json"));
  const parsed = JSON.parse(output);
  assertEquals(parsed.name, "swamp-ui");
  assertEquals(parsed.token, "swamp-ui.abc123secret");
});

Deno.test("renderServerTokenReveal: json mode excludes vault ref", () => {
  const output = captureLogs(() => renderServerTokenReveal(revealData, "json"));
  const parsed = JSON.parse(output);
  assertEquals(parsed.vaultRef, undefined);
});

Deno.test("renderServerTokenReveal: log mode shows expiry warning when expired", () => {
  const expiredData: ServerTokenRevealData = {
    ...revealData,
    expired: true,
  };
  const output = captureLogs(() => renderServerTokenReveal(expiredData, "log"));
  assertStringIncludes(output, "this token has expired");
});

Deno.test("renderServerTokenCreate: the reveal hint keeps the command's --server", () => {
  const output = captureLogs(() =>
    renderServerTokenCreate(createData, "log", " --server wss://serve.example")
  );
  assertStringIncludes(
    output,
    `swamp access token reveal ${createData.name} --server wss://serve.example --yes`,
  );
});

Deno.test("renderServerTokenRotate: the reveal hint keeps the command's --repo-dir", () => {
  const output = captureLogs(() =>
    renderServerTokenRotate(rotateData, "log", " --repo-dir /srv/team")
  );
  assertStringIncludes(
    output,
    `swamp access token reveal ${rotateData.name} --repo-dir /srv/team --yes`,
  );
});

function listData(
  ...tokens: Partial<ServerTokenListItem>[]
): ServerTokenListData {
  return {
    count: tokens.length,
    tokens: tokens.map((token) => ({
      name: "my-ui",
      definitionId: "def-a",
      resolution: "current",
      state: "active",
      effectiveState: "active",
      principalId: "user:me",
      principalEmail: "user:me",
      createdAt: "2026-08-07T00:00:00Z",
      expiresAt: "2027-08-07T00:00:00Z",
      ...token,
    })),
  };
}

Deno.test("renderServerTokenList: shows no ids while every name has one token login reaches", () => {
  const output = captureLogs(() =>
    renderServerTokenList(listData({}, { name: "other" }), "log")
  );
  assertEquals(output.includes("def-a"), false);
  assertEquals(output.includes("LOGIN"), false);
});

Deno.test("renderServerTokenList: a shadowed token shows its id and the command that revokes it", () => {
  const output = captureLogs(() =>
    renderServerTokenList(
      listData({}, { definitionId: "def-b", resolution: "shadowed" }),
      "log",
      " --server ws://localhost:9090",
    )
  );
  assertStringIncludes(output, "def-b");
  assertStringIncludes(
    output,
    "swamp access token revoke <id> --server ws://localhost:9090",
  );
});

Deno.test("renderServerTokenList: an orphaned token is explained without a revoke command", () => {
  const output = captureLogs(() =>
    renderServerTokenList(listData({ resolution: "orphaned" }), "log")
  );
  assertStringIncludes(output, "orphaned: the token has no definition");
  assertEquals(output.includes("access token revoke"), false);
});

Deno.test("renderServerTokenList: a reply without ids or resolutions still renders", () => {
  const output = captureLogs(() =>
    renderServerTokenList(
      listData(
        { definitionId: undefined, resolution: undefined },
        { definitionId: undefined, resolution: undefined },
      ),
      "log",
    )
  );
  assertStringIncludes(output, "my-ui");
});

Deno.test("renderServerTokenList: a shadowed token that is already revoked gets no revoke command", () => {
  const output = captureLogs(() =>
    renderServerTokenList(
      listData({
        definitionId: "def-b",
        resolution: "shadowed",
        effectiveState: "revoked",
      }),
      "log",
    )
  );
  assertStringIncludes(output, "shadowed");
  assertEquals(output.includes("access token revoke"), false);
});

Deno.test("renderServerTokenRevoke: names the id only when login reaches another definition", () => {
  const render = (
    resolution: "current" | "shadowed",
    alreadyRevoked = false,
  ) =>
    captureLogs(() =>
      renderServerTokenRevoke({
        name: "my-ui",
        definitionId: "def-b",
        resolution,
        state: "revoked",
        alreadyRevoked,
      }, "log")
    );
  assertStringIncludes(render("shadowed"), "def-b");
  assertStringIncludes(render("shadowed", true), "def-b");
  assertEquals(render("current").includes("def-b"), false);
});
