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
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { handleModelMethodRun } from "../src/serve/handlers/model_handlers.ts";
import type { ModelMethodRunPayload } from "../src/serve/protocol.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";
import { createVault } from "./serve_run_vault_scope_harness.ts";

await initializeLogging({});

const SECRET = "madeup-Hq27-value";

for (const detached of [true, false]) {
  Deno.test({
    // a detached run's timers outlive the request
    sanitizeOps: false,
    sanitizeResources: false,
    name:
      `run output: a client that asks serve for an unmasked run still gets it masked (detached: ${detached})`,
    fn: () =>
      withServeRepo(async (repo) => {
        const type = ModelType.create(`test/asks-${crypto.randomUUID()}`);
        const Setting = z.object({ setting: z.string() });
        modelRegistry.register({
          type,
          version: "2026.12.30.1",
          resources: {
            out: {
              description: "what the method was given",
              schema: Setting,
              lifetime: "infinite",
              garbageCollection: 5,
            },
          },
          methods: {
            save: {
              description: "stores its argument",
              arguments: Setting,
              execute: async (args: z.infer<typeof Setting>, context) => ({
                dataHandles: [await context.writeResource!("out", "out", args)],
              }),
            },
          },
        });
        try {
          await createVault(repo.repoDir, "same", SECRET);
          await repo.repoContext.definitionRepo.save(
            type,
            Definition.create({ name: "asked" }),
          );
          const payload = {
            modelIdOrName: "asked",
            methodName: "save",
            inputs: { setting: "${{ vault.get('same', 'password') }}" },
            unmasked: true,
          } as ModelMethodRunPayload;
          const isMasked = (shown: string) => {
            assertStringIncludes(shown, `"setting":"***"`);
            assert(!shown.includes(SECRET), shown);
          };

          const frames = await sendRequest(
            createServeCtx(repo, undefined, { detached }),
            // both places a client could put it
            {
              type: "model.method.run",
              id: "asked",
              payload,
              unmasked: true,
            } as unknown as Parameters<typeof sendRequest>[1],
          );
          assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
          isMasked(JSON.stringify(frames));

          // past the request schema, which drops a field it does not know
          const sent: string[] = [];
          const socket = {
            readyState: WebSocket.OPEN,
            send: (data: string) => void sent.push(data),
            close: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as WebSocket;
          await handleModelMethodRun(
            socket,
            createServeCtx(repo, undefined, { detached }),
            "direct",
            payload,
            new AbortController(),
            CALLER,
          );
          await waitFor(
            () => sent.some((frame) => JSON.parse(frame).type === "done"),
            "the run to end",
          );
          isMasked(sent.join("\n"));
        } finally {
          modelRegistry.invalidateType(type);
        }
      }),
  });
}
