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

import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { z } from "zod";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureRaw } from "../src/presentation/output/terminal_output_test_helpers.ts";
import * as schemas from "../src/serve/reply_schemas.ts";
import { createExtensionInfoRenderer } from "../src/presentation/renderers/extension_info.ts";
import { createServeReloadRenderer } from "../src/presentation/renderers/serve_reload.ts";
import { renderServerExtensionChange } from "../src/presentation/output/server_extension_change_output.ts";
import { renderMemberGet } from "../src/presentation/output/serve_member_output.ts";
import { MalformedServerReplyError } from "../src/cli/remote_run.ts";
import type { RequestResponseOptions } from "../src/cli/remote_run.ts";
import type {
  WorkspaceRequest,
  WorkspaceRequestDeps,
} from "../src/cli/serve_workspace_request.ts";
import { runServeWorkspaceCreate } from "../src/cli/commands/serve_workspace_create.ts";
import { runServeWorkspaceGet } from "../src/cli/commands/serve_workspace_get.ts";
import { runServeWorkspaceList } from "../src/cli/commands/serve_workspace_list.ts";
import { runServeWorkspaceResume } from "../src/cli/commands/serve_workspace_resume.ts";
import { runServeWorkspaceRm } from "../src/cli/commands/serve_workspace_rm.ts";
import { runServeWorkspaceSuspend } from "../src/cli/commands/serve_workspace_suspend.ts";

await initializeLogging({});

const content = { type: "t", name: "n" };
const methods = [{
  name: "m",
  arguments: [{ name: "a", type: "string", required: true }],
}];
const contentMetadata = {
  models: [{ fileName: "f", methods }],
  extensions: [{ extendsType: "t", methods }],
  workflows: [{ id: "i", name: "n" }],
  vaults: [content],
  datastores: [content],
  reports: [{ name: "n", description: "d", scope: "s" }],
  webhooks: [content],
  skills: [{ name: "n", description: "d" }],
};
const info = {
  name: "n",
  description: "d",
  platforms: [],
  labels: [],
  contentTypes: [],
  contentNames: [],
  dependencies: [],
  pullCount: 1,
  createdAt: "c",
  updatedAt: "u",
};

Deno.test("reply schemas: an extension's content metadata renders, and a list it reads the length of is required", () => {
  const reply = { data: { ...info, contentMetadata } };
  assert(schemas.ExtensionInfoReplySchema.safeParse(reply).success);
  captureRaw(() =>
    createExtensionInfoRenderer("log", true).handlers().completed({
      kind: "completed",
      data: reply.data as never,
    })
  );
  const { skills: _skills, ...withoutSkills } = contentMetadata;
  assert(
    !schemas.ExtensionInfoReplySchema.safeParse({
      data: { ...info, contentMetadata: withoutSkills },
    }).success,
  );
});

const serveReload = { status: "failed", reloadedCount: 0, errors: ["e"] };

Deno.test("reply schemas: an extension change reports serve's reload, whose errors it lists", () => {
  const replies: [z.ZodType, object][] = [
    [schemas.ExtensionInstallReplySchema, {
      entries: [],
      installed: 0,
      migrated: 0,
      upToDate: 0,
      failed: 0,
    }],
    [schemas.ExtensionRmReplySchema, {
      name: "n",
      version: "v",
      filesDeleted: 0,
      filesSkipped: 0,
      dirsRemoved: 0,
    }],
    [schemas.ExtensionUpdateReplySchema, {
      extensions: [{ name: "n", status: "updated" }],
      summary: {},
    }],
  ];
  for (const [schema, data] of replies) {
    assert(schema.safeParse({ data, serveReload }).success);
    const { errors: _errors, ...withoutErrors } = serveReload;
    assert(!schema.safeParse({ data, serveReload: withoutErrors }).success);
  }
  captureRaw(() =>
    renderServerExtensionChange(
      { serveReload: serveReload as never, reloadCommand: "c" },
      "log",
    )
  );
});

const instance = { instanceId: "i", lastSeenAt: "2026-01-01T00:00:00Z" };
const member = {
  name: "n",
  role: "member",
  status: "online",
  memberId: "m",
  joinedAt: "j",
  fingerprint: {
    swampVersion: "s",
    platform: "p",
    arch: "a",
    deploymentMode: "d",
    datastoreKind: "k",
    datastoreFormat: "f",
    authMode: "a",
  },
  instances: [],
};

Deno.test("reply schemas: a member's live check-ins render, each with its runtime or a null", () => {
  const runtime = {
    team: { role: "leader", nodes: 3 },
    startedAt: "s",
    ready: true,
  };
  const reply = {
    member: {
      ...member,
      live: {
        lastSeenAt: instance.lastSeenAt,
        instances: [{ ...instance, runtime }, { ...instance, runtime: null }],
      },
    },
    now: instance.lastSeenAt,
  };
  assert(schemas.MemberGetReplySchema.safeParse(reply).success);
  captureRaw(() => renderMemberGet(reply as never, "log"));

  const live = (more: object) => ({
    member: { ...member, live: { lastSeenAt: null, ...more } },
  });
  assert(
    !schemas.MemberGetReplySchema.safeParse(live({ instances: [instance] }))
      .success,
  );
  assert(
    !schemas.MemberGetReplySchema.safeParse({
      member: { ...member, live: { instances: [] } },
    }).success,
  );
});

Deno.test("reply schemas of doctor vaults and serve reload: a null where the command tests only for undefined is refused", () => {
  const vaults = (unregisteredDefaultVault: unknown) => ({
    data: {
      scanned: 0,
      findings: [],
      unresolved: [],
      fallbackWarning: {
        fallbackVault: "v",
        userVaults: ["v"],
        unregisteredDefaultVault,
        definitions: [],
      },
    },
  });
  assert(schemas.DoctorVaultsReplySchema.safeParse(vaults(undefined)).success);
  assert(!schemas.DoctorVaultsReplySchema.safeParse(vaults(null)).success);

  const reload = { reloadedCount: 0, errors: [] };
  assert(schemas.ServeReloadReplySchema.safeParse(reload).success);
  assert(
    !schemas.ServeReloadReplySchema.safeParse({ ...reload, auditSinks: null })
      .success,
  );
});

Deno.test("reply schemas: serve reload's settings report renders, and each list in it is required", () => {
  const settings = {
    applied: ["a"],
    needsRestart: [{ setting: "s", reason: "r" }],
    overridden: [{ setting: "s", by: "b" }],
  };
  const reply = { success: true, reloadedCount: 1, errors: [], settings };
  assert(schemas.ServeReloadReplySchema.safeParse(reply).success);
  captureRaw(() => createServeReloadRenderer("log").render(reply));
  const { overridden: _overridden, ...withoutOverridden } = settings;
  assert(
    !schemas.ServeReloadReplySchema.safeParse({
      ...reply,
      settings: withoutOverridden,
    }).success,
  );
});

Deno.test("MalformedServerReplyError: a refused join token reply never repeats the token", () => {
  const joinToken = "edge-1.do-not-print";
  const parsed = schemas.MemberTokenCreateReplySchema.safeParse({
    token: { memberName: 7, expiresAt: "e" },
    joinToken,
  });
  assert(!parsed.success);
  const error = new MalformedServerReplyError(
    "http://localhost:1",
    "federation.token.create",
    parsed.error.issues[0],
  );
  assert(!error.message.includes(joinToken), error.message);
});

Deno.test("serve workspace commands: each checks the root's reply against its schema", async () => {
  const schemasSent: unknown[] = [];
  const deps = (reply: unknown): WorkspaceRequestDeps => ({
    request: <T>(
      _options: RequestResponseOptions,
      _request: WorkspaceRequest,
      schema?: z.ZodType,
    ) => {
      schemasSent.push(schema);
      return Promise.resolve(reply as T);
    },
    resolveToken: () => Promise.resolve(undefined),
  });
  const options = { server: "https://host.example", yes: true };
  const summary = {
    name: "n",
    address: "a",
    wanted: "active",
    state: "ready",
    restarts: 0,
    reason: null,
  };
  const change = { data: { name: "n", wanted: "active", changedAt: null } };
  const original = console.log;
  console.log = () => {};
  try {
    await runServeWorkspaceCreate(
      options,
      "n",
      "json",
      deps({ data: { name: "n", address: "a", wanted: "suspended" } }),
    );
    await runServeWorkspaceList(
      options,
      "json",
      deps({ data: { workspaces: [summary] } }),
    );
    await runServeWorkspaceGet(options, "n", "json", deps({ data: summary }));
    await runServeWorkspaceSuspend(options, "n", "json", deps(change));
    await runServeWorkspaceResume(options, "n", "json", deps(change));
    await runServeWorkspaceRm(options, "n", "json", deps(change));
  } finally {
    console.log = original;
  }
  assertEquals(schemasSent.length, 6);
  const expected = [
    schemas.WorkspaceCreateReplySchema,
    schemas.WorkspaceListReplySchema,
    schemas.WorkspaceGetReplySchema,
    schemas.WorkspaceChangeReplySchema,
    schemas.WorkspaceChangeReplySchema,
    schemas.WorkspaceChangeReplySchema,
  ];
  expected.forEach((schema, i) => assertStrictEquals(schemasSent[i], schema));
});

Deno.test("reply schemas: serve hub's join-token-file flag is refused as null, which the unjoined hint would misread", () => {
  const link = {
    state: "unjoined",
    hubUrl: null,
    configuredHubUrl: "https://hub",
    hubName: null,
    memberName: null,
    joinedAt: null,
    instances: [],
  };
  const schema = schemas.HubLinkReplySchema;
  assert(schema.safeParse({ link }).success);
  assert(
    schema.safeParse({ link: { ...link, joinTokenFileSet: false } }).success,
  );
  assert(
    !schema.safeParse({ link: { ...link, joinTokenFileSet: null } }).success,
  );
});
