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
import fc from "fast-check";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import { EventSourceHost } from "./event_source_host.ts";
import {
  type EventSourcePlacement,
  SourceWorkerGoneError,
} from "./worker_event_source.ts";
import {
  orderEvent,
  ScriptedSender,
  SkippingClock,
  sourceEntry,
  stopSourceError,
} from "./event_source_test_helpers.ts";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

type Command =
  | "lead"
  | "gain"
  | "lose"
  | "emit"
  | "throw"
  | "giveUp"
  | "gone"
  | "unplace"
  | "place"
  | "reload"
  | "drop";

Deno.test("EventSourceHost: whatever happens to it, a source never runs twice at once and no emit resolves after its abort", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.constantFrom<Command>(
          "lead",
          "gain",
          "lose",
          "emit",
          "throw",
          "giveUp",
          "gone",
          "unplace",
          "place",
          "reload",
          "drop",
        ),
        { maxLength: 12 },
      ),
      fc.boolean(),
      async (commands, slowToEnd) => {
        let running = 0;
        let most = 0;
        let leads = true;
        let resolvedLate = 0;
        let emit = () => {};
        let fail = (_error: Error) => {};
        let placed = true;
        let places = 0;
        let mostPlaces = 0;
        const code = () => {};
        const host = new EventSourceHost([sourceEntry()], {
          place: () => {
            if (!placed) return { kind: "waiting", waitingFor: "a worker" };
            mostPlaces = Math.max(mostPlaces, ++places);
            return {
              kind: "worker",
              placement: { worker: "w-1" } as EventSourcePlacement,
              release: () => places--,
            };
          },
          build: () =>
            Promise.resolve({
              kind: "built",
              built: {
                code,
                untrustedCollective: () => undefined,
                shownError: () => "x",
                source: {
                  run: async (context) => {
                    most = Math.max(most, ++running);
                    try {
                      await new Promise<void>((resolve, reject) => {
                        fail = reject;
                        emit = () => {
                          context.emit(orderEvent()).then(() => {
                            if (context.signal.aborted) resolvedLate++;
                          }, () => {});
                        };
                        context.signal.addEventListener(
                          "abort",
                          () => resolve(),
                        );
                      });
                      if (slowToEnd) await turn();
                    } finally {
                      running--;
                    }
                  },
                },
              },
            }),
          leads: () => leads,
          typesSettled: () => true,
          currentCode: () => Promise.resolve(code),
          sender: new ScriptedSender(),
          evaluate: vaultlessRefusingEvaluate(),
          publisher: () => Promise.resolve(undefined),
          foreseenRefusal: () => Promise.resolve(undefined),
          clock: new SkippingClock(),
          onNotice: () => {},
        });
        let config = 0;
        const work: Promise<unknown>[] = [];
        for (const command of commands) {
          if (command === "lead") host.lead();
          if (command === "gain") leads = true;
          if (command === "lose") leads = false;
          if (command === "emit") emit();
          if (command === "throw") fail(new Error("x"));
          if (command === "giveUp") fail(stopSourceError("x"));
          if (command === "gone") fail(new SourceWorkerGoneError("w-1", "x"));
          if (command === "unplace") placed = false;
          if (command === "place") placed = true;
          if (command === "reload") {
            work.push(
              host.reconcile([sourceEntry({ config: { n: config++ } })]),
            );
          }
          if (command === "drop") work.push(host.reconcile([]));
          await turn();
        }
        await Promise.all(work);
        await host.stop();
        assert(most <= 1, `${most} runs at once`);
        assert(mostPlaces <= 1, `${mostPlaces} places at once`);
        assertEquals([running, places], [0, 0]);
        assertEquals(resolvedLate, 0);
      },
    ),
    { numRuns: 60 },
  );
});
