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
import { endOnAbort } from "./stream_abort.ts";

/** an abort signal that counts the listeners left on it */
function countedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const listeners = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    listeners.add(listener);
    add(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => {
    listeners.delete(listener);
    remove(type, listener);
  };
  return { controller, signal, listeners: () => listeners.size };
}

function bodyOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return ReadableStream.from(
    chunks.map((chunk) => new TextEncoder().encode(chunk)),
  );
}

Deno.test("endOnAbort: a body read to its end leaves no listener on the signal (swamp-club#6429)", async () => {
  const { signal, listeners } = countedSignal();
  let ended = 0;
  const body = endOnAbort(bodyOf("a", "b"), signal, () => ended++);
  assertEquals(listeners(), 1);
  assertEquals(await new Response(body).text(), "ab");
  assertEquals(listeners(), 0);
  assertEquals(ended, 1);
});

Deno.test("endOnAbort: a cancelled body leaves no listener on the signal (swamp-club#6429)", async () => {
  const { signal, listeners } = countedSignal();
  let ended = 0;
  const body = endOnAbort(bodyOf("a", "b"), signal, () => ended++);
  await body.cancel();
  assertEquals(listeners(), 0);
  assertEquals(ended, 1);
});

Deno.test("endOnAbort: a body that fails leaves no listener on the signal (swamp-club#6429)", async () => {
  const { signal, listeners } = countedSignal();
  let ended = 0;
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("the leader went away"));
    },
  });
  const body = endOnAbort(failing, signal, () => ended++);
  await assertRejects(
    () => new Response(body).text(),
    Error,
    "the leader went away",
  );
  assertEquals(listeners(), 0);
  assertEquals(ended, 1);
});

Deno.test("endOnAbort: an abort ends a body still being streamed", async () => {
  const { controller, signal } = countedSignal();
  let cancelled = 0;
  let ended = 0;
  const open = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode("first"));
    },
    cancel() {
      cancelled++;
    },
  });
  const reader = endOnAbort(open, signal, () => ended++).getReader();
  assertEquals((await reader.read()).done, false);
  const next = reader.read();
  controller.abort();
  assertEquals((await next).done, true);
  assertEquals(cancelled, 1);
  assertEquals(ended, 1);
});

Deno.test("endOnAbort: a signal already aborted ends the body at once and gets no listener", async () => {
  const { controller, signal, listeners } = countedSignal();
  controller.abort();
  let ended = 0;
  const body = endOnAbort(bodyOf("a"), signal, () => ended++);
  assertEquals(await new Response(body).text(), "");
  assertEquals(listeners(), 0);
  assertEquals(ended, 1);
});
