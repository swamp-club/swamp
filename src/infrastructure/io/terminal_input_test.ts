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
import { terminalInput } from "./terminal_input.ts";
import type { WindowsConsole } from "./windows_console.ts";

function stdinOf(bytes: Uint8Array) {
  let next = 0;
  return {
    read(buffer: Uint8Array): Promise<number | null> {
      if (next === bytes.length) return Promise.resolve(null);
      buffer[0] = bytes[next++];
      return Promise.resolve(1);
    },
  };
}

function fakeConsole(
  typed: string,
  clipboard: { text?: string; busyFor?: number; padding?: number } = {},
  unitsPerRead = 1,
) {
  const units = typed.split("");
  const memory = Uint16Array.from(
    `${clipboard.text ?? ""}\0${"x".repeat(clipboard.padding ?? 0)}`.split("")
      .map((unit) => unit.charCodeAt(0)),
  );
  const pointer = {} as Deno.PointerObject;
  const calls: string[] = [];
  let busy = clipboard.busyFor ?? 0;
  const fake: WindowsConsole = {
    kernel32: {
      GetStdHandle: () => pointer,
      ReadConsoleW: (_handle, buffer, length, read) => {
        const next = units.splice(0, Math.min(length, unitsPerRead));
        if (next.length === 0) return Promise.resolve(0);
        (buffer as Uint16Array).set(next.map((unit) => unit.charCodeAt(0)));
        (read as Uint32Array)[0] = next.length;
        return Promise.resolve(1);
      },
      GlobalLock: () => (calls.push("lock"), pointer),
      GlobalUnlock: () => calls.push("unlock"),
      GlobalSize: () => BigInt(memory.byteLength),
      RtlMoveMemory: (target) => (target as Uint16Array).set(memory),
    },
    user32: {
      OpenClipboard: () => (calls.push("open"), busy-- > 0 ? 0 : 1),
      GetClipboardData: () => clipboard.text === undefined ? null : pointer,
      CloseClipboard: () => calls.push("close"),
    },
  };
  return { fake, calls };
}

const noStdin = stdinOf(new Uint8Array());

async function readAll(read: () => Promise<string | null>): Promise<string[]> {
  const texts: string[] = [];
  let text: string | null;
  while ((text = await read()) !== null) texts.push(text);
  return texts;
}

Deno.test("terminalInput: decodes a character split across byte reads", async () => {
  const read = terminalInput(
    "linux",
    () => null,
    stdinOf(new TextEncoder().encode("a\u00e9\u{1f511}")),
  );
  assertEquals(await readAll(read), [
    "a",
    "",
    "\u00e9",
    "",
    "",
    "",
    "\u{1f511}",
  ]);
});

Deno.test("terminalInput: returns everything that is waiting", async () => {
  const waiting = new TextEncoder().encode("one\r\u00e9two");
  let reads = 0;
  const read = terminalInput("linux", () => null, {
    read(buffer) {
      if (reads++ > 0) return Promise.resolve(null);
      buffer.set(waiting);
      return Promise.resolve(waiting.length);
    },
  });
  assertEquals(await readAll(read), ["one\r\u00e9two"]);
});

Deno.test("terminalInput: never loads the Windows console elsewhere", () => {
  terminalInput("darwin", () => {
    throw new Error("loaded");
  }, noStdin);
});

Deno.test("terminalInput: reads stdin on Windows when the console cannot load", async () => {
  const read = terminalInput(
    "windows",
    () => null,
    stdinOf(new TextEncoder().encode("ok")),
  );
  assertEquals(await readAll(read), ["o", "k"]);
});

Deno.test("terminalInput: the Windows console delivers whole characters", async () => {
  const { fake } = fakeConsole("\u00e9\u4e2d\u{1f511}\r");
  const read = terminalInput("windows", () => fake, noStdin);
  assertEquals(
    [await read(), await read(), await read(), await read()],
    ["\u00e9", "\u4e2d", "\u{1f511}", "\r"],
  );
});

Deno.test("terminalInput: a Windows read that ends inside a character completes it", async () => {
  const { fake } = fakeConsole("ab\u{1f511}c", {}, 3);
  const read = terminalInput("windows", () => fake, noStdin);
  assertEquals([await read(), await read()], ["ab\u{1f511}", "c"]);
});

Deno.test("terminalInput: Ctrl+V pastes in place among other waiting text", async () => {
  const { fake } = fakeConsole("a\x16b", { text: "$&" }, 10);
  assertEquals(await terminalInput("windows", () => fake, noStdin)(), "a$&b");
});

Deno.test("terminalInput: a failed Windows console read is an error, not an end", async () => {
  const { fake } = fakeConsole("");
  await assertRejects(
    terminalInput("windows", () => fake, noStdin),
    Error,
    "Cannot read from the Windows console",
  );
});

Deno.test("terminalInput: Ctrl+V reads the clipboard up to its terminator", async () => {
  const { fake, calls } = fakeConsole("\x16", {
    text: "tok-\u00e9\u{1f511}",
    padding: 3,
  });
  const read = terminalInput("windows", () => fake, noStdin);
  assertEquals(await read(), "tok-\u00e9\u{1f511}");
  assertEquals(calls, ["open", "lock", "unlock", "close"]);
});

Deno.test("terminalInput: Ctrl+V waits for a clipboard another program holds", async () => {
  const { fake } = fakeConsole("\x16", { text: "tok", busyFor: 2 });
  assertEquals(await terminalInput("windows", () => fake, noStdin)(), "tok");
});

Deno.test("terminalInput: Ctrl+V gives nothing when the clipboard is held or has no text", async () => {
  const held = fakeConsole("\x16", { text: "tok", busyFor: 1000 });
  assertEquals(await terminalInput("windows", () => held.fake, noStdin)(), "");
  assertEquals(held.calls.includes("close"), false);

  const noText = fakeConsole("\x16");
  assertEquals(
    await terminalInput("windows", () => noText.fake, noStdin)(),
    "",
  );
  assertEquals(noText.calls, ["open", "close"]);
});
