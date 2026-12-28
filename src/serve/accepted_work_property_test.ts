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

import { assertEquals } from "@std/assert";
import fc from "fast-check";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import {
  type AcceptedRunOutcome,
  AssignedRunIdError,
} from "../domain/workflows/accepted_run.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type {
  PendingRunEntry,
  PendingRunOwner,
  RunTrackerStore,
} from "../infrastructure/persistence/run_tracker_store.ts";
import { replayPendingRuns } from "./boot_reconciliation.ts";
import { PendingRunEntries } from "./pending_run_entries.ts";
import { RUN_ID_HEADER, WebhookService } from "./webhook.ts";

const ROUTE = "/hooks/x";
const SECRET = "s3cret";

/** what outlives every serve: the bucket, and what the steps did outside */
class World {
  readonly bucket = new Map<string, Uint8Array>();
  readonly published = new Set<string>();
  /** how often each run was begun, so its first step did its work */
  readonly begun = new Map<string, number>();
  readonly accepted = new Set<string>();
  readonly refused = new Set<string>();
  writesFail = false;
  readsFail = false;
}

/** recovery carries on a run a takeover finds recorded and not begun */
function recover(world: World): void {
  for (const id of world.published) {
    if (!world.begun.has(id)) world.begun.set(id, 1);
  }
}

const queuedIn = (world: World) =>
  [...world.bucket.keys()].filter((key) => key.startsWith("pending-runs/"));

const never = () => new Promise<never>(() => {});
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

interface RunGate {
  readonly runId: string;
  readonly go: (how: "record" | "publish" | "fail" | "drop") => void;
}

/** one serve process; a killed one never does anything again */
class Serve {
  readonly #world: World;
  readonly #owner: PendingRunOwner;
  readonly tracker: Map<string, PendingRunEntry>;
  readonly #committed: Set<string>;
  readonly #entries: PendingRunEntries;
  readonly #replayed = new Set<string>();
  readonly #service: WebhookService;
  readonly gates: RunGate[] = [];
  dead = false;

  constructor(
    world: World,
    n: number,
    tracker = new Map<string, PendingRunEntry>(),
  ) {
    this.#world = world;
    this.tracker = tracker;
    this.#owner = { instanceId: `serve-${n}`, pid: n, host: "h" };
    // a takeover restores the published head, and nothing else
    this.#committed = new Set(world.published);
    const store = this.#store();
    const runTracker = {
      enqueuePendingRun: (entry: PendingRunEntry) => {
        this.tracker.set(entry.id, entry);
      },
      deletePendingRun: (id: string) => {
        this.tracker.delete(id);
      },
      findAllPendingRuns: () => [...this.tracker.values()],
      claimPendingRun: () => true,
    } as unknown as RunTrackerStore;
    this.#entries = new PendingRunEntries({
      runTracker,
      controlPlaneStore: store,
    });
    this.#service = new WebhookService({
      repoDir: "/nonexistent",
      repoContext: {} as RepositoryContext,
      datastoreConfig: {} as DatastoreConfig,
      syncGate: undefined,
      endpoints: [{
        route: ROUTE,
        workflowIdOrName: "flow",
        secret: SECRET,
        verifier: { scheme: "github" },
      }],
      runTracker,
      controlPlaneStore: store,
      pendingRuns: this.#entries,
      pendingRunOwner: this.#owner,
      keepsUntilSaved: true,
      maxConcurrentRuns: 2,
      executeWorkflow: (_dir, _ctx, _config, input, _signal, _on, _s, _t, o) =>
        this.#execute(input.runId!, o.onAccepted!),
    });
    this.replay = (boot) =>
      replayPendingRuns({
        runTracker,
        webhookService: this.#service,
        controlPlaneStore: store,
        configuredWebhookWorkflows: new Set(["flow"]),
        configuredWebhookRoutes: new Set([ROUTE]),
        configuredCronWorkflows: new Set(),
        claimAs: this.#owner,
        ownerAlive: (owner) =>
          Promise.resolve(owner.instanceId === this.#owner.instanceId),
        replayedRuns: this.#replayed,
        pendingRuns: this.#entries,
        isRecorded: ({ id }) => this.#recorded(id),
        confirmSaved: () => {
          for (const id of this.#committed) this.#publish(id);
          return Promise.resolve();
        },
        sweep: !boot,
      }).then(() => {});
  }

  readonly replay: (boot: boolean) => Promise<void>;

  #recorded(id: string): Promise<boolean> {
    if (this.dead) return never();
    return this.#world.readsFail
      ? Promise.reject(new Error("record unreadable"))
      : Promise.resolve(this.#committed.has(id));
  }

  #publish(id: string): void {
    if (!this.dead) this.#world.published.add(id);
  }

  #store(): ControlPlaneStore {
    const { bucket } = this.#world;
    const call = <T>(write: boolean, work: () => T): Promise<T> => {
      if (this.dead) return never();
      return write && this.#world.writesFail
        ? Promise.reject(new Error("bucket down"))
        : Promise.resolve(work());
    };
    return {
      put: (key, data) => call(true, () => void bucket.set(key, data)),
      get: (key) => call(false, () => bucket.get(key) ?? null),
      delete: (key) => call(true, () => void bucket.delete(key)),
      list: (prefix) =>
        call(
          false,
          () => [...bucket.keys()].filter((key) => key.startsWith(prefix)),
        ),
      putIfAbsent: (key, data) =>
        call(true, () => !bucket.has(key) && !!bucket.set(key, data)),
    };
  }

  /** as the engine: recorded, then published, and only then does a step work */
  async #execute(
    runId: string,
    onAccepted: (outcome: AcceptedRunOutcome) => void,
  ): Promise<void> {
    if (this.dead) return await never();
    if (await this.#recorded(runId)) {
      throw new AssignedRunIdError(runId, "it is already recorded");
    }
    const gate = () =>
      new Promise<string>((go) => this.gates.push({ runId, go }));
    // drop: stopped before it was saved, as by an outage
    if (await gate() === "drop") return;
    this.#committed.add(runId);
    if (await gate() === "drop") return;
    if (this.dead) return await never();
    this.#publish(runId);
    const { begun } = this.#world;
    begun.set(runId, (begun.get(runId) ?? 0) + 1);
    onAccepted("saved");
  }

  async deliver(n: number): Promise<void> {
    const body = JSON.stringify({ n });
    const response = await this.#service.handleRequest(
      new Request(`http://localhost${ROUTE}`, {
        method: "POST",
        body,
        headers: { "x-hub-signature-256": await sign(body) },
      }),
    );
    if (this.dead) return;
    const id = response!.headers.get(RUN_ID_HEADER);
    if (response!.status === 200) this.#world.accepted.add(id!);
    else this.#world.refused.add(String(n));
  }

  async stop(): Promise<void> {
    this.dead = true;
    for (const { go } of this.gates.splice(0)) go("drop");
    await settle();
  }
}

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  return "sha256=" + new Uint8Array(mac).toHex();
}

const arbOp = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: "deliver" as const }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      pick: fc.nat(7),
      drop: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("takeover" as const),
      sameMachine: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.constant({ kind: "sweep" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "writes" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reads" as const }) },
);

Deno.test({
  name:
    "accepted webhooks: in any order of deliveries, publishes, outages, sweeps and takeovers, each accepted delivery's run begins exactly once",
  // a killed serve's promises and deadline timers are abandoned, as a kill does
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbOp, { minLength: 3, maxLength: 24 }),
        async (ops) => {
          const world = new World();
          let n = 1;
          let sent = 0;
          let serve = new Serve(world, n);
          const step = async (work: Promise<unknown>) => {
            work.catch(() => {});
            await settle();
          };
          for (const op of ops) {
            if (op.kind === "deliver") await step(serve.deliver(sent++));
            if (op.kind === "sweep") await step(serve.replay(false));
            if (op.kind === "writes") world.writesFail = !world.writesFail;
            if (op.kind === "reads") world.readsFail = !world.readsFail;
            if (op.kind === "advance" && serve.gates.length > 0) {
              const [gate] = serve.gates.splice(
                op.pick % serve.gates.length,
                1,
              );
              gate.go(op.drop ? "drop" : "publish");
              await settle();
            }
            if (op.kind === "takeover") {
              await serve.stop();
              // a restart on the same machine finds its own queue too
              serve = new Serve(
                world,
                ++n,
                op.sameMachine ? new Map(serve.tracker) : undefined,
              );
              recover(world);
              await step(serve.replay(true));
            }
          }
          world.writesFail = false;
          world.readsFail = false;
          await serve.stop();
          serve = new Serve(world, ++n);
          recover(world);
          await step(serve.replay(true));
          for (let i = 0; i < 200; i++) {
            const gate = serve.gates.shift();
            if (gate !== undefined) gate.go("publish");
            else if (queuedIn(world).length === 0) break;
            else await step(serve.replay(false));
            await settle();
          }
          for (const id of world.accepted) {
            assertEquals(world.begun.get(id), 1, `accepted run ${id}`);
          }
          for (const [id, times] of world.begun) {
            assertEquals(times, 1, `run ${id}`);
          }
          assertEquals(queuedIn(world), []);
          await serve.stop();
        },
      ),
      { numRuns: 200 },
    );
  },
});
