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

const QUESTION = /trust\s+(this|the\s+files\s+in\s+this)\s+folder\?/i;
const OPTION =
  /^([❯>])?\s*(?:\d+\.\s*)?(?:(no, exit)|yes, (?:i trust this folder|proceed))$/i;
const KEY_HINT = /^enter to confirm\b.*\besc to (cancel|exit)$/i;

const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

export interface TrustPromptScreen {
  /** the arrow that moves the highlight to Yes; null when it is there */
  readonly arrowToYes: string | null;
}

/**
 * Claude Code's folder trust prompt, when it is what the screen is asking.
 * The options must be the last thing drawn: a prompt with other output below
 * it is text, not a question.
 */
export function readTrustPrompt(
  rows: readonly string[],
): TrustPromptScreen | null {
  const drawn = rows.map((row) => row.trim()).filter((row) => row !== "");
  if (KEY_HINT.test(drawn.at(-1) ?? "")) drawn.pop();
  const options = drawn.slice(-2).map((row) => OPTION.exec(row));
  const no = options.findIndex((o) => o !== null && o[2] !== undefined);
  const yes = options.findIndex((o) => o !== null && o[2] === undefined);
  if (no === -1 || yes === -1) return null;
  if (!drawn.slice(0, -2).some((row) => QUESTION.test(row))) return null;
  const marked = options.filter((o) => o?.[1] !== undefined);
  if (marked.length !== 1) return null;
  if (options[yes]?.[1] !== undefined) return { arrowToYes: null };
  return { arrowToYes: yes > no ? DOWN : UP };
}

/** follows the trust prompt on one attached terminal, and answers it */
export class TrustPrompt {
  readonly #read: () => readonly string[];
  readonly #send: (keys: string) => void;
  readonly #onAsking: (asking: boolean) => void;
  // history is replayed first, and may pass through a prompt long answered
  #phase: "replaying" | "live" | "closed" = "replaying";
  #asking = false;
  // one answer per prompt: a second click's keys could reach the next question
  #answer: "none" | "moving" | "sent" = "none";

  constructor(options: {
    read: () => readonly string[];
    send: (keys: string) => void;
    onAsking: (asking: boolean) => void;
  }) {
    this.#read = options.read;
    this.#send = options.send;
    this.#onAsking = options.onAsking;
  }

  replayed(): void {
    if (this.#phase !== "replaying") return;
    this.#phase = "live";
    this.screenChanged();
  }

  screenChanged(): void {
    if (this.#phase !== "live") return;
    const prompt = readTrustPrompt(this.#read());
    if (prompt === null) {
      this.#answer = "none";
    } else if (this.#answer === "moving" && prompt.arrowToYes === null) {
      this.#answer = "sent";
      this.#send(ENTER);
    }
    this.#setAsking(prompt !== null);
  }

  /** answers Yes; Enter goes only once the screen shows Yes highlighted */
  trust(): void {
    if (this.#phase !== "live" || this.#answer !== "none") return;
    const prompt = readTrustPrompt(this.#read());
    if (prompt === null) return;
    this.#answer = prompt.arrowToYes === null ? "sent" : "moving";
    this.#send(prompt.arrowToYes ?? ENTER);
  }

  /** the user took over in the terminal, so an unfinished answer is dropped */
  userTyped(): void {
    this.#answer = "none";
  }

  close(): void {
    this.#phase = "closed";
    this.#setAsking(false);
  }

  #setAsking(asking: boolean): void {
    if (asking === this.#asking) return;
    this.#asking = asking;
    this.#onAsking(asking);
  }
}
