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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { UserError } from "../src/domain/errors.ts";
import * as schemas from "../src/serve/reply_schemas.ts";

await initializeLogging({});

const delegation = (external: object) => ({
  data: {
    delegations: [{
      id: "i",
      integrationId: "n",
      state: "issued",
      external,
      club: {},
    }],
  },
});

Deno.test("reply schemas: a delegation's external user is required in full once it names a user id", () => {
  const schema = schemas.DelegationListReplySchema;
  const full = {
    userId: "u",
    display: "d",
    platform: "slack",
    teamId: "t",
    workspace: "w",
  };
  assert(schema.safeParse(delegation(full)).success);
  assert(schema.safeParse(delegation({ userId: "" })).success);
  assert(schema.safeParse(delegation({ userId: null })).success);
  for (const key of ["display", "platform", "teamId", "workspace"]) {
    const { [key as keyof typeof full]: _, ...rest } = full;
    assert(!schema.safeParse(delegation(rest)).success, key);
  }
});

Deno.test("reply schemas: a null where an access command tests only for undefined is refused", () => {
  const check = {
    subject: "s",
    action: "run",
    resource: "workflow:w",
    decisions: [],
  };
  const { AccessCheckReplySchema, AccessCanIReplySchema } = schemas;
  assert(AccessCheckReplySchema.safeParse(check).success);
  assert(!AccessCheckReplySchema.safeParse({ ...check, method: null }).success);
  assert(
    !AccessCanIReplySchema.safeParse({
      principal: "p",
      decisions: [],
      approveRequiresExplicitGrant: null,
    }).success,
  );
  const revoke = { data: { name: "n", disconnectedWorkers: null } };
  assert(!schemas.WorkerTokenRevokeReplySchema.safeParse(revoke).success);
});

Deno.test("reply schemas: a worker token rotation names the old token's expiry or null, never leaves it out", () => {
  const data = {
    name: "n",
    token: "t",
    expiresAt: "e",
    rotated: [],
    notRotated: [],
  };
  const schema = schemas.WorkerTokenRotateReplySchema;
  assert(
    schema.safeParse({ data: { ...data, predecessorExpiresAt: null } })
      .success,
  );
  assert(!schema.safeParse({ data }).success);
});

Deno.test("reply schemas: a worker prune preview needs its prunable list, and a prune its counts", () => {
  const counts = {
    workersDeleted: 0,
    workersFailed: 0,
    bindingsPruned: 0,
    tokensCleaned: 0,
  };
  assert(
    !schemas.WorkerPrunePreviewReplySchema.safeParse({ data: counts })
      .success,
  );
  assert(
    !schemas.WorkerPruneReplySchema.safeParse({ data: { prunable: [] } })
      .success,
  );
});

function payloadServer(payload: Record<string, unknown>) {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const request = JSON.parse(event.data as string) as {
          type: string;
          id: string;
        };
        socket.send(
          JSON.stringify({ type: request.type, id: request.id, payload }),
        );
      };
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
}

Deno.test({
  name:
    "worker token rotate: a reply it cannot read keeps its code and says how to read the token",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = payloadServer({ data: { name: "n" } });
    try {
      const { workerTokenRotateCommand } = await import(
        "../src/cli/commands/worker_token_rotate.ts"
      );
      const root = new Command().command("rotate", workerTokenRotateCommand);
      const error = await assertRejects(
        () =>
          root.parse([
            "rotate",
            "n",
            "--server",
            server.url,
            "--token",
            "test.token",
          ]),
        UserError,
      );
      assertEquals(error.code, "malformed_server_reply");
      assert(error.message.includes("swamp worker token reveal n"));
      // a rotation-only caller cannot reveal, so it is told the other way back
      assert(error.message.includes("rotate again"));
    } finally {
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "worker token create: a reply it cannot read keeps its code and says how to read the token",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const server = payloadServer({ data: { name: "n" } });
    try {
      const { workerTokenCreateCommand } = await import(
        "../src/cli/commands/worker_token_create.ts"
      );
      const root = new Command().command("create", workerTokenCreateCommand);
      const error = await assertRejects(
        () =>
          root.parse([
            "create",
            "n",
            "--duration",
            "1h",
            "--server",
            server.url,
            "--token",
            "test.token",
          ]),
        UserError,
      );
      assertEquals(error.code, "malformed_server_reply");
      assert(error.message.includes("swamp worker token reveal n"));
    } finally {
      await server.shutdown();
    }
  },
});
