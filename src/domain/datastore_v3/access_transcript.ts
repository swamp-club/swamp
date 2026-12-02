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

export type TranscriptQuestion =
  | {
    readonly kind: "decide";
    readonly action: string;
    readonly resource: unknown;
  }
  | {
    readonly kind: "resolve";
    readonly method: string;
    readonly args: readonly unknown[];
  };

/** answers a question as canonical JSON, for the caller and state judged now */
export interface TranscriptAnswerer {
  answer(question: TranscriptQuestion): Promise<string>;
}

export class TranscriptConflictError extends Error {
  constructor(readonly question: string) {
    super(`A read filter answered ${question} two ways in one build`);
    this.name = "TranscriptConflictError";
  }
}

export class AccessTranscriptFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessTranscriptFormatError";
  }
}

interface Entry {
  readonly question: TranscriptQuestion;
  readonly answer: string;
}

/** JSON with object keys sorted at every depth; undefined reads as null */
export function canonicalAnswer(value: unknown): string {
  return JSON.stringify(
    value === undefined ? null : value,
    (_key, v) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
        : v === undefined
        ? null
        : v,
  );
}

export function questionKey(question: TranscriptQuestion): string {
  return question.kind === "decide"
    ? canonicalAnswer(["decide", question.action, question.resource])
    : canonicalAnswer(["resolve", question.method, ...question.args]);
}

export class AccessTranscript {
  private constructor(
    /** the reader features the build's client advertised, sorted */
    readonly features: readonly string[],
    readonly entries: ReadonlyMap<string, Entry>,
  ) {}

  static of(
    features: readonly string[],
    entries: Iterable<Entry>,
  ): AccessTranscript {
    const map = new Map<string, Entry>();
    for (const entry of entries) {
      const key = questionKey(entry.question);
      const held = map.get(key);
      if (held !== undefined && held.answer !== entry.answer) {
        throw new TranscriptConflictError(key);
      }
      map.set(key, { question: entry.question, answer: entry.answer });
    }
    return new AccessTranscript([...new Set(features)].sort(), map);
  }

  get size(): number {
    return this.entries.size;
  }

  sameFeatures(features: readonly string[]): boolean {
    const sorted = [...new Set(features)].sort();
    return sorted.length === this.features.length &&
      sorted.every((feature, i) => feature === this.features[i]);
  }

  /**
   * a filter's output is a function of its answers, asked in order, so a
   * caller giving every recorded answer is asked the same questions and gets
   * the same output
   */
  async replay(
    answerer: TranscriptAnswerer,
    features: readonly string[],
  ): Promise<boolean> {
    if (!this.sameFeatures(features)) return false;
    for (const entry of this.entries.values()) {
      if (await answerer.answer(entry.question) !== entry.answer) return false;
    }
    return true;
  }

  toJSON(): Record<string, unknown> {
    return {
      features: this.features,
      entries: [...this.entries.values()].map((entry) => ({
        question: entry.question,
        answer: entry.answer,
      })),
    };
  }

  static fromJSON(raw: unknown): AccessTranscript {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new AccessTranscriptFormatError("A transcript must be an object");
    }
    const json = raw as Record<string, unknown>;
    const features = json.features;
    if (
      !Array.isArray(features) ||
      !features.every((feature) => typeof feature === "string")
    ) {
      throw new AccessTranscriptFormatError(
        "A transcript's features must be strings",
      );
    }
    if (!Array.isArray(json.entries)) {
      throw new AccessTranscriptFormatError(
        "A transcript's entries must be an array",
      );
    }
    const entries: Entry[] = json.entries.map((rawEntry: unknown) => {
      if (
        typeof rawEntry !== "object" || rawEntry === null ||
        typeof (rawEntry as Record<string, unknown>).answer !== "string"
      ) {
        throw new AccessTranscriptFormatError(
          "A transcript entry needs a question and a string answer",
        );
      }
      const entry = rawEntry as Record<string, unknown>;
      return {
        question: questionFromJSON(entry.question),
        answer: entry.answer as string,
      };
    });
    return AccessTranscript.of(features as string[], entries);
  }
}

function questionFromJSON(raw: unknown): TranscriptQuestion {
  if (typeof raw !== "object" || raw === null) {
    throw new AccessTranscriptFormatError("A question must be an object");
  }
  const json = raw as Record<string, unknown>;
  if (json.kind === "decide" && typeof json.action === "string") {
    return { kind: "decide", action: json.action, resource: json.resource };
  }
  if (
    json.kind === "resolve" && typeof json.method === "string" &&
    Array.isArray(json.args)
  ) {
    return { kind: "resolve", method: json.method, args: json.args };
  }
  throw new AccessTranscriptFormatError(
    "A question is a decide or a resolve",
  );
}

/** collects a build's questions; a second, different answer is a conflict */
export class TranscriptRecorder {
  readonly #entries = new Map<string, Entry>();
  #droppedPartial = false;

  constructor(readonly features: readonly string[]) {}

  record(question: TranscriptQuestion, answer: string): void {
    const key = questionKey(question);
    const held = this.#entries.get(key);
    if (held === undefined) {
      this.#entries.set(key, { question, answer });
    } else if (held.answer !== answer) {
      throw new TranscriptConflictError(key);
    }
  }

  /**
   * the feed left out a commit only some of whose ops the caller may read; a
   * later base holds the readable ones, so the build then differs from a join
   * at a later compaction point
   */
  noteDroppedPartial(): void {
    this.#droppedPartial = true;
  }

  get droppedPartial(): boolean {
    return this.#droppedPartial;
  }

  finish(): AccessTranscript {
    return AccessTranscript.of(this.features, this.#entries.values());
  }
}
