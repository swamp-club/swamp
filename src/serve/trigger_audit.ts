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
  type Principal,
  principalToString,
} from "../domain/access/principal.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { AuditOutcome } from "../domain/serve_audit/audit_event.ts";
import { buildAuditEvent } from "../domain/serve_audit/audit_event_builder.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  ScheduledExecutionEvent,
  ScheduledRunAuthorizer,
} from "../libswamp/workflows/scheduled_execution.ts";
import {
  EVENT_SOURCE_PRINCIPAL,
  LIFECYCLE_TIMER_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
  SCHEDULER_PRINCIPAL,
  WEBHOOK_PRINCIPAL,
} from "../domain/access/service_principal.ts";
import type { TimerSkipReason } from "../domain/models/lifecycle_timer.ts";
import type { TriggerSkipReason } from "../domain/models/lifecycle_trigger_firing.ts";
import type { SignalSendOutcome } from "../domain/models/signal_sender.ts";
import type { EventSourceConfigEntry } from "./event_sources/event_source_config.ts";
import type { EventSourceNotice } from "./event_sources/event_source_runner.ts";
import type { WebhookEvent, WebhookRunAuthorizer } from "./webhook.ts";
import type { WebhookRejectionCoalescer } from "./webhook_audit_coalescer.ts";
import type {
  TriggerAuthorization,
  TriggerAuthorizer,
} from "./trigger_authorizer.ts";

const logger = getSwampLogger(["serve", "trigger-audit"]);

export const LOCAL_SOURCE_IP = "127.0.0.1";

export interface TriggerAuditContext {
  readonly auditEmitter?: AuditEmitter;
  readonly instanceId?: string;
}

export interface TriggerAudit {
  readonly principal: Principal;
  readonly action: string;
  readonly outcome: AuditOutcome;
  /** absent for a schedule or a webhook, whose resource is the workflow */
  readonly resourceKind?: string;
  readonly workflowName: string;
  readonly sourceIp: string;
  readonly detail: Readonly<
    Record<string, string | number | boolean | undefined>
  >;
}

function renderDetail(detail: TriggerAudit["detail"]): string {
  return Object.entries(detail)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
}

/**
 * audit must never break a run or a webhook response, so an emitter failure is
 * logged and dropped
 */
export function emitTriggerAuditEvent(
  ctx: TriggerAuditContext,
  audit: TriggerAudit,
): void {
  if (!ctx.auditEmitter) return;
  try {
    ctx.auditEmitter.emit(buildAuditEvent({
      instanceId: ctx.instanceId ?? "unknown",
      category: "execution",
      stage: "response",
      outcome: audit.outcome,
      action: audit.action,
      resourceKind: audit.resourceKind ?? "workflow",
      resourceName: audit.workflowName,
      principalKind: audit.principal.kind,
      principalId: audit.principal.id,
      initiatedBy: principalToString(audit.principal),
      sourceIp: audit.sourceIp,
      requestId: crypto.randomUUID(),
      detail: renderDetail(audit.detail),
    }));
  } catch (error) {
    logger.warn("Failed to emit {action} audit event: {error}", {
      action: audit.action,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function emitTriggerDenial(
  ctx: TriggerAuditContext,
  principal: Principal,
  authorization: TriggerAuthorization,
  sourceIp: string,
  detail: TriggerAudit["detail"],
): void {
  if (!ctx.auditEmitter) return;
  try {
    ctx.auditEmitter.emit(buildAuditEvent({
      instanceId: ctx.instanceId ?? "unknown",
      category: "access",
      stage: "response",
      outcome: "denied",
      action: "run",
      resourceKind: authorization.resource.kind,
      resourceName: authorization.resource.name,
      principalKind: principal.kind,
      principalId: principal.id,
      initiatedBy: principalToString(principal),
      sourceIp,
      requestId: crypto.randomUUID(),
      detail: renderDetail({ ...detail, reason: authorization.reason }),
      decision: {
        action: "run",
        resourceKind: authorization.resource.kind,
        resourceName: authorization.resource.name,
        effect: authorization.decision?.effect ?? "deny",
        grantId: authorization.decision?.grantId ?? null,
        principalGroups: [],
      },
    }));
  } catch (error) {
    logger.warn("Failed to emit trigger denial audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * overlap skips and misses not caught up are failures (the fire was lost);
 * dedup and paused skips are successes; refusals are audited by the authorizer
 */
export function auditScheduledEvent(
  ctx: TriggerAuditContext,
  event: ScheduledExecutionEvent,
): void {
  switch (event.kind) {
    case "schedule_started":
      emitTriggerAuditEvent(ctx, {
        principal: SCHEDULER_PRINCIPAL,
        action: "workflow.schedule.fire",
        outcome: "success",
        workflowName: event.workflowName,
        sourceIp: LOCAL_SOURCE_IP,
        detail: {
          run: event.runId,
          fireTime: event.fireTime,
          replayed: event.replayed || undefined,
          catchUp: event.catchUp || undefined,
        },
      });
      return;
    case "schedule_missed":
      emitTriggerAuditEvent(ctx, {
        principal: SCHEDULER_PRINCIPAL,
        action: "workflow.schedule.missed",
        outcome: event.caughtUp ? "success" : "failure",
        workflowName: event.workflowName,
        sourceIp: LOCAL_SOURCE_IP,
        detail: {
          fireTime: event.fireTime,
          oldestFireTime: event.oldestFireTime,
          missed: event.saturated ? `${event.missedCount}+` : event.missedCount,
          reason: "serve_down",
          caughtUp: event.caughtUp,
        },
      });
      return;
    case "schedule_skipped":
      emitTriggerAuditEvent(ctx, {
        principal: SCHEDULER_PRINCIPAL,
        action: "workflow.schedule.skipped",
        outcome: event.dedupSkip || event.paused ? "success" : "failure",
        workflowName: event.workflowName,
        sourceIp: LOCAL_SOURCE_IP,
        detail: {
          fireTime: event.fireTime,
          replayed: event.replayed || undefined,
          reason: event.paused
            ? "paused"
            : event.dedupSkip
            ? "dedup"
            : "overlap",
          // Quoted: the reason is free text and detail is space-separated.
          pauseReason: event.paused?.reason === undefined
            ? undefined
            : JSON.stringify(event.paused.reason),
          pausedBy: event.paused?.pausedBy,
        },
      });
      return;
  }
}

export function createScheduledRunAuthorizer(
  authorize: TriggerAuthorizer,
  ctx: TriggerAuditContext,
): ScheduledRunAuthorizer {
  return async (request) => {
    const authorization = await authorize(
      SCHEDULER_PRINCIPAL,
      request.workflowName,
    );
    if (!authorization.allowed) {
      emitTriggerDenial(
        ctx,
        SCHEDULER_PRINCIPAL,
        authorization,
        LOCAL_SOURCE_IP,
        {
          fireTime: request.fireTime?.toISOString(),
          replayed: request.replayed || undefined,
        },
      );
    }
    return authorization;
  };
}

/**
 * rejections are coalesced so unauthenticated traffic cannot flood the audit
 * log; refusals are audited by the authorizer
 */
export function auditWebhookEvent(
  ctx: TriggerAuditContext,
  event: WebhookEvent,
  coalescer: WebhookRejectionCoalescer,
): void {
  switch (event.kind) {
    case "webhook_started":
      emitTriggerAuditEvent(ctx, {
        principal: WEBHOOK_PRINCIPAL,
        action: "workflow.webhook.fire",
        outcome: "success",
        workflowName: event.workflowName,
        sourceIp: event.sourceIp ?? "unknown",
        detail: {
          route: event.route,
          run: event.runId,
          replayed: event.replayed || undefined,
        },
      });
      return;
    case "webhook_rejected": {
      const admission = coalescer.admit(event.route, event.reason);
      if (!admission.emit) return;
      emitTriggerAuditEvent(ctx, {
        principal: WEBHOOK_PRINCIPAL,
        action: "workflow.webhook.rejected",
        outcome: "failure",
        workflowName: event.workflowName,
        sourceIp: event.sourceIp ?? "unknown",
        detail: {
          route: event.route,
          reason: event.reason,
          suppressed: admission.suppressed || undefined,
        },
      });
      return;
    }
  }
}

export function createWebhookRunAuthorizer(
  authorize: TriggerAuthorizer,
  ctx: TriggerAuditContext,
): WebhookRunAuthorizer {
  return async (request) => {
    const authorization = await authorize(
      WEBHOOK_PRINCIPAL,
      request.workflowIdOrName,
    );
    if (!authorization.allowed) {
      emitTriggerDenial(
        ctx,
        WEBHOOK_PRINCIPAL,
        authorization,
        request.sourceIp ?? "unknown",
        {
          route: request.route,
          run: request.runId,
          replayed: request.replayed || undefined,
        },
      );
    }
    return authorization;
  };
}

/** the message is left out: it is text for the operator, and an extension's error is never audited */
export function auditEventSourceNotice(
  ctx: TriggerAuditContext,
  entry: EventSourceConfigEntry,
  notice: EventSourceNotice,
): void {
  const audit = (
    action: string,
    outcome: AuditOutcome,
    detail: TriggerAudit["detail"],
  ) =>
    emitTriggerAuditEvent(ctx, {
      principal: EVENT_SOURCE_PRINCIPAL,
      action: `workflow.event_source.${action}`,
      outcome,
      workflowName: entry.signal.workflow,
      sourceIp: LOCAL_SOURCE_IP,
      detail: { source: entry.name, type: entry.type, ...detail },
    });
  switch (notice.kind) {
    case "started":
      return audit("start", "success", { worker: notice.worker });
    case "ended":
      return audit("stop", notice.reason === "ended" ? "success" : "failure", {
        reason: notice.reason,
        errorCode: notice.code,
        event: auditedEventId(notice.event),
        worker: notice.worker,
      });
    case "refused":
      return audit("refused", "failure", {
        errorCode: notice.code,
        event: auditedEventId(notice.event),
      });
  }
}

/** detail is key=value pairs parted by spaces, and the id is text the upstream chose */
function auditedEventId(shown: string | undefined): string | undefined {
  return shown?.replaceAll(" ", "\\u0020").replaceAll("=", "\\u003d");
}

export type LifecycleTimerAuditEvent =
  | {
    readonly kind: "timer_fired";
    readonly behaviorName: string;
    readonly timer: string;
    readonly in: string;
    readonly run: string;
    readonly anchorVersion: number;
    readonly dueAt: string;
    readonly lateMs: number;
    /** absent when the run failed before it reported one */
    readonly runId?: string;
    /** set when the firing ran and failed: it fired, with outcome failure */
    readonly errorCode?: string;
  }
  | {
    readonly kind: "timer_skipped";
    readonly behaviorName: string;
    readonly timer: string;
    readonly reason: TimerSkipReason;
    readonly anchorVersion?: number;
    readonly dueAt?: string;
  };

// a skip that loses nothing succeeds, as a schedule's dedup and paused skips
// do; one where a due firing did not happen fails, as an overlap does
const TIMER_SKIPS_THAT_LOSE_A_FIRING: ReadonlySet<TimerSkipReason> = new Set([
  "transition_pending",
  "too_late",
  "remote_unsupported",
]);

/** a timer firing or skip, on the behavior, as the lifecycle timer service */
export function auditLifecycleTimerEvent(
  ctx: TriggerAuditContext,
  event: LifecycleTimerAuditEvent,
): void {
  if (event.kind === "timer_fired") {
    emitTriggerAuditEvent(ctx, {
      principal: LIFECYCLE_TIMER_PRINCIPAL,
      action: "behavior.lifecycle.timer.fire",
      outcome: event.errorCode === undefined ? "success" : "failure",
      resourceKind: "model",
      workflowName: event.behaviorName,
      sourceIp: LOCAL_SOURCE_IP,
      detail: {
        timer: event.timer,
        in: event.in,
        run: event.run,
        anchorVersion: event.anchorVersion,
        dueAt: event.dueAt,
        lateMs: event.lateMs,
        runId: event.runId,
        errorCode: event.errorCode,
      },
    });
    return;
  }
  emitTriggerAuditEvent(ctx, {
    principal: LIFECYCLE_TIMER_PRINCIPAL,
    action: "behavior.lifecycle.timer.skipped",
    outcome: TIMER_SKIPS_THAT_LOSE_A_FIRING.has(event.reason)
      ? "failure"
      : "success",
    resourceKind: "model",
    workflowName: event.behaviorName,
    sourceIp: LOCAL_SOURCE_IP,
    detail: {
      timer: event.timer,
      reason: event.reason,
      anchorVersion: event.anchorVersion,
      dueAt: event.dueAt,
    },
  });
}

export type LifecycleTriggerAuditEvent =
  | {
    readonly kind: "trigger_fired";
    readonly behaviorName: string;
    readonly trigger: string;
    /** the schedule slot, or the source record's version */
    readonly event: string;
    readonly run: string;
    readonly depth: number;
    readonly runId?: string;
    readonly errorCode?: string;
  }
  | {
    readonly kind: "trigger_signalled";
    readonly behaviorName: string;
    readonly trigger: string;
    readonly event: string;
    readonly depth: number;
    readonly workflow: string;
    readonly key: string;
    readonly scope?: string;
    readonly result: SignalSendOutcome;
  }
  | {
    readonly kind: "trigger_skipped";
    readonly behaviorName: string;
    readonly trigger: string;
    readonly event: string;
    readonly reason: TriggerSkipReason;
    readonly message?: string;
  }
  | {
    /** record versions a look dropped past its cap, never offered */
    readonly kind: "versions_skipped";
    readonly behaviorName: string;
    readonly from: number;
    readonly to: number;
    readonly count: number;
  };

// stale, wrong_state, requires_not_met, claimed and paused lose nothing; every
// other skip is a firing that did not happen
const TRIGGER_SKIPS_THAT_LOSE_NOTHING: ReadonlySet<TriggerSkipReason> = new Set(
  ["stale", "wrong_state", "requires_not_met", "claimed", "paused"],
);

/** a trigger firing or skip, on the behavior, as the lifecycle trigger service */
export function auditLifecycleTriggerEvent(
  ctx: TriggerAuditContext,
  event: LifecycleTriggerAuditEvent,
): void {
  if (event.kind === "trigger_fired") {
    emitTriggerAuditEvent(ctx, {
      principal: LIFECYCLE_TRIGGER_PRINCIPAL,
      action: "behavior.lifecycle.trigger.fire",
      outcome: event.errorCode === undefined ? "success" : "failure",
      resourceKind: "model",
      workflowName: event.behaviorName,
      sourceIp: LOCAL_SOURCE_IP,
      detail: {
        trigger: event.trigger,
        event: event.event,
        run: event.run,
        depth: event.depth,
        runId: event.runId,
        errorCode: event.errorCode,
      },
    });
    return;
  }
  if (event.kind === "trigger_signalled") {
    const { result } = event;
    const refused = result.outcome === "refused" ? result : undefined;
    emitTriggerAuditEvent(ctx, {
      principal: LIFECYCLE_TRIGGER_PRINCIPAL,
      action: "behavior.lifecycle.trigger.signalled",
      outcome: refused === undefined ? "success" : "failure",
      resourceKind: "model",
      workflowName: event.behaviorName,
      sourceIp: LOCAL_SOURCE_IP,
      detail: {
        // quoted: free text, and detail is space-separated
        trigger: JSON.stringify(event.trigger),
        event: event.event,
        workflow: JSON.stringify(event.workflow),
        key: JSON.stringify(event.key),
        scope: event.scope === undefined
          ? undefined
          : JSON.stringify(event.scope),
        outcome: result.outcome,
        depth: event.depth,
        errorCode: refused?.code,
        message: refused && JSON.stringify(refused.message),
      },
    });
    return;
  }
  if (event.kind === "versions_skipped") {
    emitTriggerAuditEvent(ctx, {
      principal: LIFECYCLE_TRIGGER_PRINCIPAL,
      action: "behavior.lifecycle.trigger.versions_skipped",
      outcome: "failure",
      resourceKind: "model",
      workflowName: event.behaviorName,
      sourceIp: LOCAL_SOURCE_IP,
      detail: { from: event.from, to: event.to, count: event.count },
    });
    return;
  }
  emitTriggerAuditEvent(ctx, {
    principal: LIFECYCLE_TRIGGER_PRINCIPAL,
    action: "behavior.lifecycle.trigger.skipped",
    outcome: TRIGGER_SKIPS_THAT_LOSE_NOTHING.has(event.reason)
      ? "success"
      : "failure",
    resourceKind: "model",
    workflowName: event.behaviorName,
    sourceIp: LOCAL_SOURCE_IP,
    detail: {
      trigger: event.trigger,
      event: event.event,
      reason: event.reason,
      message: event.message,
    },
  });
}
