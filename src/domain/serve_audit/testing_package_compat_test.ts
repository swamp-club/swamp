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

import type { AuditEvent } from "./audit_event.ts";
import type { AuditSinkTypeInfo } from "./audit_sink_type_registry.ts";
import type { AuditSinkContext, AuditSinkWriter } from "./audit_sink_writer.ts";
import type {
  AuditSinkContext as TestingContext,
  AuditSinkEvent,
  AuditSinkWriter as TestingWriter,
} from "../../../packages/testing/audit_sink_types.ts";
import type { AuditSinkExport } from "../../../packages/testing/audit_sink_conformance.ts";

function _events(
  a: AuditSinkEvent,
  b: AuditEvent,
): [AuditEvent, AuditSinkEvent] {
  return [a, b];
}
function _writers(
  a: TestingWriter,
  b: AuditSinkWriter,
): [AuditSinkWriter, TestingWriter] {
  return [a, b];
}
function _contexts(
  a: TestingContext,
  b: AuditSinkContext,
): [AuditSinkContext, TestingContext] {
  return [a, b];
}
function _createSink(
  a: AuditSinkExport["createSink"],
): AuditSinkTypeInfo["createSink"] {
  return a;
}
// optional fields are assignable either way, so a new one needs its own check
const _sameEventFields: Record<
  Exclude<keyof AuditEvent, keyof AuditSinkEvent>,
  never
> = {};

Deno.test("testing package audit sink types: compile-time compatibility check", () => {
  void [_events, _writers, _contexts, _createSink, _sameEventFields];
});
