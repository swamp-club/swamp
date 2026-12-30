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

import "../src/domain/models/models.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { Data } from "../src/domain/data/mod.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  type ServerToken,
} from "../src/domain/models/access/server_token_model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../src/domain/vaults/control_plane_vault_provider.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  createServerTokenListDeps,
  serverTokenList,
  type ServerTokenListItem,
} from "../src/libswamp/access/token_list.ts";
import { createServerTokenRunDeps } from "../src/libswamp/access/run_deps.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  handleAccessTokenMint,
  handleAccessTokenRevoke,
  handleAccessTokenRotate,
} from "../src/serve/handlers/access_handlers.ts";
import {
  type ConnectionContext,
  setConnectionToken,
  terminateTokenSessions,
} from "../src/serve/handlers/shared.ts";
import {
  readServerTokenRecord,
  readServerTokenRecordOf,
} from "../src/serve/token_auth.ts";

await initializeLogging({});

const NAME = "my-ui";
const FIRST = "00000000-0000-4000-8000-000000000001";
const LAST = "ffffffff-ffff-4fff-bfff-ffffffffffff";

interface Reply {
  type: string;
  payload?: { data: Record<string, unknown> };
  error?: { code: string; message: string };
}

interface Fixture {
  ctx: ConnectionContext;
  repoDir: string;
  repoContext: RepositoryContext;
}

async function withServeRepo(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-token-shared-" });
  const repoContext = createRepositoryContext({ repoDir });
  try {
    const version = "20260101.120000.0";
    await collect(
      repoInit(createLibSwampContext(), createRepoInitDeps(version), {
        path: repoDir,
        force: false,
        version,
        tools: [],
      }),
    );
    const provider = new ControlPlaneVaultProvider(
      new FileSystemControlPlaneStore(swampPath(repoDir)),
    );
    await provider.initialize();
    VaultService.registerGlobalProvider(
      TOKEN_SECRETS_VAULT_NAME,
      "control_plane",
      provider,
    );
    const ctx = {
      repoDir,
      repoContext,
      datastoreConfig: { type: "filesystem", path: swampPath(repoDir) },
      datastoreResolver: {},
      authConfig: { mode: "none" },
    } as unknown as ConnectionContext;
    await fn({ ctx, repoDir, repoContext });
  } finally {
    VaultService.unregisterGlobalProvider(TOKEN_SECRETS_VAULT_NAME);
    repoContext.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

async function send(
  run: (socket: WebSocket) => Promise<void>,
): Promise<Reply> {
  const sent: string[] = [];
  await run({
    readyState: WebSocket.OPEN,
    send: (data: string) => sent.push(data),
    close() {},
  } as unknown as WebSocket);
  assertEquals(sent.length, 1);
  return JSON.parse(sent[0]);
}

const mint = (f: Fixture, principalId: string) =>
  send((socket) =>
    handleAccessTokenMint(
      socket,
      f.ctx,
      "req",
      {
        name: NAME,
        principalId,
        principalEmail: `${principalId}@example.com`,
        durationMs: 3_600_000,
      },
      new AbortController(),
      null,
    )
  );

const revoke = (f: Fixture, name: string) =>
  send((socket) =>
    handleAccessTokenRevoke(
      socket,
      f.ctx,
      "req",
      { name },
      new AbortController(),
      null,
    )
  );

const rotate = (f: Fixture, name: string) =>
  send((socket) =>
    handleAccessTokenRotate(
      socket,
      f.ctx,
      "req",
      { name },
      new AbortController(),
      null,
    )
  );

async function list(f: Fixture): Promise<ServerTokenListItem[]> {
  const events = await collect(
    serverTokenList(
      createLibSwampContext(),
      createServerTokenListDeps(f.repoContext),
    ),
  );
  const last = events[events.length - 1];
  assert(last.kind === "completed", JSON.stringify(last));
  return last.data.tokens;
}

/** both definitions in files named by id, and only one of them minted */
async function shareName(f: Fixture, emptyId: string): Promise<string> {
  assertEquals((await mint(f, "user:me")).type, "access.token.mint");
  const minted = await f.repoContext.definitionRepo.findByName(
    SERVER_TOKEN_MODEL_TYPE,
    NAME,
  );
  assertExists(minted);
  const dir = join(
    f.repoContext.autoDefinitionsDir,
    SERVER_TOKEN_MODEL_TYPE.toDirectoryPath(),
  );
  const text = await Deno.readTextFile(join(dir, `${NAME}.yaml`));
  await Deno.rename(join(dir, `${NAME}.yaml`), join(dir, `${minted.id}.yaml`));
  await Deno.writeTextFile(
    join(dir, `${emptyId}.yaml`),
    text.replaceAll(minted.id, emptyId),
  );
  return minted.id;
}

/** mints under one definition the way running the method directly does */
async function mintMethod(f: Fixture, id: string): Promise<void> {
  const events = await collect(
    modelMethodRun(
      createLibSwampContext(),
      await createServerTokenRunDeps(f.repoDir, f.repoContext, {
        definitionType: SERVER_TOKEN_MODEL_TYPE,
      }),
      {
        modelIdOrName: id,
        byId: true,
        methodName: "mint",
        inputs: {
          principalId: "user:retired",
          principalEmail: "retired@example.com",
          vaultName: TOKEN_SECRETS_VAULT_NAME,
        },
        lastEvaluated: false,
      },
    ),
  );
  assertEquals(events[events.length - 1].kind, "completed");
}

function openSession(createdAt: string): { closed: () => number } {
  let closes = 0;
  const socket = {
    readyState: WebSocket.OPEN,
    send() {},
    close: () => void closes++,
  } as unknown as WebSocket;
  setConnectionToken(socket, {
    name: NAME,
    createdAt,
    principalId: "user:me",
  });
  return { closed: () => closes };
}

function closeSessions(): void {
  terminateTokenSessions(NAME, {
    code: 1000,
    reason: "test cleanup",
    cause: "revoked",
    initiatedBy: "system",
  });
}

for (const [order, emptyId] of [["first", FIRST], ["last", LAST]] as const) {
  Deno.test(`shared token name: revoke reaches the token when the empty definition sorts ${order}`, async () => {
    await withServeRepo(async (f) => {
      const id = await shareName(f, emptyId);
      const [row] = await list(f);
      assertEquals(row.definitionId, id);
      assertEquals(row.resolution, order === "first" ? "shadowed" : "current");

      const reply = await revoke(f, NAME);
      assertEquals(reply.type, "access.token.revoke", JSON.stringify(reply));
      assertEquals(reply.payload?.data.definitionId, id);
      assertEquals((await list(f)).map((t) => t.state), ["revoked"]);

      const again = await revoke(f, NAME);
      assertEquals(again.payload?.data.alreadyRevoked, true);
    });
  });
}

Deno.test("shared token name: mint is refused while the hidden token is live, and works once it is revoked", async () => {
  await withServeRepo(async (f) => {
    const id = await shareName(f, FIRST);

    const refused = await mint(f, "user:retired");
    assertStringIncludes(refused.error?.message ?? "", "already exists");
    assertEquals((await list(f)).length, 1);

    assertEquals((await revoke(f, id)).type, "access.token.revoke");
    assertEquals((await mint(f, "user:retired")).type, "access.token.mint");
    assertEquals(
      (await readServerTokenRecord(f.repoContext, NAME)).principalId,
      "user:retired",
    );
    assertEquals((await revoke(f, NAME)).payload?.data.definitionId, FIRST);
    assertEquals((await list(f)).map((t) => t.state), ["revoked", "revoked"]);
  });
});

Deno.test("shared token name: rotate refuses the hidden token and leaves it as it was", async () => {
  await withServeRepo(async (f) => {
    const id = await shareName(f, FIRST);
    const reply = await rotate(f, NAME);
    assertStringIncludes(
      reply.error?.message ?? "",
      `swamp access token revoke ${id}`,
    );
    assertEquals((await list(f)).map((t) => t.state), ["active"]);
  });
});

Deno.test("shared token name: two live tokens are told apart by id, and revoking the hidden one ends only its own sessions", async () => {
  await withServeRepo(async (f) => {
    const id = await shareName(f, FIRST);
    await mintMethod(f, FIRST);

    const refused = await revoke(f, NAME);
    assertStringIncludes(refused.error?.message ?? "", id);
    assertStringIncludes(refused.error?.message ?? "", FIRST);
    assertEquals((await list(f)).map((t) => t.state), ["active", "active"]);

    const hidden = await readServerTokenRecordOf(f.repoContext, id);
    assertExists(hidden);
    const hiddenSession = openSession(hidden.createdAt);
    const session = openSession(
      (await readServerTokenRecord(f.repoContext, NAME)).createdAt,
    );
    try {
      assertEquals(
        (await revoke(f, id)).payload?.data.resolution,
        "shadowed",
      );
      assertEquals(hiddenSession.closed(), 1);
      assertEquals(session.closed(), 0);

      assertEquals((await revoke(f, FIRST)).type, "access.token.revoke");
      assertEquals(session.closed(), 1);
    } finally {
      closeSessions();
    }
  });
});

Deno.test("shared token name: a token of another namespace with the name is neither listed nor revoked", async () => {
  await withServeRepo(async (f) => {
    assertEquals((await mint(f, "user:me")).type, "access.token.mint");
    const own = await f.repoContext.definitionRepo.findByName(
      SERVER_TOKEN_MODEL_TYPE,
      NAME,
    );
    assertExists(own);
    const foreignId = crypto.randomUUID();
    const query = f.repoContext.dataQueryService.query.bind(
      f.repoContext.dataQueryService,
    );
    const foreign: RepositoryContext = createRepositoryContext({
      repoDir: f.repoDir,
      namespace: "team-b",
    });
    try {
      const record: ServerToken = await readServerTokenRecord(
        f.repoContext,
        NAME,
      );
      await runInRootUnitOfWork(foreign, { flush: undefined }, async () => {
        await foreign.unifiedDataRepo.save(
          SERVER_TOKEN_MODEL_TYPE,
          foreignId,
          Data.create({
            name: "token-main",
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 10,
            tags: { type: "resource", modelName: NAME, specName: "token" },
            ownerDefinition: {
              ownerType: "model-method",
              ownerRef: `${SERVER_TOKEN_MODEL_TYPE.normalized}:${NAME}`,
            },
          }),
          new TextEncoder().encode(JSON.stringify(record)),
        );
      });
      const seen = await query(
        `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && name == "token-main"`,
      ) as Array<{ modelId: string }>;
      assert(
        seen.some((r) => r.modelId === foreignId),
        "the catalog must hold the other namespace's record for this to test anything",
      );

      assertEquals((await list(f)).map((t) => t.definitionId), [own.id]);
      assertEquals((await revoke(f, NAME)).payload?.data.definitionId, own.id);
    } finally {
      foreign.catalogStore.close();
    }
  });
});

Deno.test("shared token name: a definition that is not a server token is never the answer for its id", async () => {
  await withServeRepo(async (f) => {
    const other = Definition.create({
      name: "cost",
      version: 1,
      tags: {},
      globalArguments: {},
    });
    await f.repoContext.definitionRepo.save(
      ModelType.create("test/other"),
      other,
    );
    assertStringIncludes(
      (await revoke(f, other.id)).error?.message ?? "",
      "not found",
    );
  });
});
