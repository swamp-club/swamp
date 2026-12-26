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
  DispatchWrites,
  Upload,
  WriteOutcomeUnknownError,
  type WriteReply,
} from "./dispatch_writes.ts";

const reply = (body: string): WriteReply => ({ status: 200, body });

Deno.test("DispatchWrites: a repeat waits for the first write and gets its reply", async () => {
  const writes = new DispatchWrites();
  const first = Promise.withResolvers<WriteReply>();
  let runs = 0;
  const write = () => {
    runs++;
    return first.promise;
  };
  const original = writes.run(1, 1, write);
  const repeat = writes.run(1, 1, write);
  first.resolve(reply("saved"));
  assertEquals(await original, reply("saved"));
  assertEquals(await repeat, reply("saved"));
  assertEquals(await writes.run(1, 1, write), reply("saved"));
  assertEquals(runs, 1);
});

Deno.test("DispatchWrites: a repeat of a failed write gets the same failure", async () => {
  const writes = new DispatchWrites();
  let runs = 0;
  const write = () => {
    runs++;
    return Promise.reject(new Error("disk full"));
  };
  await assertRejects(() => writes.run(1, 1, write), Error, "disk full");
  await assertRejects(() => writes.run(1, 1, write), Error, "disk full");
  assertEquals(runs, 1);
});

Deno.test("DispatchWrites: a late original of an answered write is refused, not run", async () => {
  const writes = new DispatchWrites();
  await writes.run(1, 1, () => Promise.resolve(reply("a")));
  await writes.run(2, 2, () => Promise.resolve(reply("b")));
  assertEquals(writes.size, 1);
  let ran = false;
  await assertRejects(
    () =>
      writes.run(1, 1, () => {
        ran = true;
        return Promise.resolve(reply("again"));
      }),
    WriteOutcomeUnknownError,
  );
  assertEquals(ran, false);
});

Deno.test("DispatchWrites: replies past either limit are dropped oldest first, and a dropped write is never run again", async () => {
  for (const limit of [{ maxReplies: 2 }, { maxBytes: 300 }]) {
    const writes = new DispatchWrites(limit);
    for (let seq = 1; seq <= 5; seq++) {
      await writes.run(seq, 1, () => Promise.resolve(reply("x")));
    }
    assertEquals(writes.size, 2);
    await assertRejects(
      () => writes.run(1, 1, () => Promise.resolve(reply("again"))),
      WriteOutcomeUnknownError,
    );
    assertEquals(
      await writes.run(5, 1, () => Promise.resolve(reply("again"))),
      reply("x"),
    );
  }
});

Deno.test("DispatchWrites: a write still running is kept past the limit", async () => {
  const writes = new DispatchWrites({ maxReplies: 1 });
  const slow = Promise.withResolvers<WriteReply>();
  const original = writes.run(1, 1, () => slow.promise);
  for (let seq = 2; seq <= 4; seq++) {
    await writes.run(seq, 1, () => Promise.resolve(reply("x")));
  }
  const repeat = writes.run(1, 1, () => Promise.resolve(reply("again")));
  slow.resolve(reply("slow"));
  assertEquals(await original, reply("slow"));
  assertEquals(await repeat, reply("slow"));
});

const bytes = (text: string) => new TextEncoder().encode(text);

Deno.test("Upload: reports what arrived, then the saved file", async () => {
  const upload = new Upload();
  const source = new TransformStream<Uint8Array, Uint8Array>();
  const input = source.writable.getWriter();
  const text = new Response(upload.body(source.readable)).text();
  await input.write(bytes("abc"));
  await waitFor(
    () => upload.state().state === "receiving",
    "serve waits for more of the body",
  );
  assertEquals(upload.state().receivedBytes, 3);
  await input.close();
  assertEquals(await text, "abc");
  assertEquals(upload.state(), { state: "saving", receivedBytes: 3 });
  upload.settle({ reply: reply('{"version":1}') });
  assertEquals(upload.state(), {
    state: "saved",
    receivedBytes: 3,
    handle: { version: 1 },
  });
});

Deno.test("Upload: discard ends a body that never finishes, and waits for the save to unwind", async () => {
  const upload = new Upload();
  const source = new TransformStream<Uint8Array, Uint8Array>();
  const saving = new Response(upload.body(source.readable)).text().catch(
    (error: Error) => upload.settle({ error: error.message }),
  );
  assertEquals((await upload.discard()).state, "failed");
  await saving;
});

Deno.test("DispatchWrites: a writer takes one upload, and another only after a failed one", () => {
  const writes = new DispatchWrites();
  const upload = writes.beginUpload("w");
  assertEquals(writes.beginUpload("w"), undefined);
  upload!.settle({ error: "disk full" });
  const second = writes.beginUpload("w");
  second!.settle({ reply: reply("{}") });
  assertEquals(writes.beginUpload("w"), undefined);
});

Deno.test("DispatchWrites: a write that arrives after a higher number was dropped still runs", async () => {
  const writes = new DispatchWrites({ maxReplies: 1 });
  const reply = { status: 200, body: "{}" };
  for (const seq of [3, 4]) {
    await writes.run(seq, 1, () => Promise.resolve(reply));
  }
  await assertRejects(
    () => writes.run(3, 1, () => Promise.resolve(reply)),
    WriteOutcomeUnknownError,
  );
  let ran = 0;
  await writes.run(2, 1, () => {
    ran++;
    return Promise.resolve(reply);
  });
  assertEquals(ran, 1);
});
