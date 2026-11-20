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

import { UserError } from "../../errors.ts";

export type ResourcePathSegment =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "wildcard" };

const BARE_KEY = /^[^.[\]\s"]+$/;

/**
 * a place inside a resource: `a.b[0].c`, `history[*].id`, `["dotted.key"]`;
 * an index and a key of the same digits name the same member, as a dot path
 * does when it reads an array
 */
export class ResourcePath {
  private constructor(readonly segments: readonly ResourcePathSegment[]) {}

  static parse(text: string): ResourcePath {
    return new ResourcePath(parseSegments(text));
  }

  static fromSegments(segments: readonly ResourcePathSegment[]): ResourcePath {
    if (segments.length === 0) {
      throw new UserError("A resource path needs at least one segment");
    }
    for (const segment of segments) {
      if (
        segment.kind === "index" &&
        (!Number.isSafeInteger(segment.index) || segment.index < 0)
      ) {
        throw new UserError(
          `A resource path index must be a non-negative integer, got ${segment.index}`,
        );
      }
    }
    return new ResourcePath([...segments]);
  }

  get hasWildcard(): boolean {
    return this.segments.some((s) => s.kind === "wildcard");
  }

  /** member names, with the WILDCARD symbol for [*] */
  memberKeys(): (string | typeof WILDCARD)[] {
    return this.segments.map((s) =>
      s.kind === "key" ? s.key : s.kind === "index" ? String(s.index) : WILDCARD
    );
  }

  equals(other: ResourcePath): boolean {
    return this.toString() === other.toString();
  }

  toString(): string {
    let text = "";
    this.segments.forEach((segment, i) => {
      if (segment.kind === "index") text += `[${segment.index}]`;
      else if (segment.kind === "wildcard") text += "[*]";
      else if (BARE_KEY.test(segment.key)) {
        text += i === 0 ? segment.key : `.${segment.key}`;
      } else text += `[${JSON.stringify(segment.key)}]`;
    });
    return text;
  }
}

export const WILDCARD: unique symbol = Symbol("wildcard");

function parseSegments(text: string): ResourcePathSegment[] {
  if (typeof text !== "string") {
    throw new UserError(
      `A resource path must be a string, not a ${typeof text}`,
    );
  }
  if (text.length === 0) {
    throw new UserError("A resource path cannot be empty");
  }
  const segments: ResourcePathSegment[] = [];
  let i = 0;
  const fail = (reason: string): never => {
    throw new UserError(
      `Invalid resource path ${JSON.stringify(text)} at ${i}: ${reason}`,
    );
  };
  const readBareKey = () => {
    const start = i;
    while (
      i < text.length && !'.[]"'.includes(text[i]) && !/\s/.test(text[i])
    ) {
      i++;
    }
    if (i === start) fail("expected a key");
    segments.push({ kind: "key", key: text.slice(start, i) });
  };
  if (text[0] !== "[") readBareKey();
  while (i < text.length) {
    const c = text[i];
    if (c === ".") {
      i++;
      readBareKey();
    } else if (c === "[") {
      i++;
      if (text[i] === "*") {
        i++;
        segments.push({ kind: "wildcard" });
      } else if (text[i] === '"') {
        segments.push({ kind: "key", key: readQuoted() });
      } else {
        const start = i;
        while (i < text.length && text[i] >= "0" && text[i] <= "9") i++;
        const digits = text.slice(start, i);
        if (digits === "") fail("expected an index, * or a quoted key");
        if (digits.length > 1 && digits[0] === "0") {
          fail("an index has no leading zeros");
        }
        const index = Number(digits);
        if (!Number.isSafeInteger(index)) fail("index is too large");
        segments.push({ kind: "index", index });
      }
      if (text[i] !== "]") fail("expected ]");
      i++;
    } else {
      fail(`unexpected ${JSON.stringify(c)}`);
    }
  }
  return segments;

  function readQuoted(): string {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      i += text[i] === "\\" ? 2 : 1;
    }
    if (i >= text.length) fail("unterminated quoted key");
    i++;
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return fail("quoted key is not a valid JSON string");
    }
  }
}
