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

import type {
  EventSource,
  EventSourceRunContext,
  SourceEvent,
  StopSourceError,
} from "./event_source.ts";
import type { EventSourceTypeInfo } from "./event_source_type_registry.ts";
import type {
  EventSource as TestingSource,
  EventSourceRunContext as TestingContext,
  SourceEvent as TestingEvent,
  StopSourceError as TestingStopError,
} from "../../../packages/testing/event_source_types.ts";
import type { EventSourceExport } from "../../../packages/testing/event_source_conformance.ts";

function _events(
  a: TestingEvent,
  b: SourceEvent,
): [SourceEvent, TestingEvent] {
  return [a, b];
}
function _contexts(
  a: TestingContext,
  b: EventSourceRunContext,
): [EventSourceRunContext, TestingContext] {
  return [a, b];
}
function _sources(
  a: TestingSource,
  b: EventSource,
): [EventSource, TestingSource] {
  return [a, b];
}
function _stops(
  a: TestingStopError,
  b: StopSourceError,
): [StopSourceError, TestingStopError] {
  return [a, b];
}
function _create(
  a: EventSourceExport["create"],
): EventSourceTypeInfo["create"] {
  return a;
}
// optional fields are assignable either way, so a new one needs its own check
const _sameEventFields: Record<
  Exclude<keyof SourceEvent, keyof TestingEvent>,
  never
> = {};

Deno.test("testing package event source types: compile-time compatibility check", () => {
  void [_events, _contexts, _sources, _stops, _create, _sameEventFields];
});
