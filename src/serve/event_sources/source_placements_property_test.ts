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
import { channelPair } from "../../domain/remote/channel_pair_test_helpers.ts";
import { WorkerMethod } from "../../domain/remote/protocol.ts";
import { BundleRegistry } from "../bundle_registry.ts";
import { SourceRuns } from "../source_runs.ts";
import type { SourceWorker } from "../worker_gateway.ts";
import { type SourcePlace, SourcePlacements } from "./source_placements.ts";

const HOLD_MS = 60_000;
const WORKERS = ["a", "b"];
const SOURCES = ["one", "two", "three"];

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

const worker = fc.constantFrom(...WORKERS);
const source = fc.constantFrom(...SOURCES);

const commandArb = fc.oneof(
  fc.record({ do: fc.constant("start" as const), source }),
  fc.record({ do: fc.constant("startUnplaced" as const), source }),
  fc.record({ do: fc.constant("fail" as const), source }),
  fc.record({ do: fc.constant("drop" as const), worker }),
  fc.record({ do: fc.constant("return" as const), worker }),
  fc.record({ do: fc.constant("settle" as const), worker }),
  fc.record({ do: fc.constant("drain" as const), worker }),
  fc.record({ do: fc.constant("revoke" as const), worker }),
  fc.record({ do: fc.constant("timeout" as const) }),
);

/** what a worker process does, apart from what serve believes of it */
class FakeWorker {
  connected = true;
  draining = false;
  uuid = crypto.randomUUID();
  readonly running = new Set<string>();
  #channel = channelPair().serve;
  #wake: (() => void)[] = [];

  constructor(readonly name: string) {
    this.connect();
  }

  connect(): void {
    const { serve, worker } = channelPair();
    worker.register(WorkerMethod.sourceSettled, async (params) => {
      const { source } = params as { source: string };
      while (this.running.has(source)) {
        await new Promise<void>((resolve) => this.#wake.push(resolve));
      }
      return {};
    });
    this.#channel = serve;
    this.connected = true;
  }

  end(source: string): void {
    this.running.delete(source);
    this.#ended();
  }

  #ended(): void {
    for (const wake of this.#wake.splice(0)) wake();
  }

  shown(): SourceWorker {
    return {
      name: this.name,
      instanceUuid: this.uuid,
      labels: { site: "7" },
      platform: "linux",
      arch: "x86_64",
      status: this.draining ? "draining" : "idle",
      connected: this.connected,
      runsEventSources: true,
      channel: this.connected ? this.#channel : null,
    };
  }
}

Deno.test("SourcePlacements: whatever happens to the workers, a source is never in two places, and starts once a worker qualifies and nothing holds it", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(commandArb, { maxLength: 30, size: "max" }),
      async (commands) => {
        let time = 0;
        const pool = new Map(
          WORKERS.map((name) => [name, new FakeWorker(name)]),
        );
        const placements = new SourcePlacements({
          gateway: {
            sourceCandidates: () => [...pool.values()].map((w) => w.shown()),
            sourceChannel: (name) => pool.get(name)!.shown().channel!,
            sourceStarted: () => () => {},
          },
          runs: new SourceRuns(),
          bundles: new BundleRegistry(),
          holdMs: HOLD_MS,
          now: () => time,
        });
        const placed = new Map<
          string,
          Exclude<SourcePlace, { kind: "waiting" }>
        >();
        const start = (source: string, entry: { labels?: { site: "7" } }) => {
          const place = placements.take({ name: source, ...entry });
          if (place.kind === "waiting") return false;
          for (const other of pool.values()) {
            assert(!other.running.has(source), `${source} is still running`);
          }
          placed.set(source, place);
          if (place.kind === "worker") {
            pool.get(place.placement.worker)!.running.add(source);
          }
          return true;
        };
        const on = (name: string) =>
          [...placed].flatMap(([source, place]) =>
            place.kind === "worker" && place.placement.worker === name
              ? [{ source, place }]
              : []
          );
        /** the processes a lost connection left behind are gone */
        const settle = (name: string) => {
          const current = new Set(on(name).map(({ source }) => source));
          const { running } = pool.get(name)!;
          for (const source of [...running]) {
            if (!current.has(source)) pool.get(name)!.end(source);
          }
        };
        const lose = (name: string) => {
          for (const { source, place } of on(name)) {
            place.placement.unconfirmed();
            place.release();
            placed.delete(source);
          }
        };
        const end = (source: string) => {
          const place = placed.get(source);
          if (place === undefined) return;
          placed.delete(source);
          if (place.kind !== "worker") return;
          pool.get(place.placement.worker)!.end(source);
          place.release();
        };

        for (const command of commands) {
          switch (command.do) {
            case "start":
            case "startUnplaced":
              // the host runs a source's next run only once its last has ended
              if (!placed.has(command.source)) {
                start(
                  command.source,
                  command.do === "start" ? { labels: { site: "7" } } : {},
                );
              }
              break;
            case "fail":
              end(command.source);
              break;
            case "drop": {
              pool.get(command.worker)!.connected = false;
              lose(command.worker);
              break;
            }
            case "return": {
              const back = pool.get(command.worker)!;
              if (!back.connected) back.connect();
              break;
            }
            case "settle":
              settle(command.worker);
              break;
            case "drain":
              pool.get(command.worker)!.draining = true;
              for (const { source } of on(command.worker)) end(source);
              break;
            case "revoke": {
              const { uuid } = pool.get(command.worker)!;
              pool.set(command.worker, new FakeWorker(command.worker));
              placements.workerRemoved({
                name: command.worker,
                instanceUuid: uuid,
              });
              lose(command.worker);
              break;
            }
            case "timeout":
              // a worker kills what a lost connection left well within the hold
              time += HOLD_MS;
              WORKERS.forEach(settle);
              break;
          }
          await turn();
          for (const name of SOURCES) {
            const places = [...pool.values()].filter((w) =>
              w.running.has(name)
            );
            assert(places.length <= 1, `${name} runs in ${places.length}`);
          }
        }

        for (const w of pool.values()) {
          w.draining = false;
          settle(w.name);
          if (!w.connected) w.connect();
        }
        time += HOLD_MS;
        for (const name of SOURCES) {
          if (!placed.has(name)) {
            assertEquals(start(name, { labels: { site: "7" } }), true);
          }
        }
      },
    ),
    { numRuns: 200 },
  );
});
