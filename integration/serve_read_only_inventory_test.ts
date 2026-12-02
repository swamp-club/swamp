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
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const READ_INVENTORY = [
  grant({
    actions: ["read"],
    resource: { kind: "access", pattern: "token" },
  }),
  grant({
    actions: ["read"],
    resource: { kind: "access", pattern: "worker" },
  }),
  grant({
    actions: ["read"],
    resource: { kind: "access", pattern: "swamp/app-approval" },
  }),
];

const APPLY_UPDATES = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "swamp/extension-update" },
});

const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

function refused(frames: Frame[]): boolean {
  return errorFrame(frames)?.error?.code === "unauthorized";
}

async function answers(
  grants: ReturnType<typeof grant>[],
  type: string,
  payload?: Record<string, unknown>,
): Promise<Frame[]> {
  let frames: Frame[] = [];
  await withServeRepo(async (repo) => {
    frames = await sendRequest(
      createServeCtx(repo, grants),
      { type, id: crypto.randomUUID(), ...(payload ? { payload } : {}) },
    );
  });
  return frames;
}

Deno.test("read-only inventory: read grants list tokens and workers through serve", async () => {
  for (const type of ["access.token.list", "worker.list"]) {
    const frames = await answers(READ_INVENTORY, type, {});
    assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    assert(frames.some((frame) => frame.type === type), JSON.stringify(frames));
  }
});

Deno.test("read-only inventory: read grants manage nothing", async () => {
  const cases: [string, Record<string, unknown> | undefined][] = [
    ["access.token.reveal", { name: "ci" }],
    ["access.token.revoke", { name: "ci" }],
    ["worker.queue.list", undefined],
    ["worker.token.list", {}],
    ["app.approve", { name: "@acme/cost" }],
    ["app.revoke", { name: "@acme/cost" }],
    ["serve.reload", undefined],
  ];
  for (const [type, payload] of cases) {
    assert(refused(await answers(READ_INVENTORY, type, payload)), type);
  }
});

Deno.test("read-only inventory: an access:* admin still lists tokens and workers", async () => {
  for (const type of ["access.token.list", "worker.list"]) {
    assertEquals(errorFrame(await answers([ADMIN], type, {})), undefined);
  }
});

Deno.test("read-only inventory: an explicit deny on access:token beats an access:* admin", async () => {
  const deny = grant({
    effect: "deny",
    actions: ["read"],
    resource: { kind: "access", pattern: "token" },
  });
  assert(refused(await answers([ADMIN, deny], "access.token.list", {})));
});

Deno.test("extension update grant: checks for updates through serve without model-kind admin", async () => {
  const frames = await answers([APPLY_UPDATES], "extension.update", {
    checkOnly: true,
  });
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  assert(
    frames.some((frame) => frame.type === "extension.update"),
    JSON.stringify(frames),
  );
});

Deno.test("extension update grant: adds and removes no extension", async () => {
  for (
    const type of ["extension.pull", "extension.install", "extension.rm"]
  ) {
    const payload = type === "extension.install"
      ? undefined
      : { extensionName: "@acme/thing" };
    assert(refused(await answers([APPLY_UPDATES], type, payload)), type);
  }
});
