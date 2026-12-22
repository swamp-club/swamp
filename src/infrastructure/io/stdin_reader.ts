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

import { UserError } from "../../domain/errors.ts";
import {
  indicatorSeparator,
  SecretInputIndicator,
} from "./secret_input_indicator.ts";
import { SecretLine } from "./secret_line.ts";
import { type TerminalInput, terminalInput } from "./terminal_input.ts";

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
const DISCARD_QUIET_MS = 100;
const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";

export class MultilineSecretError extends UserError {
  constructor() {
    super(
      "The input had more than one line, so none of it was used. Run the command again and enter a single line.",
    );
    this.name = "MultilineSecretError";
  }
}

/**
 * With `indicator`, shows whether anything was typed, never how much. Refuses
 * input of several lines with MultilineSecretError.
 */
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
    if (indicator) write(indicator.draw());
  };
  const bracketedPaste = supportsBracketedPaste();
  let timer: ReturnType<typeof setInterval> | undefined;

  // Raw before the prompt shows, so nothing typed early is echoed.
  Deno.stdin.setRaw(true);
  try {
    if (bracketedPaste) write(BRACKETED_PASTE_ON);
    write(prompt);
    if (indicator) {
      write(indicatorSeparator(prompt, terminalColumns()) + indicator.draw());
      timer = setInterval(() => {
        if (indicator.tick()) redraw();
      }, INDICATOR_TICK_MS);
    }

    const read = terminalInput();
    let text: string | null;
    while ((text = await read()) !== null) {
      const status = line.push(text);
      if (status !== "unchanged" && indicator?.edited(line.isEmpty)) redraw();
      if (status === "submitted") break;
      if (status === "cancelled") {
        write("\n");
        throw new Error("Cancelled.");
      }
      if (status === "multiline") {
        await discardWaitingInput(read);
        write("\n");
        throw new MultilineSecretError();
      }
    }
    write("\n");
    return line.value;
  } finally {
    clearInterval(timer);
    try {
      if (bracketedPaste) write(BRACKETED_PASTE_OFF);
    } finally {
      Deno.stdin.setRaw(false);
    }
  }
}

/** Without markers, a paste the terminal sends in pieces can look like Enter. */
function supportsBracketedPaste(): boolean {
  return Deno.build.os !== "windows" && Deno.stderr.isTerminal() &&
    Deno.env.get("TERM") !== "dumb";
}

/** Keeps the rest of a refused paste from running in the shell. */
async function discardWaitingInput(read: TerminalInput): Promise<void> {
  let text: string | null;
  do {
    let quiet: ReturnType<typeof setTimeout> | undefined;
    text = await Promise.race([
      // The last read is abandoned; it only ends when the process does.
      read().catch(() => null),
      new Promise<null>((resolve) => {
        quiet = setTimeout(() => resolve(null), DISCARD_QUIET_MS);
      }),
    ]);
    clearTimeout(quiet);
  } while (text !== null);
}

function terminalColumns(): number {
  try {
    return Deno.consoleSize().columns || FALLBACK_COLUMNS;
  } catch {
    return FALLBACK_COLUMNS;
  }
}
