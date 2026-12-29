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

import type { SourceEvent } from "./event_source.ts";

export const EVENT_ID_MAX_LENGTH = 1024;
export const EVENT_MAX_DEPTH = 128;

const SHOWN_ID_LENGTH = 128;

/**
 * stands in for an event its source's process refused to send, which JSON
 * would have changed into one serve accepts, or which is too large to send
 */
export class RefusedEvent implements SourceEvent {
  readonly body = undefined;

  constructor(readonly id: string, readonly problem: string) {}
}

/** what is wrong with a value a source emitted; it never repeats the event's content */
export function sourceEventProblem(event: unknown): string | undefined {
  if (event instanceof RefusedEvent) return event.problem;
  if (event === null || typeof event !== "object") {
    return "the event is not an object";
  }
  const { id, body, attributes } = event as Partial<SourceEvent>;
  if (typeof id !== "string" || id === "") {
    return "the event's id is not a non-empty string";
  }
  if (id.length > EVENT_ID_MAX_LENGTH) {
    return `the event's id is longer than ${EVENT_ID_MAX_LENGTH} characters`;
  }
  if (attributes !== undefined) {
    if (
      !isPlainObject(attributes) ||
      Object.values(attributes).some((value) => typeof value !== "string")
    ) {
      return "the event's attributes are not all strings";
    }
  }
  return bodyProblem(body);
}

// a stack, not recursion: the body's depth is the upstream's to choose
function bodyProblem(body: unknown): string | undefined {
  const pending: { value: unknown; depth: number }[] = [
    { value: body, depth: 1 },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth } = next;
    if (
      value === null || typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) continue;
    if (!Array.isArray(value) && !isPlainObject(value)) {
      return "the event's body is not plain JSON data";
    }
    if (depth > EVENT_MAX_DEPTH) {
      return `the event's body nests deeper than ${EVENT_MAX_DEPTH} levels`;
    }
    const items = Array.isArray(value)
      ? Array.from(value)
      : Object.values(value);
    for (const item of items) pending.push({ value: item, depth: depth + 1 });
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** a source may reuse its objects once emit returned; for an event without a problem */
export function copyOfEvent(event: SourceEvent): Required<SourceEvent> {
  return {
    id: event.id,
    body: JSON.parse(JSON.stringify(event.body)),
    attributes: { ...event.attributes },
  };
}

/** an id is the upstream's text, so it is shown quoted, cut and with nothing a terminal acts on */
export function shownEventId(id: string): string {
  const cut = id.length > SHOWN_ID_LENGTH
    ? `${id.slice(0, SHOWN_ID_LENGTH)}...`
    : id;
  return JSON.stringify(cut).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
