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

import { assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  RepeatableRequest,
  SentBytes,
  UploadWatch,
} from "./repeatable_request.ts";

interface Attempt extends PromiseWithResolvers<Response> {
  signal: AbortSignal;
}

function requestWith(
  options?: ConstructorParameters<typeof RepeatableRequest>[1],
) {
  const attempts: Attempt[] = [];
  const request = new RepeatableRequest((signal) => {
    const attempt = { ...Promise.withResolvers<Response>(), signal };
    signal.addEventListener("abort", () => attempt.reject(signal.reason));
    attempts.push(attempt);
    return attempt.promise;
  }, options);
  return { attempts, request, reply: request.start() };
}

Deno.test("RepeatableRequest: the first reply wins, whichever attempt it answers", async () => {
  for (const winner of [0, 1]) {
    const { attempts, request, reply } = requestWith();
    request.repeat();
    attempts[winner].resolve(new Response("saved"));
    assertEquals(await (await reply).text(), "saved");
    assertEquals(attempts.map((a) => a.signal.aborted), [
      winner !== 0,
      winner !== 1,
    ]);
  }
});

Deno.test("RepeatableRequest: a second reconnect replaces the last repeat and keeps the original", async () => {
  const { attempts, request, reply } = requestWith();
  request.repeat();
  request.repeat();
  assertEquals(attempts.map((a) => a.signal.aborted), [false, true, false]);
  attempts[2].resolve(new Response("ok"));
  await reply;
});

Deno.test("RepeatableRequest: an original that fails while its repeat runs is ignored", async () => {
  const { attempts, request, reply } = requestWith();
  request.repeat();
  attempts[0].reject(new TypeError("connection reset"));
  attempts[1].resolve(new Response("ok"));
  assertEquals((await reply).status, 200);
});

Deno.test("RepeatableRequest: without a reconnect the original's failure and any reply pass through", async () => {
  const failing = requestWith();
  failing.attempts[0].reject(new TypeError("refused"));
  await assertRejects(() => failing.reply, TypeError, "refused");
  const busy = requestWith();
  busy.attempts[0].resolve(new Response("", { status: 503 }));
  assertEquals((await busy.reply).status, 503);
});

Deno.test("RepeatableRequest: a repeat that never reached serve is tried again, and does not beat the original", async () => {
  const { attempts, request, reply } = requestWith({ retryMs: 1 });
  request.repeat();
  attempts[1].resolve(new Response("", { status: 503 }));
  await waitFor(() => attempts.length === 3, "the repeat was tried again");
  attempts[0].resolve(new Response("original"));
  assertEquals(await (await reply).text(), "original");
});

Deno.test("RepeatableRequest: retries end with the window, and the original's failure is the one reported", async () => {
  const { attempts, request, reply } = requestWith({
    retryMs: 10,
    retryWindowMs: 0,
  });
  request.repeat();
  attempts[0].reject(new TypeError("original lost"));
  attempts[1].reject(new TypeError("repeat lost"));
  await assertRejects(() => reply, TypeError, "original lost");
});

Deno.test("RepeatableRequest: a cancel ends it at once, with nothing retried", async () => {
  const cancel = new AbortController();
  const { attempts, request, reply } = requestWith({ signal: cancel.signal });
  request.repeat();
  cancel.abort();
  const reason = new DOMException("cancelled", "AbortError");
  for (const attempt of attempts) attempt.reject(reason);
  await assertRejects(() => reply, DOMException, "cancelled");
  assertEquals(attempts.length, 2);
});

const state = (
  receivedBytes: number,
  state: "receiving" | "saving" | "unknown" = "receiving",
) => ({ state, receivedBytes });

Deno.test("UploadWatch: gives up only once neither end has moved for the whole stall time", () => {
  const watch = new UploadWatch(SentBytes.whole(0, 30), 10);
  assertEquals(watch.observe(state(1)), "wait");
  assertEquals(watch.observe(state(1)), "wait");
  assertEquals(watch.observe(state(1)), "wait");
  assertEquals(watch.observe(state(2)), "wait");
  assertEquals(watch.observe(state(2)), "wait");
  assertEquals(watch.observe(state(2)), "wait");
  assertEquals(watch.observe(state(2)), "stalled");
});

Deno.test("UploadWatch: an upload that never arrived stalls after a reconnect, and one being saved never does", () => {
  const lost = new UploadWatch(SentBytes.whole(0, 10), 10);
  lost.reconnected();
  assertEquals(lost.observe(state(0, "unknown")), "wait");
  assertEquals(lost.observe(state(0, "unknown")), "stalled");
  const saving = new UploadWatch(SentBytes.whole(0, 10), 10);
  for (let i = 0; i < 5; i++) {
    assertEquals(saving.observe(state(9, "saving")), "wait");
  }
});

Deno.test("UploadWatch: a source with nothing to send yet is waited out, and an ended one is not", async () => {
  const source = new TransformStream<Uint8Array, Uint8Array>();
  const input = source.writable.getWriter();
  const { body, sent } = SentBytes.of(source.readable, 10);
  const reader = body.getReader();
  const read = reader.read();
  await input.write(new Uint8Array(4));
  await read;
  const idle = reader.read();
  const watch = new UploadWatch(sent, 10);
  for (let i = 0; i < 5; i++) assertEquals(watch.observe(state(4)), "wait");
  await input.close();
  assertEquals((await idle).done, true);
  assertEquals(watch.observe(state(4)), "stalled");
});

Deno.test("SentBytes: a body handed over whole is given time in proportion to its size", () => {
  const small = SentBytes.whole(1024, 100).stallMs;
  const large = SentBytes.whole(1024 * 1024, 100).stallMs;
  assertEquals([small, large], [101, 1124]);
});

Deno.test("UploadWatch: an upload serve has not seen waits longer when no reconnect explains it", () => {
  const unseen = { state: "unknown", receivedBytes: 0 } as const;
  const checksUntilStalled = (reconnected: boolean) => {
    const watch = new UploadWatch(SentBytes.whole(0, 30), 10, 100);
    if (reconnected) watch.reconnected();
    let checks = 1;
    while (watch.observe(unseen) !== "stalled") checks++;
    return checks;
  };
  assertEquals(checksUntilStalled(true), 4);
  assertEquals(checksUntilStalled(false), 11);
});
