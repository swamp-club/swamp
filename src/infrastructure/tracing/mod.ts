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

export {
  initTracing,
  type InitTracingConfig,
  shutdownTracing,
} from "./otel_init.ts";
export {
  initLogs,
  type InitLogsConfig,
  shutdownLogs,
} from "./otel_logs_init.ts";
export {
  activeSpanAttributeSetter,
  activeSpanLink,
  bindGeneratorToSpan,
  getTracer,
  type Link,
  markActiveSpanError,
  runDetached,
  type ServerSpanOptions,
  setActiveSpanAttributes,
  setSpanError,
  type Span,
  SpanStatusCode,
  withActiveSpan,
  withGeneratorSpan,
  withPollCycleSpan,
  withRootSpan,
  withServerSpan,
  withSpan,
  withSpanSince,
  withSyncSpan,
} from "./tracer.ts";
export { extractTraceContext, injectTraceContext } from "./propagation.ts";
export { shutdownObservability } from "./otel_shutdown.ts";
export { adoptAuthenticatedParent } from "./adopted_parent.ts";

export {
  runWithParentTrace,
  withGeneratorTraceContext,
} from "./parent_trace.ts";
