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
import { KEEP_ALL } from "./content_projection.ts";
import {
  type BuildWatch,
  type JsonBuildStats,
  ProjectingBuilder,
} from "./json_projector.ts";
import {
  type JsonEventHandler,
  JsonTokenizer,
  type JsonTokenizerOptions,
} from "./json_tokenizer.ts";
import { ResourcePath } from "./resource_path.ts";

// a store may yield a whole item as one chunk, which would build every element
const SLICE_BYTES = 64 * 1024;

interface Frame {
  readonly isArray: boolean;
  nextIndex: number;
  key: string;
}

/** skips everything off the path and builds the target array one element at a time */
class ArrayIteratingHandler implements JsonEventHandler {
  readonly #keys: readonly string[];
  readonly #target: string;
  readonly #stats?: JsonBuildStats;
  readonly #onRoot?: (kind: JsonRootKind) => void;
  readonly #watch?: BuildWatch;
  /** watches the text read on the way to the array */
  readonly #outer: ProjectingBuilder;
  readonly #frames: Frame[] = [];
  #out: unknown[] = [];
  #element: ProjectingBuilder | null = null;
  #targetPending = false;
  #emitting = false;
  #found = false;

  constructor(
    path: ResourcePath,
    stats?: JsonBuildStats,
    onRoot?: (kind: JsonRootKind) => void,
    watch?: BuildWatch,
  ) {
    this.#keys = path.memberKeys() as string[];
    this.#target = path.toString();
    this.#stats = stats;
    this.#onRoot = onRoot;
    this.#watch = watch;
    this.#outer = new ProjectingBuilder(KEEP_ALL, undefined, watch);
  }

  drain(): unknown[] {
    const out = this.#out;
    this.#out = [];
    return out;
  }

  keep(): boolean {
    if (this.#element) return this.#element.keep();
    if (this.#emitting) {
      this.#element = new ProjectingBuilder(
        KEEP_ALL,
        this.#stats,
        this.#watch,
      );
      return this.#element.keep();
    }
    const depth = this.#frames.length;
    if (depth === 0) return true;
    const frame = this.#frames[depth - 1];
    const member = frame.isArray ? String(frame.nextIndex++) : frame.key;
    if (member !== this.#keys[depth - 1]) return false;
    if (depth === this.#keys.length) {
      if (this.#found) {
        throw new UserError(
          `Cannot iterate ${this.#target}: the resource names it more than once`,
        );
      }
      this.#targetPending = true;
    }
    return true;
  }

  buffering(heldBytes: number): void {
    (this.#element ?? this.#outer).buffering(heldBytes);
  }

  decoding(bytes: number): void {
    (this.#element ?? this.#outer).decoding(bytes);
  }

  key(key: string): void {
    if (this.#element) this.#element.key(key);
    else this.#frames[this.#frames.length - 1].key = key;
  }

  startObject(): void {
    if (this.#element) return this.#element.startObject();
    if (this.#frames.length === 0) this.#onRoot?.("object");
    this.#refuseNonArrayTarget("an object");
    this.#frames.push({ isArray: false, nextIndex: 0, key: "" });
  }

  startArray(): void {
    if (this.#element) return this.#element.startArray();
    if (this.#frames.length === 0) this.#onRoot?.("array");
    if (this.#targetPending) {
      this.#targetPending = false;
      this.#emitting = true;
    }
    this.#frames.push({ isArray: true, nextIndex: 0, key: "" });
  }

  endObject(): void {
    if (this.#element) {
      this.#element.endObject();
      return this.#settleElement();
    }
    this.#frames.pop();
  }

  endArray(): void {
    if (this.#element) {
      this.#element.endArray();
      return this.#settleElement();
    }
    if (this.#emitting) {
      this.#emitting = false;
      this.#found = true;
    }
    this.#frames.pop();
  }

  scalar(value: string | number | boolean | null): void {
    if (this.#element) {
      this.#element.scalar(value);
      return this.#settleElement();
    }
    if (this.#frames.length === 0) this.#onRoot?.("scalar");
    this.#refuseNonArrayTarget(value === null ? "null" : `a ${typeof value}`);
  }

  #settleElement(): void {
    if (this.#element?.done) {
      this.#out.push(this.#element.result);
      this.#element = null;
    }
  }

  #refuseNonArrayTarget(found: string): void {
    if (!this.#targetPending) return;
    throw new UserError(
      `Cannot iterate ${this.#target}: it holds ${found}, not an array`,
    );
  }
}

export type JsonRootKind = "object" | "array" | "scalar";

export interface IterateOptions extends JsonTokenizerOptions {
  stats?: JsonBuildStats;
  /** told the document root's kind as it opens; a throw stops the iteration */
  onRoot?: (kind: JsonRootKind) => void;
  /** each element is a build of its own */
  watch?: BuildWatch;
}

/** a path the document does not hold yields nothing */
export async function* iterateJsonArray(
  chunks: AsyncIterable<Uint8Array>,
  path: ResourcePath | string,
  options: IterateOptions = {},
): AsyncGenerator<unknown> {
  const parsed = typeof path === "string" ? ResourcePath.parse(path) : path;
  if (parsed.hasWildcard) {
    throw new UserError(
      `Cannot iterate ${parsed.toString()}: an iteration path names one array, without [*]`,
    );
  }
  const handler = new ArrayIteratingHandler(
    parsed,
    options.stats,
    options.onRoot,
    options.watch,
  );
  const tokenizer = new JsonTokenizer(handler, options);
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    for (let at = 0; at < chunk.length; at += SLICE_BYTES) {
      tokenizer.write(chunk.subarray(at, at + SLICE_BYTES));
      yield* handler.drain();
    }
  }
  if (bytes === 0) return;
  tokenizer.end();
  yield* handler.drain();
}
