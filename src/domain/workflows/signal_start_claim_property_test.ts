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
import {
  claimSignalStart,
  clearRetiredSignalStart,
  clearVoidSignalStarts,
  endSignalStart,
  releaseUnrecordedSignalStart,
  removeSignalStartItem,
  signalStartHead,
  type SignalStartRequest,
} from "./signal_start_claim.ts";
import { raiseSignalStartFloor } from "./signal_start_floor.ts";
import { scopedWaitKey } from "./wait_scope.ts";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

function request(
  workflowId: string,
  scope: string | undefined,
): SignalStartRequest {
  return {
    workflowId,
    workflowName: "deploy",
    key: "pr-opened",
    ...(scope !== undefined ? { scope } : {}),
    runId: crypto.randomUUID(),
    receiptId: crypto.randomUUID(),
    receivedAt: NOW.toISOString(),
    submittedBy: "user:alice",
  };
}

Deno.test("claimSignalStart: of any number of concurrent claims on one item, exactly one is acquired", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 12 }),
      fc.option(fc.string({ minLength: 1, maxLength: 8 }), { nil: undefined }),
      async (claimants, scope) => {
        const store = new InMemorySignalWaitStore();
        const workflowId = crypto.randomUUID();
        const claims = await Promise.all(
          Array.from(
            { length: claimants },
            () => claimSignalStart(store, request(workflowId, scope), NOW),
          ),
        );
        const acquired = claims.filter((claim) => claim.kind === "acquired");
        assertEquals(acquired.length, 1);
        const winner = acquired[0];
        assert(winner.kind === "acquired");
        for (const claim of claims) {
          if (claim.kind === "held") {
            assertEquals(claim.start.runId, winner.start.runId);
          }
        }
      },
    ),
    { numRuns: 50 },
  );
});

Deno.test("claimSignalStart: across any sequence of claims and ends, the item is held by at most one run", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
      async (steps) => {
        const store = new InMemorySignalWaitStore();
        const workflowId = crypto.randomUUID();
        let holder: Awaited<ReturnType<typeof claimSignalStart>> | undefined;
        for (const claim of steps) {
          if (claim) {
            const result = await claimSignalStart(
              store,
              request(workflowId, "S"),
              NOW,
            );
            if (holder?.kind === "acquired") {
              assertEquals(result.kind, "held");
            } else {
              assertEquals(result.kind, "acquired");
              holder = result;
            }
          } else if (holder?.kind === "acquired") {
            assertEquals(
              await endSignalStart(store, holder.start, NOW),
              "ended",
            );
            holder = undefined;
          }
        }
      },
    ),
    { numRuns: 50 },
  );
});

interface Call {
  run: () => void;
}

/** runs actors one store call at a time, in the order the choices give */
class Interleaving {
  readonly #waiting: Call[] = [];
  readonly #store = new InMemorySignalWaitStore();

  /** the store as one actor sees it; after `crashAt` calls every call fails */
  actor(crashAt = Infinity): {
    store: InMemorySignalWaitStore;
    crashed: () => boolean;
  } {
    let calls = 0;
    const store = new Proxy(this.#store, {
      get: (target, name) => {
        const member = Reflect.get(target, name, target);
        if (typeof member !== "function") return member;
        return (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            this.#waiting.push({
              run: () =>
                calls++ >= crashAt
                  ? reject(new Error("crashed"))
                  : resolve(member.apply(target, args)),
            });
          });
      },
    });
    return { store, crashed: () => calls > crashAt };
  }

  async run(actors: Promise<unknown>[], choices: number[]): Promise<void> {
    let settled = false;
    const all = Promise.allSettled(actors).then(() => settled = true);
    for (let step = 0; !settled; step++) {
      // lets the actor just answered reach its next store call
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      if (this.#waiting.length === 0) continue;
      const choice = choices[step % choices.length] + step;
      const [call] = this.#waiting.splice(choice % this.#waiting.length, 1);
      call.run();
    }
    await all;
  }

  get store(): InMemorySignalWaitStore {
    return this.#store;
  }
}

/** two crashed claims share a generation, and the first one's end stays */
const STRAY_END: [number[], (number | undefined)[], number, number] = [
  // deno-fmt-ignore
  [
    44, 7, 80, 10, 86, 2, 37, 11, 1, 29, 14, 47, 16, 6, 0, 78, 96, 69, 49, 97,
    72, 58, 2, 69, 16, 0, 0, 7, 0, 21, 0, 0, 0, 21, 42, 13, 0, 0, 28, 0, 5, 0,
    0, 0, 0, 0, 33, 43, 0, 0, 0, 0, 0, 0, 0, 0,
  ],
  [9, 6],
  3,
  1,
];

Deno.test("claimSignalStart: claims racing removals and crashes never leave two runs holding an item, and the item can be claimed again", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.nat(97), { minLength: 40, maxLength: 160 }),
      fc.array(fc.option(fc.integer({ min: 3, max: 12 }), { nil: undefined }), {
        minLength: 2,
        maxLength: 4,
      }),
      fc.integer({ min: 1, max: 3 }),
      fc.nat(2),
      async (choices, claimants, removers, raises) => {
        const race = new Interleaving();
        const workflowId = crypto.randomUUID();
        const at = scopedWaitKey(request(workflowId, "S"));
        const first = await claimSignalStart(
          race.store,
          request(workflowId, "S"),
          NOW,
        );
        assert(first.kind === "acquired");
        await endSignalStart(race.store, first.start, NOW);

        const holding = new Set<string>();
        const neverRan = new Set<string>();
        let most = 0;

        const claimant = async (crashAt: number | undefined) => {
          const { store, crashed } = race.actor(crashAt);
          const sent = request(workflowId, "S");
          try {
            const claim = await claimSignalStart(store, sent, NOW);
            if (claim.kind !== "acquired" || crashed()) return;
            holding.add(sent.runId);
            most = Math.max(most, holding.size);
            await store.listSignalStartFloors(workflowId);
            holding.delete(sent.runId);
            await endSignalStart(store, claim.start, NOW);
          } finally {
            if (crashed()) {
              holding.delete(sent.runId);
              neverRan.add(sent.runId);
            }
          }
        };
        const remover = async (store: InMemorySignalWaitStore) => {
          const head = await signalStartHead(store, at);
          if (head.kind === "unreadable") return;
          if (head.kind === "none") {
            if (head.retired !== undefined) {
              await clearRetiredSignalStart(store, at, head.retired);
              return;
            }
            const generations = await store.listSignalStartGenerations(at);
            await clearVoidSignalStarts(store, { at, generations });
          } else if (head.record.kind === "end") {
            await removeSignalStartItem(store, head.record, NOW);
          } else if (neverRan.has(head.record.runId)) {
            await releaseUnrecordedSignalStart(store, head.record, NOW, {
              notStarted: true,
              mayRemove: () => Promise.resolve(true),
            });
          }
        };
        const twice = async () => {
          const { store } = race.actor();
          await remover(store);
          await remover(store);
        };
        const raiser = async (times: number) => {
          const { store } = race.actor();
          for (let each = 1; each <= times; each++) {
            await raiseSignalStartFloor(store, workflowId, 4 + each * 2);
          }
        };

        await race.run([
          ...claimants.map(claimant),
          ...Array.from({ length: removers }, twice),
          raiser(raises),
        ], choices);
        assert(most <= 1, `${most} runs held the item at once`);

        await remover(race.store);
        await remover(race.store);
        const last = await claimSignalStart(
          race.store,
          request(workflowId, "S"),
          NOW,
        );
        assert(
          last.kind === "acquired" ||
            (last.kind === "held" && !neverRan.has(last.start.runId)),
          `the item is stuck: ${last.kind}`,
        );
      },
    ),
    { numRuns: 5001, examples: [STRAY_END] },
  );
});
