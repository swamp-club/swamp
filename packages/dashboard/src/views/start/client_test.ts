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
import { SIGNED_OUT_CLOSE, StartClient } from "./client.ts";

/** a WebSocket stand-in the test opens and closes by hand */
class FakeSocket {
  static made: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readyState = 0;
  constructor() {
    FakeSocket.made.push(this);
  }
  send() {}
  close() {}
}

async function withFakeSockets(fn: () => Promise<void>) {
  const real = globalThis.WebSocket;
  FakeSocket.made = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  try {
    await fn();
  } finally {
    globalThis.WebSocket = real;
  }
}

Deno.test("StartClient: a close for an ended sign-in reports it and does not reconnect", async () => {
  await withFakeSockets(async () => {
    let signedOut = 0;
    let stopped = 0;
    const client = new StartClient("ws://h/start/ws", "tok", {
      onSignedOut: () => signedOut++,
      onStopped: () => stopped++,
    });
    const opened = client.connect();
    FakeSocket.made[0].onopen?.();
    await opened;
    FakeSocket.made[0].onclose?.({ code: SIGNED_OUT_CLOSE });
    assertEquals(signedOut, 1);
    assertEquals(stopped, 0);
    assertEquals(FakeSocket.made.length, 1, "no reconnect");
    client.close();
  });
});

Deno.test("StartClient: any other close tries to reconnect", async () => {
  await withFakeSockets(async () => {
    let signedOut = 0;
    const client = new StartClient("ws://h/start/ws", "tok", {
      onSignedOut: () => signedOut++,
    });
    const opened = client.connect();
    FakeSocket.made[0].onopen?.();
    await opened;
    FakeSocket.made[0].onclose?.({ code: 1006 });
    assertEquals(signedOut, 0);
    client.close();
  });
});
