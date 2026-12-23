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
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["io", "windows-console"]);

const STD_INPUT_HANDLE = -10;
const CF_UNICODETEXT = 13;
const READ_UNITS = 1024;
const CTRL_V = "\x16";
const CLIPBOARD_ATTEMPTS = 5;
const CLIPBOARD_RETRY_MS = 20;

export interface Kernel32Console {
  GetStdHandle(id: number): Deno.PointerValue;
  ReadConsoleW(
    handle: Deno.PointerValue,
    buffer: BufferSource,
    length: number,
    read: BufferSource,
    control: null,
  ): Promise<number>;
  GlobalLock(memory: Deno.PointerValue): Deno.PointerValue;
  GlobalUnlock(memory: Deno.PointerValue): number;
  GlobalSize(memory: Deno.PointerValue): number | bigint;
  RtlMoveMemory(
    target: BufferSource,
    source: Deno.PointerValue,
    bytes: bigint,
  ): void;
}

export interface User32Clipboard {
  OpenClipboard(owner: null): number;
  GetClipboardData(format: number): Deno.PointerValue;
  CloseClipboard(): number;
}

export interface WindowsConsole {
  readonly kernel32: Kernel32Console;
  readonly user32: User32Clipboard;
}

const KERNEL32_SYMBOLS = {
  GetStdHandle: { parameters: ["i32"], result: "pointer" },
  ReadConsoleW: {
    parameters: ["pointer", "buffer", "u32", "buffer", "pointer"],
    result: "i32",
    nonblocking: true,
  },
  GlobalLock: { parameters: ["pointer"], result: "pointer" },
  GlobalUnlock: { parameters: ["pointer"], result: "i32" },
  GlobalSize: { parameters: ["pointer"], result: "usize" },
  RtlMoveMemory: {
    parameters: ["buffer", "pointer", "usize"],
    result: "void",
  },
} as const;

const USER32_SYMBOLS = {
  OpenClipboard: { parameters: ["pointer"], result: "i32" },
  GetClipboardData: { parameters: ["u32"], result: "pointer" },
  CloseClipboard: { parameters: [], result: "i32" },
} as const;

let loaded: WindowsConsole | null | undefined;

export function loadWindowsConsole(): WindowsConsole | null {
  if (loaded === undefined) {
    try {
      loaded = {
        kernel32: Deno.dlopen("kernel32.dll", KERNEL32_SYMBOLS).symbols,
        user32: Deno.dlopen("user32.dll", USER32_SYMBOLS).symbols,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.debug`Unicode console input unavailable: ${reason}`;
      loaded = null;
    }
  }
  return loaded;
}

/**
 * Reads the console as UTF-16, because a byte read returns the console's legacy
 * code page. Ctrl+V reads the clipboard: a raw classic console never pastes it.
 */
export async function readWindowsConsole(
  console: WindowsConsole,
): Promise<string> {
  const handle = console.kernel32.GetStdHandle(STD_INPUT_HANDLE);
  let text = await readUnits(console.kernel32, handle, READ_UNITS);
  if (isHighSurrogate(text.slice(-1))) {
    text += await readUnits(console.kernel32, handle, 1);
  }
  if (!text.includes(CTRL_V)) return text;
  const pasted = await readClipboardText(console);
  return text.replaceAll(CTRL_V, () => pasted);
}

async function readUnits(
  kernel32: Kernel32Console,
  handle: Deno.PointerValue,
  length: number,
): Promise<string> {
  const units = new Uint16Array(length);
  const read = new Uint32Array(1);
  const ok = await kernel32.ReadConsoleW(handle, units, length, read, null);
  if (ok === 0 || read[0] === 0) {
    throw new Error("Cannot read from the Windows console");
  }
  return Array.from(
    units.subarray(0, read[0]),
    (unit) => String.fromCharCode(unit),
  ).join("");
}

function isHighSurrogate(unit: string): boolean {
  return unit >= "\ud800" && unit <= "\udbff";
}

async function readClipboardText(
  { kernel32, user32 }: WindowsConsole,
): Promise<string> {
  // Another program can hold the clipboard for a moment.
  for (let attempt = 1; user32.OpenClipboard(null) === 0; attempt++) {
    if (attempt === CLIPBOARD_ATTEMPTS) return "";
    await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_RETRY_MS));
  }
  try {
    const memory = user32.GetClipboardData(CF_UNICODETEXT);
    if (memory === null) return "";
    const source = kernel32.GlobalLock(memory);
    if (source === null) return "";
    try {
      const units = new Uint16Array(Number(kernel32.GlobalSize(memory)) >> 1);
      kernel32.RtlMoveMemory(units, source, BigInt(units.byteLength));
      const end = units.indexOf(0);
      return new TextDecoder("utf-16le", { ignoreBOM: true }).decode(
        end === -1 ? units : units.subarray(0, end),
      );
    } finally {
      kernel32.GlobalUnlock(memory);
    }
  } finally {
    user32.CloseClipboard();
  }
}
