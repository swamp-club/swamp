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

/**
 * masks a few literal values without the redactor, whose hasSecrets turns off
 * stdout spooling and referencing logs for the whole step
 */
export class OutputMask {
  private constructor(
    private readonly values: readonly string[],
    private readonly encoded: readonly Uint8Array[],
  ) {}

  /** values under 3 characters are ignored, as the redactor ignores them */
  static of(values: readonly string[]): OutputMask | undefined {
    const kept = [...new Set(values.filter((value) => value.length >= 3))]
      .sort((a, b) => b.length - a.length);
    if (kept.length === 0) return undefined;
    const encoder = new TextEncoder();
    return new OutputMask(kept, kept.map((value) => encoder.encode(value)));
  }

  mask(text: string): string {
    let result = text;
    for (const value of this.values) {
      if (result.includes(value)) result = result.split(value).join("***");
    }
    return result;
  }

  matcher(): OutputMaskMatcher {
    return new OutputMaskMatcher(this.encoded);
  }
}

/** reports whether any value appeared in a byte stream, across chunk boundaries */
export class OutputMaskMatcher {
  private found = false;
  private carry = new Uint8Array(0);
  private readonly keep: number;

  constructor(private readonly needles: readonly Uint8Array[]) {
    this.keep = needles.reduce((most, n) => Math.max(most, n.length), 0) - 1;
  }

  get matched(): boolean {
    return this.found;
  }

  feed(chunk: Uint8Array): void {
    if (this.found || chunk.length === 0) return;
    // only a match straddling the boundary needs the carried bytes, so the
    // join is at most two needle lengths long
    const head = chunk.subarray(0, this.keep);
    const seam = new Uint8Array(this.carry.length + head.length);
    seam.set(this.carry);
    seam.set(head, this.carry.length);
    if (this.containsAny(seam) || this.containsAny(chunk)) {
      this.found = true;
      this.carry = new Uint8Array(0);
      return;
    }
    const tail = chunk.length >= this.keep ? chunk : seam;
    this.carry = tail.slice(Math.max(0, tail.length - this.keep));
  }

  private containsAny(haystack: Uint8Array): boolean {
    return this.needles.some((needle) => indexOfBytes(haystack, needle) !== -1);
  }
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  const last = haystack.length - needle.length;
  const first = needle[0];
  for (let i = haystack.indexOf(first); i !== -1 && i <= last;) {
    let j = 1;
    while (j < needle.length && haystack[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
    i = haystack.indexOf(first, i + 1);
  }
  return -1;
}
