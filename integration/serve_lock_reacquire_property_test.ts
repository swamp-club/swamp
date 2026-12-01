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

import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import fc from "fast-check";
import {
  SERVE_NOT_LEADER_CODE,
  ServeNotLeaderError,
} from "../src/domain/datastore_v3/serve_leader.ts";
import {
  clearServeUnreachableLatches,
  type LockAcquireReply,
  ServeDatastoreClient,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { ServeUnreachableError } from "../src/infrastructure/datastore_v3/serve_upstream_errors.ts";
import { DatastoreLockLeases } from "../src/serve/datastore_locks.ts";
import {
  modelKey,
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

const LEADER = {
  instanceId: "old-leader",
  fence: 4,
  address: "http://10.0.0.7:9090",
  since: "2026-10-28T12:00:00.000Z",
};
const PRINCIPAL = "user:caller";
const BUDGET_MS = 60_000;

/** an acquire that stops (the process frozen) before or after its grant */
class FreezableLeases extends DatastoreLockLeases {
  next:
    | {
      readonly at: "before-grant" | "after-grant";
      readonly entered: () => void;
      readonly thawed: Promise<void>;
    }
    | undefined;

  override async acquire(
    request: Parameters<DatastoreLockLeases["acquire"]>[0],
  ): ReturnType<DatastoreLockLeases["acquire"]> {
    const freeze = this.next;
    this.next = undefined;
    freeze?.entered();
    if (freeze?.at === "before-grant") await freeze.thawed;
    const outcome = await super.acquire(request);
    if (freeze?.at === "after-grant") await freeze.thawed;
    return outcome;
  }
}

type Fate =
  | "lost-before-serve"
  | "granted-reply-lost"
  | "frozen-before-grant"
  | "frozen-after-grant";

interface Schedule {
  readonly fate: Fate;
  readonly lostAs: "in-flight" | "maybe";
  /** when the lead moves, for a request the old leader did not freeze on */
  readonly takeover: "none" | "before-cancel" | "after-cancel";
  /** when a frozen old leader runs again */
  readonly thaw: "before-cancel" | "after-cancel" | "after-command";
  readonly cancel:
    | { readonly kind: "answered"; readonly refusals: number }
    | { readonly kind: "lost" }
    | { readonly kind: "older-serve" };
  readonly reaskRefusals: number;
}

const schedules: fc.Arbitrary<Schedule> = fc.record({
  fate: fc.constantFrom<Fate>(
    "lost-before-serve",
    "granted-reply-lost",
    "frozen-before-grant",
    "frozen-after-grant",
  ),
  lostAs: fc.constantFrom<"in-flight" | "maybe">("in-flight", "maybe"),
  takeover: fc.constantFrom<Schedule["takeover"]>(
    "none",
    "before-cancel",
    "after-cancel",
  ),
  thaw: fc.constantFrom<Schedule["thaw"]>(
    "before-cancel",
    "after-cancel",
    "after-command",
  ),
  cancel: fc.oneof(
    fc.record({
      kind: fc.constant("answered" as const),
      refusals: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({ kind: fc.constant("lost" as const) }),
    fc.record({ kind: fc.constant("older-serve" as const) }),
  ),
  reaskRefusals: fc.integer({ min: 0, max: 3 }),
});

function notLeader(inFlight: boolean): Response {
  return Response.json({
    code: SERVE_NOT_LEADER_CODE,
    message: "This swamp serve node does not lead the datastore",
    ...(inFlight ? { inFlight: true } : {}),
  }, { status: 503 });
}

function lost(): Promise<Response> {
  return Promise.reject(
    new TypeError("error reading a body from connection"),
  );
}

async function sendTo(server: Server, req: Request): Promise<Response> {
  const url = new URL(req.url);
  return await fetch(
    `${new URL(server.url).origin}${url.pathname}${url.search}`,
    {
      method: req.method,
      headers: req.headers,
      ...(req.method === "GET" ? {} : { body: await req.arrayBuffer() }),
    },
  );
}

Deno.test({
  name:
    "serve takeover: a lock request lost in flight at any point of a takeover leaves at most one lease its member can act on, never one the old leader granted, and the old leader grants a second member nothing",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let oldLeases: FreezableLeases | undefined;
    await withServer(
      writer(),
      async (old) => {
        await withServer(writer(), async (next) => {
          let deposed = false;
          old.ctx.followerGate = {
            role: "leader",
            leader: () => LEADER,
            isStale: () => false,
            leadUnconfirmed: () => deposed,
          };
          await fc.assert(
            fc.asyncProperty(schedules, async (schedule) => {
              deposed = false;
              let leader: Server = old;
              const lockKey = modelKey(old, crypto.randomUUID());
              const oldReplies: Array<{ status: number; deposed: boolean }> =
                [];
              const deliver = async (
                server: Server,
                req: Request,
              ): Promise<Response> => {
                const reply = await sendTo(server, req);
                if (server === old) {
                  oldReplies.push({ status: reply.status, deposed });
                }
                return reply;
              };
              const takeOver = () => {
                deposed = true;
                leader = next;
              };
              const frozen = schedule.fate === "frozen-before-grant" ||
                schedule.fate === "frozen-after-grant";
              const thaw = Promise.withResolvers<void>();
              let frozenHandler: Promise<void> | undefined;
              const thawNow = async () => {
                thaw.resolve();
                await frozenHandler;
              };
              let originalLease: string | undefined;
              let posts = 0;
              let cancels = 0;
              let cancelled = false;
              let reaskRefusals = schedule.reaskRefusals;

              const original = async (req: Request): Promise<Response> => {
                if (schedule.fate === "granted-reply-lost") {
                  const reply = await deliver(old, req);
                  const body = await reply.json();
                  if (reply.status === 201) originalLease = body.leaseId;
                } else if (frozen) {
                  const entered = Promise.withResolvers<void>();
                  oldLeases!.next = {
                    at: schedule.fate === "frozen-before-grant"
                      ? "before-grant"
                      : "after-grant",
                    entered: entered.resolve,
                    thawed: thaw.promise,
                  };
                  frozenHandler = deliver(old, req).then(async (reply) => {
                    await reply.body?.cancel();
                  });
                  await entered.promise;
                  // frozen past its lease: another node takes the lead
                  takeOver();
                }
                return schedule.lostAs === "in-flight"
                  ? notLeader(true)
                  : lost();
              };

              const cancel = async (req: Request): Promise<Response> => {
                cancels++;
                if (cancels === 1) {
                  if (!frozen && schedule.takeover === "before-cancel") {
                    takeOver();
                  }
                  if (frozen && schedule.thaw === "before-cancel") {
                    await thawNow();
                  }
                }
                if (schedule.cancel.kind === "lost") return await lost();
                if (schedule.cancel.kind === "older-serve") {
                  return new Response("no", { status: 404 });
                }
                if (cancels <= schedule.cancel.refusals) {
                  return notLeader(cancels % 2 === 0);
                }
                const reply = await deliver(leader, req);
                if (!cancelled) {
                  cancelled = true;
                  if (!frozen && schedule.takeover === "after-cancel") {
                    takeOver();
                  }
                  if (frozen && schedule.thaw === "after-cancel") {
                    await thawNow();
                  }
                }
                return reply;
              };

              let at = 0;
              const waits: number[] = [];
              const client = new ServeDatastoreClient({
                baseUrl: "http://serve.test",
                token: "alice-token",
                timeoutSignal: () => new AbortController().signal,
                now: () => at,
                delay: (ms) => {
                  waits.push(ms);
                  at += ms;
                  return Promise.resolve();
                },
                fetch: async (input, init) => {
                  const req = new Request(input, init);
                  const path = new URL(req.url).pathname;
                  if (req.method === "POST" && path.endsWith("/locks")) {
                    posts++;
                    if (posts === 1) return await original(req);
                    if (reaskRefusals-- > 0) return notLeader(false);
                    return await deliver(leader, req);
                  }
                  if (path.includes("/locks/requests/")) {
                    return await cancel(req);
                  }
                  return await deliver(leader, req);
                },
              });
              let reply: LockAcquireReply | undefined;
              let failure: unknown;
              try {
                reply = await client.acquireLock(
                  lockKey,
                  30_000,
                  0,
                  new AbortController().signal,
                );
              } catch (error) {
                failure = error;
              }
              if (frozen) await thawNow();

              try {
                if (schedule.cancel.kind === "answered") {
                  assert(reply?.acquired === true, String(failure));
                  const leaseId = reply.lease.leaseId;
                  assert(leaseId !== originalLease);
                  const held = leader.locks.list().filter((lease) =>
                    lease.lockKey === lockKey
                  );
                  assertEquals(held.length, 1);
                  assert(leader.locks.lease(PRINCIPAL, leaseId) !== undefined);
                  const other = leader === old ? next : old;
                  assertEquals(
                    other.locks.lease(PRINCIPAL, leaseId),
                    undefined,
                  );
                  await client.releaseLock(
                    leaseId,
                    new AbortController().signal,
                  );
                } else {
                  assertEquals(reply, undefined);
                  assertInstanceOf(
                    failure,
                    schedule.lostAs === "in-flight"
                      ? ServeNotLeaderError
                      : ServeUnreachableError,
                  );
                  assertEquals(posts, 1);
                }
                assert(waits.reduce((sum, ms) => sum + ms, 0) <= BUDGET_MS);
                assert(
                  oldReplies.every((r) => !(r.deposed && r.status === 201)),
                  `the old leader granted after losing the lead: ${
                    JSON.stringify(oldReplies)
                  }`,
                );
                if (deposed) {
                  if (frozen) {
                    assertEquals(
                      old.locks.list().filter((lease) =>
                        lease.lockKey === lockKey
                      ),
                      [],
                    );
                  }
                  const second = await fetch(`${old.url}/locks`, {
                    method: "POST",
                    headers: {
                      authorization: "Bearer bob-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ lockKey, fenced: true }),
                  });
                  const refused = await second.json();
                  assertEquals(second.status, 503);
                  assertEquals(refused.code, SERVE_NOT_LEADER_CODE);
                }
              } finally {
                clearServeUnreachableLatches();
                client.close();
              }
            }),
            { numRuns: 40 },
          );
        });
      },
      undefined,
      {
        locks: (createLock) => oldLeases = new FreezableLeases({ createLock }),
      },
    );
  },
});
