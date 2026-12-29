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

import { z } from "zod";
import {
  defineModel,
  type MethodContext,
  type RunModelOptions,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";

export const CALLER_TYPE = ModelType.create("test/remote-caller");
export const LEDGER_TYPE = ModelType.create("test/remote-ledger");

/** the ledger runs in the test's own process, so a test steers it from here */
export const ledgerHooks: {
  entered: () => void;
  wait: (signal: AbortSignal) => Promise<void>;
} = { entered: () => {}, wait: () => Promise.resolve() };

const Entry = z.object({
  text: z.string(),
  pid: z.number(),
  calledBy: z.string(),
});

const entry = {
  entry: {
    description: "what the method saw",
    schema: Entry,
    lifetime: "infinite" as const,
    garbageCollection: 10,
  },
};

async function writeEntry(text: string, context: MethodContext) {
  const handle = await context.writeResource!("entry", "entry", {
    text,
    pid: Deno.pid,
    calledBy: JSON.stringify(context.calledBy ?? null),
  });
  return { dataHandles: [handle] };
}

defineModel({
  type: LEDGER_TYPE,
  version: "2026.12.23.1",
  resources: entry,
  methods: {
    record: {
      description: "records a note",
      kind: "action",
      arguments: z.object({ text: z.string() }),
      execute: async (args, context) => {
        ledgerHooks.entered();
        await ledgerHooks.wait(context.signal);
        return await writeEntry((args as { text: string }).text, context);
      },
    },
    relay: {
      description: "calls what its arguments name",
      kind: "action",
      arguments: z.object({ request: z.record(z.string(), z.unknown()) }),
      execute: async (args, context) => {
        const result = await context.runModel!(
          (args as { request: unknown }).request as RunModelOptions,
        );
        return await writeEntry(JSON.stringify(result), context);
      },
    },
    fail: {
      description: "always fails",
      kind: "action",
      arguments: z.object({ text: z.string() }),
      execute: (args) =>
        Promise.reject(
          new Error(`ledger refused ${(args as { text: string }).text}`),
        ),
    },
  },
});

defineModel({
  type: CALLER_TYPE,
  version: "2026.12.23.1",
  resources: {
    ...entry,
    outcome: {
      description: "what runModel returned, and where the caller ran",
      schema: z.object({ result: z.string(), pid: z.number() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    call: {
      description: "calls another behavior",
      kind: "action",
      arguments: z.object({
        request: z.record(z.string(), z.unknown()),
        text: z.string().default("a note"),
        secret: z.string().meta({ sensitive: true }).optional(),
        relayed: z.record(z.string(), z.unknown()).optional(),
        awaited: z.boolean().default(true),
      }),
      execute: async (args, context) => {
        const { request, text, secret, relayed, awaited } = args as {
          request: Record<string, unknown>;
          text: string;
          secret?: string;
          relayed?: Record<string, unknown>;
          awaited: boolean;
        };
        const running = context.runModel!({
          ...request,
          arguments: relayed ? { request: relayed } : { text: secret ?? text },
        } as unknown as RunModelOptions);
        const handle = await context.writeResource!("outcome", "outcome", {
          result: awaited ? JSON.stringify(await running) : "not awaited",
          pid: Deno.pid,
        });
        return { dataHandles: [handle] };
      },
    },
    note: {
      description: "records a note on the caller itself",
      kind: "action",
      arguments: z.object({ text: z.string() }),
      execute: (args, context) =>
        writeEntry((args as { text: string }).text, context),
    },
  },
});
