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
  SENTINEL_MARK,
  SENTINEL_SOURCE,
} from "../vaults/secret_bag_registry.ts";
import type { SecretPattern } from "./secret_pattern.ts";

const MASK = "***";

/** one kind of masking over pieces: what a match may still begin in is held */
interface Stage {
  /** `last` when no more text follows */
  mask(text: string, last: boolean): Masked;
}

interface Masked {
  readonly done: string;
  readonly rest: string;
  readonly found: boolean;
}

/**
 * masks a text that comes in pieces as SecretRedactor masks it whole. Each
 * secret works on the output of the one before, and holds back its own text
 */
export class PieceMasker {
  private readonly stages: { stage: Stage; held: string; ended: boolean }[];
  found = false;
  /** whether the text from some place on became one mask: see maxHeldUnits */
  cutShort = false;

  constructor(
    secrets: readonly SecretPattern[],
    isMaskedSentinel: ((sentinel: string) => boolean) | undefined,
    /** more than this held back for one secret masks all that follows */
    private readonly maxHeldUnits: number,
  ) {
    this.stages = [
      ...(isMaskedSentinel ? [sentinelStage(isMaskedSentinel)] : []),
      ...secrets.map(secretStage),
    ].map((stage) => ({ stage, held: "", ended: false }));
  }

  push(piece: string): string {
    return this.run(piece, false);
  }

  end(): string {
    return this.run("", true);
  }

  private run(piece: string, last: boolean): string {
    let text = piece;
    for (const step of this.stages) {
      if (step.ended) {
        text = "";
        continue;
      }
      if (text === "" && !last) return "";
      const { done, rest, found } = step.stage.mask(step.held + text, last);
      step.held = rest;
      text = done;
      this.found ||= found;
      if (rest.length > this.maxHeldUnits) {
        step.held = "";
        step.ended = true;
        text += MASK;
        this.found = this.cutShort = true;
      }
    }
    return text;
  }
}

function secretStage(secret: SecretPattern): Stage {
  return {
    mask: (text, last) => {
      if (!last) return secret.replaceInStart(text, MASK);
      const done = secret.replaceIn(text, MASK);
      return { done, rest: "", found: done !== text };
    },
  };
}

const SENTINEL_PARTS = [
  ...SENTINEL_MARK,
  ...Array<string>(32).fill("[0-9a-f]"),
  ...["_", "\\d+", "_", "_"],
];
/** SENTINEL_SOURCE cut off at any point by the end of the text */
const SENTINEL_START = new RegExp(
  SENTINEL_PARTS.reduceRight((rest, part) => `${part}(?:${rest}|$)`, ""),
);

function sentinelStage(isMasked: (sentinel: string) => boolean): Stage {
  const whole = new RegExp(SENTINEL_SOURCE, "g");
  return {
    mask: (text, last) => {
      let done = "";
      let from = 0;
      let found = false;
      for (const match of text.matchAll(whole)) {
        const masked = isMasked(match[0]);
        found ||= masked;
        done += text.slice(from, match.index) + (masked ? MASK : match[0]);
        from = match.index + match[0].length;
      }
      const tail = text.slice(from);
      const held = last ? -1 : tail.search(SENTINEL_START);
      return held === -1
        ? { done: done + tail, rest: "", found }
        : { done: done + tail.slice(0, held), rest: tail.slice(held), found };
    },
  };
}
