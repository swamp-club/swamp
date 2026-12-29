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

/** one decode of all the bytes, read by read; Deno's streaming decoder drops a BOM starting a later chunk */
export class Utf8StreamDecoder {
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  #started = false;

  decode(bytes: Uint8Array): string {
    return this.#strip(this.#decoder.decode(bytes, { stream: true }));
  }

  /** flushes, so a sequence cut off at the end becomes U+FFFD */
  end(): string {
    return this.#strip(this.#decoder.decode());
  }

  #strip(text: string): string {
    if (this.#started || text.length === 0) return text;
    this.#started = true;
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }
}

/** TextDecoderStream without its drop of a BOM starting a later chunk */
export class Utf8DecoderStream extends TransformStream<Uint8Array, string> {
  constructor() {
    const decoder = new Utf8StreamDecoder();
    super({
      transform(chunk, controller) {
        const text = decoder.decode(chunk);
        if (text.length > 0) controller.enqueue(text);
      },
      flush(controller) {
        const text = decoder.end();
        if (text.length > 0) controller.enqueue(text);
      },
    });
  }
}
