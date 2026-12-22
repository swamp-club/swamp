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
import { Utf8StreamDecoder } from "../../domain/utf8_stream_decoder.ts";
import {
  loadWindowsConsole,
  readWindowsConsole,
  type WindowsConsole,
} from "./windows_console.ts";

/** Returns the next typed text, "" when there is none yet, or null at the end. */
export type TerminalInput = () => Promise<string | null>;

export function terminalInput(
  os: typeof Deno.build.os = Deno.build.os,
  load: () => WindowsConsole | null = loadWindowsConsole,
  stdin: { read(buffer: Uint8Array): Promise<number | null> } = Deno.stdin,
): TerminalInput {
  const console = os === "windows" ? load() : null;
  if (console !== null) return () => readWindowsConsole(console);

  const decoder = new Utf8StreamDecoder();
  // One byte at a time leaves whatever follows Enter for the next reader.
  const byte = new Uint8Array(1);
  return async () =>
    await stdin.read(byte) === null
      ? decoder.end() || null
      : decoder.decode(byte);
}
