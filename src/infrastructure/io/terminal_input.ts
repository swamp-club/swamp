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

const READ_SIZE = 4096;

/** Returns all the text that is waiting, "" when there is none yet, or null at the end. */
export type TerminalInput = () => Promise<string | null>;

export function terminalInput(
  os: typeof Deno.build.os = Deno.build.os,
  load: () => WindowsConsole | null = loadWindowsConsole,
  stdin: { read(buffer: Uint8Array): Promise<number | null> } = Deno.stdin,
): TerminalInput {
  const console = os === "windows" ? load() : null;
  if (console !== null) return () => readWindowsConsole(console);

  const decoder = new Utf8StreamDecoder();
  const buffer = new Uint8Array(READ_SIZE);
  return async () => {
    const count = await stdin.read(buffer);
    return count === null
      ? decoder.end() || null
      : decoder.decode(buffer.subarray(0, count));
  };
}
