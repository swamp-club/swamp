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
  childNode,
  type ContentProjection,
  defineMember,
  type ProjectionNode,
} from "./content_projection.ts";
import {
  type JsonEventHandler,
  JsonTokenizer,
  type JsonTokenizerOptions,
} from "./json_tokenizer.ts";

/** counts the values a builder made, so tests can show skipped ones never were */
export interface JsonBuildStats {
  valuesBuilt: number;
}

/** paces a check on a build's memory; a throw from onGrowth stops the build */
export interface BuildWatch {
  readonly stepBytes: number;
  /** growthBytes of builtBytes are new since the last call, or about to be decoded */
  onGrowth(builtBytes: number, growthBytes: number): void;
}

// rough V8 costs: they only pace the checks, which measure the heap itself
const CONTAINER_BYTES = 56;
const MEMBER_BYTES = 16;

interface Frame {
  readonly container: Record<string, unknown> | unknown[];
  readonly node: ProjectionNode;
  nextIndex: number;
  key: string;
}

/**
 * builds the part of a document a projection keeps, to the semantics of
 * pruneValue; done once the root value has closed
 */
export class ProjectingBuilder implements JsonEventHandler {
  readonly #root: ProjectionNode;
  readonly #stats?: JsonBuildStats;
  readonly #watch?: BuildWatch;
  readonly #frames: Frame[] = [];
  #built = 0;
  #reported = 0;
  #heldReported = 0;
  #pending: ProjectionNode | undefined;
  #slot: string | number | undefined;
  #result: unknown = undefined;
  #done = false;

  constructor(
    root: ProjectionNode,
    stats?: JsonBuildStats,
    watch?: BuildWatch,
  ) {
    this.#root = root;
    this.#stats = stats;
    this.#watch = watch;
  }

  get done(): boolean {
    return this.#done;
  }

  get result(): unknown {
    return this.#result;
  }

  keep(): boolean {
    const frame = this.#frames[this.#frames.length - 1];
    if (frame === undefined) {
      this.#pending = this.#root;
      this.#slot = undefined;
      return true;
    }
    let slot: string | number;
    let child: ProjectionNode | undefined;
    if (Array.isArray(frame.container)) {
      slot = frame.nextIndex++;
      child = childNode(frame.node, String(slot));
    } else {
      slot = frame.key;
      child = childNode(frame.node, slot);
    }
    if (child === undefined) return false;
    this.#pending = child;
    this.#slot = slot;
    return true;
  }

  buffering(heldBytes: number): void {
    if (this.#watch === undefined) return;
    if (heldBytes - this.#heldReported < this.#watch.stepBytes) return;
    this.#heldReported = heldBytes;
    // all of it is growth: held bytes are outside the heap until decoded
    const built = this.#built + heldBytes;
    this.#watch.onGrowth(built, built - this.#reported);
  }

  decoding(bytes: number): void {
    this.#heldReported = 0;
    this.#grow(bytes);
  }

  key(key: string): void {
    this.#frames[this.#frames.length - 1].key = key;
  }

  startObject(): void {
    this.#open({});
  }

  startArray(): void {
    this.#open([]);
  }

  endObject(): void {
    this.#close();
  }

  endArray(): void {
    this.#close();
  }

  scalar(value: string | number | boolean | null): void {
    const node = this.#pending!;
    if (node.all) this.#attach(value);
    else this.#drop();
    if (this.#frames.length === 0) this.#done = true;
  }

  #open(container: Record<string, unknown> | unknown[]): void {
    const node = this.#pending!;
    this.#grow(CONTAINER_BYTES);
    this.#attach(container);
    this.#frames.push({ container, node, nextIndex: 0, key: "" });
  }

  #close(): void {
    this.#frames.pop();
    if (this.#frames.length === 0) this.#done = true;
  }

  #grow(bytes: number): void {
    if (this.#watch === undefined) return;
    this.#built += bytes;
    const growth = this.#built - this.#reported;
    if (growth < this.#watch.stepBytes) return;
    this.#reported = this.#built;
    this.#watch.onGrowth(this.#built, growth);
  }

  #attach(value: unknown): void {
    if (this.#stats) this.#stats.valuesBuilt++;
    this.#grow(MEMBER_BYTES);
    const parent = this.#frames[this.#frames.length - 1];
    if (parent === undefined) {
      this.#result = value;
    } else if (Array.isArray(parent.container)) {
      parent.container[this.#slot as number] = value;
    } else {
      defineMember(parent.container, this.#slot as string, value);
    }
  }

  /** a later duplicate key replaces an earlier one, as JSON.parse does */
  #drop(): void {
    const parent = this.#frames[this.#frames.length - 1];
    if (
      parent !== undefined && !Array.isArray(parent.container) &&
      Object.hasOwn(parent.container, this.#slot as string)
    ) {
      delete parent.container[this.#slot as string];
    }
  }
}

export interface ProjectedDocument {
  /** undefined when the input had no bytes */
  value: unknown;
  bytes: number;
}

export interface ProjectOptions extends JsonTokenizerOptions {
  stats?: JsonBuildStats;
  watch?: BuildWatch;
}

export async function projectJson(
  chunks: AsyncIterable<Uint8Array>,
  projection: ContentProjection,
  options: ProjectOptions = {},
): Promise<ProjectedDocument> {
  const builder = new ProjectingBuilder(
    projection.root,
    options.stats,
    options.watch,
  );
  const tokenizer = new JsonTokenizer(builder, options);
  let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.length;
    tokenizer.write(chunk);
  }
  if (bytes === 0) return { value: undefined, bytes };
  tokenizer.end();
  return { value: builder.result, bytes };
}
