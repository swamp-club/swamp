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

import {
  INDICATOR_WIDTH,
  indicatorSeparator,
  SecretInputIndicator,
} from "./secret_input_indicator.ts";
import { SecretLine } from "./secret_line.ts";

/**
 * returns null on a TTY; callers gate on an explicit --stdin flag so they don't
 * block on pipes that never close
 */
export async function readStdin(): Promise<string | null> {
  if (Deno.stdin.isTerminal()) {
    return null;
  }

  const reader = Deno.stdin.readable.getReader();
  const chunks: Uint8Array[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return null;
  }

  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  const decoder = new TextDecoder();
  return decoder.decode(result);
}

const INDICATOR_TICK_MS = 250;
const FALLBACK_COLUMNS = 80;

/** With `indicator`, shows whether anything was typed, never how much. */
export async function readSecretFromTty(
  prompt: string,
  options: { indicator?: boolean } = {},
): Promise<string> {
  if (!Deno.stdin.isTerminal()) {
    throw new Error("Cannot read secret: stdin is not a TTY");
  }

  const encoder = new TextEncoder();
  const write = (text: string) => {
    Deno.stderr.writeSync(encoder.encode(text));
  };
  const line = new SecretLine();
  const indicator = options.indicator && Deno.stderr.isTerminal()
    ? new SecretInputIndicator()
    : undefined;
  const redraw = () => {
    if (indicator) write("\b".repeat(INDICATOR_WIDTH) + indicator.text);
  };
  let timer: ReturnType<typeof setInterval> | undefined;

  // Raw before the prompt shows, so nothing typed early is echoed.
  Deno.stdin.setRaw(true);
  try {
    write(prompt);
    if (indicator) {
      write(indicatorSeparator(prompt, terminalColumns()) + indicator.text);
      timer = setInterval(() => {
        if (indicator.tick()) redraw();
      }, INDICATOR_TICK_MS);
    }

    // One byte at a time leaves whatever follows Enter for the next reader.
    const buf = new Uint8Array(1);
    while (await Deno.stdin.read(buf) !== null) {
      const status = line.push(buf[0]);
      if (status === "submitted") break;
      if (status === "cancelled") {
        write("\n");
        throw new Error("Cancelled.");
      }
      if (status === "edited" && indicator?.edited(line.isEmpty)) redraw();
    }
    write("\n");
    return line.finish();
  } finally {
    clearInterval(timer);
    Deno.stdin.setRaw(false);
  }
}

function terminalColumns(): number {
  try {
    return Deno.consoleSize().columns || FALLBACK_COLUMNS;
  } catch {
    return FALLBACK_COLUMNS;
  }
}
