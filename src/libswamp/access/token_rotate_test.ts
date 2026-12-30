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
import { collect } from "../testing.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { createLibSwampContext } from "../context.ts";
import type { ModelMethodRunEvent } from "../models/run.ts";
import {
  serverTokenRotate,
  type ServerTokenRotateDeps,
  type ServerTokenRotateEvent,
} from "./token_rotate.ts";

const EXPIRES_AT = "2026-07-18T00:00:00.000Z";

function rotateEvents(
  name: string,
  attributes?: Record<string, unknown>,
): ModelMethodRunEvent[] {
  return [
    { kind: "validating_inputs" },
    {
      kind: "completed",
      run: {
        modelId: name,
        modelName: name,
        modelType: "swamp/server-token",
        methodName: "rotate",
        status: "succeeded",
        outputId: "output-1",
        dataArtifacts: [
          {
            id: "data-1",
            name: "token-main",
            path: `/data/${name}/token-main`,
            attributes: attributes ?? {
              name,
              state: "active",
              principalId: "user:sarah",
              principalEmail: "sarah@example.com",
              createdAt: "2026-06-19T00:00:00.000Z",
              expiresAt: EXPIRES_AT,
              vaultName: "main-vault",
              secretKey: `server-token-${name}`,
            },
          },
        ],
      },
    },
  ];
}

function makeDeps(
  overrides?: Partial<ServerTokenRotateDeps>,
): ServerTokenRotateDeps {
  return {
    listVaultNames: () => Promise.resolve(["main-vault", "backup-vault"]),
    resolveToken: (name) =>
      Promise.resolve({
        kind: "found",
        id: `def-${name}`,
        name,
        resolution: "current",
      }),
    runRotate: async function* (input) {
      for (const event of rotateEvents(input.token.name)) {
        yield await Promise.resolve(event);
      }
    },
    ...overrides,
  };
}

Deno.test("serverTokenRotate: rotates and yields vault ref without plaintext", async () => {
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), makeDeps(), {
      name: "sarah-token",
    }),
  );

  assertEquals(events[0], { kind: "rotating", name: "sarah-token" });
  const completed = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data, {
    name: "sarah-token",
    principalId: "user:sarah",
    expiresAt: EXPIRES_AT,
    vaultRef: {
      vaultName: "main-vault",
      secretKey: "server-token-sarah-token",
    },
  });
});

Deno.test("serverTokenRotate: passes durationMs to the model method", async () => {
  let receivedDuration: number | undefined;
  const deps = makeDeps({
    runRotate: async function* (input) {
      receivedDuration = input.durationMs;
      for (const event of rotateEvents(input.token.name)) {
        yield await Promise.resolve(event);
      }
    },
  });
  await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, {
      name: "tok",
      durationMs: 60_000,
    }),
  );
  assertEquals(receivedDuration, 60_000);
});

Deno.test("serverTokenRotate: enriches model_not_found error", async () => {
  const deps = makeDeps({
    runRotate: async function* () {
      await Promise.resolve();
      yield {
        kind: "error",
        error: {
          code: "model_not_found",
          message: "Model not found",
        },
      } as ModelMethodRunEvent;
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "missing" }),
  );
  const error = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "Server token 'missing' not found");
  assertStringIncludes(error.error.message, "swamp access token list");
});

Deno.test("serverTokenRotate: forwards other method errors", async () => {
  const deps = makeDeps({
    runRotate: async function* () {
      await Promise.resolve();
      yield {
        kind: "error",
        error: {
          code: "method_execution_failed",
          message: "does not exist",
        },
      } as ModelMethodRunEvent;
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "tok" }),
  );
  const error = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "does not exist");
});

Deno.test("serverTokenRotate: errors when token record is missing from result", async () => {
  const deps = makeDeps({
    runRotate: async function* (input) {
      yield await Promise.resolve(
        {
          kind: "completed",
          run: {
            modelId: input.token.name,
            modelName: input.token.name,
            modelType: "swamp/server-token",
            methodName: "rotate",
            status: "succeeded",
            outputId: "output-1",
            dataArtifacts: [],
          },
        } satisfies ModelMethodRunEvent,
      );
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "tok" }),
  );
  const error = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "token-main");
});

Deno.test("serverTokenRotate: passes vaultName override to the model method", async () => {
  let receivedVault: string | undefined;
  const deps = makeDeps({
    runRotate: async function* (input) {
      receivedVault = input.vaultName;
      for (
        const event of rotateEvents(input.token.name, {
          name: input.token.name,
          state: "active",
          principalId: "user:sarah",
          principalEmail: "sarah@example.com",
          createdAt: "2026-06-19T00:00:00.000Z",
          expiresAt: EXPIRES_AT,
          vaultName: "backup-vault",
          secretKey: `server-token-${input.token.name}`,
        })
      ) {
        yield await Promise.resolve(event);
      }
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, {
      name: "tok",
      vaultName: "backup-vault",
    }),
  );
  assertEquals(receivedVault, "backup-vault");
  const completed = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.vaultRef.vaultName, "backup-vault");
});

Deno.test("serverTokenRotate: uses existing vault when no override provided", async () => {
  let receivedVault: string | undefined;
  const deps = makeDeps({
    runRotate: async function* (input) {
      receivedVault = input.vaultName;
      for (const event of rotateEvents(input.token.name)) {
        yield await Promise.resolve(event);
      }
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, {
      name: "tok",
    }),
  );
  assertEquals(receivedVault, undefined);
  const completed = events[1] as Extract<
    ServerTokenRotateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.vaultRef.vaultName, "main-vault");
});

Deno.test("serverTokenRotate: errors when requested vault does not exist", async () => {
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), makeDeps(), {
      name: "tok",
      vaultName: "nonexistent-vault",
    }),
  );
  assertEquals(events.length, 1);
  const error = events[0] as Extract<
    ServerTokenRotateEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertStringIncludes(error.error.message, "Vault 'nonexistent-vault'");
  assertStringIncludes(error.error.message, "not configured");
  assertStringIncludes(error.error.message, "main-vault");
});

Deno.test("serverTokenRotate: refuses a name with no server token and runs nothing", async () => {
  let ran = false;
  const deps = makeDeps({
    resolveToken: () => Promise.resolve({ kind: "missing" }),
    // deno-lint-ignore require-yield
    runRotate: async function* () {
      ran = true;
      await Promise.resolve();
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "wrk-only" }),
  );

  assertEquals(ran, false);
  assertEquals(events[events.length - 1], {
    kind: "error",
    error: {
      code: "model_not_found",
      message: "Server token 'wrk-only' not found. " +
        "Use 'swamp access token list' to see existing tokens.",
    },
  });
});

Deno.test("serverTokenRotate: runs rotate on the resolved definition", async () => {
  const definitionId = "3f1c2a4e-8b9d-4c6e-9a7f-1b2c3d4e5f60";
  const ranWith: string[] = [];
  const deps = makeDeps({
    resolveToken: () =>
      Promise.resolve({
        kind: "found",
        id: definitionId,
        name: "resolved-name",
        resolution: "current",
      }),
    runRotate: async function* (input) {
      ranWith.push(`${input.token.id}/${input.token.name}`);
      for (const event of rotateEvents("adam-token")) {
        yield await Promise.resolve(event);
      }
    },
  });
  await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "adam-token" }),
  );

  assertEquals(ranWith, [`${definitionId}/resolved-name`]);
});

Deno.test("serverTokenRotate: an unreadable vault file refuses a vault that did not load with its code and rotates nothing", async () => {
  let rotated = 0;
  const service = new VaultService();
  service.registerVault({ name: "backup-vault", type: "mock", config: {} });
  service.recordConfigFailure(new Error("bad file"));
  const deps = makeDeps({
    vaultRefusal: (requested) => service.unloadedVaultRefusal(requested),
    runRotate: async function* (input) {
      rotated++;
      for (const event of rotateEvents(input.token.name)) {
        yield await Promise.resolve(event);
      }
    },
  });
  const run = (vaultName?: string) =>
    collect<ServerTokenRotateEvent>(
      serverTokenRotate(createLibSwampContext(), deps, {
        name: "tok",
        vaultName,
      }),
    );

  const events = await run("broken");
  assertEquals(events.length, 1);
  const error = events[0] as Extract<ServerTokenRotateEvent, { kind: "error" }>;
  assertEquals(error.error.code, "vault_config_unreadable");
  assertEquals(rotated, 0);

  for (const loaded of ["backup-vault", undefined]) {
    assertEquals((await run(loaded)).at(-1)?.kind, "completed");
  }
  assertEquals(rotated, 2);
});

Deno.test("serverTokenRotate: refuses a token login does not reach and runs nothing", async () => {
  let ran = false;
  const deps = makeDeps({
    resolveToken: () =>
      Promise.resolve({
        kind: "found",
        id: "def-1",
        name: "my-ui",
        resolution: "shadowed",
      }),
    // deno-lint-ignore require-yield
    runRotate: async function* () {
      ran = true;
      await Promise.resolve();
    },
  });
  const events = await collect<ServerTokenRotateEvent>(
    serverTokenRotate(createLibSwampContext(), deps, { name: "my-ui" }),
  );
  const error = events[1] as Extract<ServerTokenRotateEvent, { kind: "error" }>;
  assertEquals(error.error.code, "token_shadowed");
  assertStringIncludes(
    error.error.message,
    "swamp access token revoke def-1",
  );
  assertEquals(ran, false);
});
