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

import { join } from "@std/path";
import { z } from "zod";
import { defineModel, type MethodContext } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";

export const IT_TYPE = ModelType.create("swamp/remote-it");
export const IT_DEFINITION_ID = "7d4f2a1e-1111-4222-8333-444455556666";

defineModel({
  type: IT_TYPE,
  version: "2026.06.09.1",
  resources: {
    "result": {
      description: "integration result",
      schema: z.object({
        echo: z.string(),
        sawEnv: z.string().optional(),
        priorWasNull: z.boolean().optional(),
        vaultRoundTrip: z.string().optional(),
      }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  files: {
    "log": {
      description: "integration log",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 5,
      streaming: true,
    },
  },
  methods: {
    run: {
      description: "exercise the capability verbs",
      kind: "action",
      arguments: z.object({
        echo: z.string(),
        mode: z.enum([
          "normal",
          "hang",
          "clash",
          "fail",
          "fail-before-write",
          "gated",
          "gated-write-last",
          "gated-op",
        ])
          .default("normal"),
        /** what gated-op does once its gate opens, as its only request then */
        op: z.enum(["resource", "delete", "line", "finalize", "upload"])
          .default("resource"),
        /** gated modes add a file here per start, and end once `open` exists */
        gateDir: z.string().default(""),
      }),
      execute: async (args, context: MethodContext) => {
        const input = args as {
          echo: string;
          mode:
            | "normal"
            | "hang"
            | "clash"
            | "fail"
            | "fail-before-write"
            | "gated"
            | "gated-write-last"
            | "gated-op";
          op: "resource" | "delete" | "line" | "finalize" | "upload";
          gateDir: string;
        };
        if (input.mode.startsWith("gated")) {
          if (input.mode !== "gated-write-last") {
            await context.writeResource!("result", "gated-first", {
              echo: "before the gate",
            });
          }
          const log = context.createFileWriter!("log", "gated-log");
          if (input.op === "line" || input.op === "finalize") {
            await log.writeLine("before the gate");
          }
          await Deno.writeTextFile(
            join(input.gateDir, `start-${crypto.randomUUID()}`),
            "",
          );
          while (true) {
            context.signal.throwIfAborted();
            try {
              await Deno.stat(join(input.gateDir, "open"));
              break;
            } catch (error) {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          if (input.mode === "gated-op") {
            switch (input.op) {
              case "delete":
                await context.deleteResource!("gated-first");
                return { dataHandles: [] };
              case "line":
                await log.writeLine("after the gate");
                return { dataHandles: [await log.finalize()] };
              case "finalize":
                return { dataHandles: [await log.finalize()] };
              case "upload":
                return {
                  dataHandles: [
                    await log.writeStream(
                      ReadableStream.from([new Uint8Array(1024)]),
                    ),
                  ],
                };
            }
          }
          // the write needs no control socket, where the read waits for one
          const prior = input.mode === "gated"
            ? await context.readResource!("gated-first")
            : null;
          const last = await context.writeResource!("result", "gated-last", {
            echo: input.echo,
            priorWasNull: prior === null,
          });
          return { dataHandles: [last] };
        }
        if (input.mode === "fail-before-write") {
          throw new Error(`Command exited with code 1: ${input.echo}`);
        }
        if (input.mode === "fail") {
          await context.writeResource!("result", "result-failed", {
            echo: "diagnostic before the exit",
          });
          throw new Error(`Command exited with code 1: ${input.echo}`);
        }
        if (input.mode === "clash") {
          const file = await context.createFileWriter!("log", "clash-x")
            .writeAll(new TextEncoder().encode("file body"));
          let refusal = "not refused";
          try {
            await context.writeResource!("result", "clash-x", { echo: "x" });
          } catch (error) {
            refusal = error instanceof Error ? error.message : String(error);
          }
          const report = await context.writeResource!(
            "result",
            "clash-report",
            { echo: refusal },
          );
          return { dataHandles: [file, report] };
        }
        if (input.mode === "hang") {
          await new Promise((_resolve, reject) => {
            context.signal.addEventListener(
              "abort",
              () =>
                reject(
                  new DOMException("hung step aborted", "AbortError"),
                ),
            );
          });
        }

        // overrides travel to serve with the write
        const writer = context.createFileWriter!("log", "log-main", {
          contentType: "text/x-log",
          lifetime: "1h",
          tags: { probe: "file" },
        });
        await writer.writeLine("line one");
        await writer.writeLine("line two");
        const logHandle = await writer.finalize();

        const prior = await context.readResource!("result-main");

        await context.vaultService!.put("local", "from-method", "round-trip");
        const vaultRoundTrip = await context.vaultService!.get(
          "local",
          "from-method",
        );

        const resultHandle = await context.writeResource!(
          "result",
          "result-main",
          {
            echo: input.echo,
            sawEnv: Deno.env.get("REMOTE_IT_ENV"),
            priorWasNull: prior === null,
            vaultRoundTrip,
          },
          {
            lifetime: "7d",
            garbageCollection: 3,
            tags: { provider: "it", exitCode: "0" },
          },
        );
        return { dataHandles: [resultHandle, logHandle] };
      },
    },
  },
});
