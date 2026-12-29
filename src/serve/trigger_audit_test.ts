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

import { assertEquals } from "@std/assert";
import { WEBHOOK_PRINCIPAL } from "../domain/access/service_principal.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";
import {
  auditEventSourceNotice,
  auditLifecycleTimerEvent,
  auditLifecycleTriggerEvent,
  auditScheduledEvent,
  auditWebhookEvent,
  createScheduledRunAuthorizer,
  createWebhookRunAuthorizer,
  emitTriggerAuditEvent,
  emitTriggerDenial,
} from "./trigger_audit.ts";
import type { WorkflowId } from "../domain/workflows/workflow_id.ts";
import type { TriggerAuthorizer } from "./trigger_authorizer.ts";
import { WebhookRejectionCoalescer } from "./webhook_audit_coalescer.ts";
import { formatAuditCsvRow } from "./audit_sinks/csv_formatter.ts";
import { formatCefLine } from "./audit_sinks/cef_formatter.ts";

function recorder(): { events: AuditEvent[]; emitter: AuditEmitter } {
  const events: AuditEvent[] = [];
  return {
    events,
    emitter: {
      emit: (event: AuditEvent) => events.push(event),
    } as unknown as AuditEmitter,
  };
}

Deno.test("emitTriggerAuditEvent: records an execution event for the service principal", () => {
  const { events, emitter } = recorder();
  emitTriggerAuditEvent({ auditEmitter: emitter, instanceId: "i-1" }, {
    principal: WEBHOOK_PRINCIPAL,
    action: "workflow.webhook.fire",
    outcome: "success",
    workflowName: "deploy",
    sourceIp: "203.0.113.9",
    detail: { route: "/hooks/gh", run: "r-1", skipped: undefined },
  });
  assertEquals(events.length, 1);
  const [event] = events;
  assertEquals(event.category, "execution");
  assertEquals(event.action, "workflow.webhook.fire");
  assertEquals(event.principalKind, "service");
  assertEquals(event.principalId, "webhook");
  assertEquals(event.initiatedBy, "service:webhook");
  assertEquals(event.resourceKind, "workflow");
  assertEquals(event.resourceName, "deploy");
  assertEquals(event.sourceIp, "203.0.113.9");
  assertEquals(event.detail, "route=/hooks/gh run=r-1");
});

Deno.test("emitTriggerAuditEvent: a throwing emitter is swallowed", () => {
  const emitter = {
    emit: () => {
      throw new Error("wal full");
    },
  } as unknown as AuditEmitter;
  emitTriggerAuditEvent({ auditEmitter: emitter }, {
    principal: WEBHOOK_PRINCIPAL,
    action: "workflow.webhook.fire",
    outcome: "success",
    workflowName: "deploy",
    sourceIp: "127.0.0.1",
    detail: {},
  });
});

Deno.test("emitTriggerAuditEvent: no emitter is a no-op", () => {
  emitTriggerAuditEvent({}, {
    principal: WEBHOOK_PRINCIPAL,
    action: "workflow.webhook.fire",
    outcome: "success",
    workflowName: "deploy",
    sourceIp: "127.0.0.1",
    detail: {},
  });
});

Deno.test("emitTriggerDenial: records an access denial with the decision", () => {
  const { events, emitter } = recorder();
  emitTriggerDenial(
    { auditEmitter: emitter },
    WEBHOOK_PRINCIPAL,
    {
      allowed: false,
      workflowIdOrName: "deploy",
      resource: {
        kind: "workflow",
        name: "deploy",
        fields: { name: "deploy" },
      },
      decision: {
        effect: "deny",
        grantId: "g-1",
        subject: { kind: "service", name: "webhook" },
      },
      reason: "denied",
    },
    "203.0.113.9",
    { route: "/hooks/gh" },
  );
  const [event] = events;
  assertEquals(event.category, "access");
  assertEquals(event.outcome, "denied");
  assertEquals(event.action, "run");
  assertEquals(event.initiatedBy, "service:webhook");
  assertEquals(event.detail, "route=/hooks/gh reason=denied");
  assertEquals(event.decision?.grantId, "g-1");
  assertEquals(event.decision?.effect, "deny");
});

const WF_ID = "wf-1" as WorkflowId;

Deno.test("auditScheduledEvent: a started run is a workflow.schedule.fire", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_started",
    workflowId: WF_ID,
    workflowName: "nightly",
    runId: "run-9",
    fireTime: "2026-09-29T00:00:00.000Z",
    replayed: false,
  });
  assertEquals(events.length, 1);
  assertEquals(events[0].action, "workflow.schedule.fire");
  assertEquals(events[0].outcome, "success");
  assertEquals(events[0].initiatedBy, "service:scheduler");
  assertEquals(events[0].sourceIp, "127.0.0.1");
  assertEquals(events[0].resourceName, "nightly");
  assertEquals(
    events[0].detail,
    "run=run-9 fireTime=2026-09-29T00:00:00.000Z",
  );
});

Deno.test("auditScheduledEvent: a replayed run is flagged", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_started",
    workflowId: WF_ID,
    workflowName: "nightly",
    runId: "run-9",
    replayed: true,
  });
  assertEquals(events[0].detail, "run=run-9 replayed=true");
});

Deno.test("auditScheduledEvent: skips record overlap as failure and dedup as success", () => {
  const { events, emitter } = recorder();
  for (const dedupSkip of [false, true]) {
    auditScheduledEvent({ auditEmitter: emitter }, {
      kind: "schedule_skipped",
      workflowId: WF_ID,
      workflowName: "nightly",
      reason: "x",
      dedupSkip,
      fireTime: "2026-09-29T00:00:00.000Z",
    });
  }
  assertEquals(events.map((e) => [e.action, e.outcome, e.detail]), [
    [
      "workflow.schedule.skipped",
      "failure",
      "fireTime=2026-09-29T00:00:00.000Z reason=overlap",
    ],
    [
      "workflow.schedule.skipped",
      "success",
      "fireTime=2026-09-29T00:00:00.000Z reason=dedup",
    ],
  ]);
});

Deno.test("auditScheduledEvent: a paused skip is a success with the quoted reason and who paused", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_skipped",
    workflowId: WF_ID,
    workflowName: "nightly",
    reason: "paused (stalling serve)",
    paused: { reason: "stalling serve", pausedBy: "user:ops" },
    fireTime: "2026-09-29T00:00:00.000Z",
  });
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_skipped",
    workflowId: WF_ID,
    workflowName: "nightly",
    reason: "paused",
    paused: { pausedBy: "user:ops" },
    replayed: true,
  });
  assertEquals(events.map((e) => [e.action, e.outcome, e.detail]), [
    [
      "workflow.schedule.skipped",
      "success",
      'fireTime=2026-09-29T00:00:00.000Z reason=paused pauseReason="stalling serve" pausedBy=user:ops',
    ],
    [
      "workflow.schedule.skipped",
      "success",
      "replayed=true reason=paused pausedBy=user:ops",
    ],
  ]);
});

Deno.test("auditScheduledEvent: a caught-up run is flagged", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_started",
    workflowId: WF_ID,
    workflowName: "nightly",
    runId: "run-9",
    fireTime: "2026-09-29T00:00:00.000Z",
    replayed: false,
    catchUp: true,
  });
  assertEquals(events[0].action, "workflow.schedule.fire");
  assertEquals(
    events[0].detail,
    "run=run-9 fireTime=2026-09-29T00:00:00.000Z catchUp=true",
  );
});

Deno.test("auditScheduledEvent: a missed fire is a failure unless caught up", () => {
  const { events, emitter } = recorder();
  for (const caughtUp of [false, true]) {
    auditScheduledEvent({ auditEmitter: emitter }, {
      kind: "schedule_missed",
      workflowId: WF_ID,
      workflowName: "nightly",
      fireTime: "2026-09-29T00:00:00.000Z",
      oldestFireTime: "2026-09-28T00:00:00.000Z",
      missedCount: 2,
      saturated: false,
      caughtUp,
    });
  }
  assertEquals(events.map((e) => [e.action, e.outcome, e.resourceName]), [
    ["workflow.schedule.missed", "failure", "nightly"],
    ["workflow.schedule.missed", "success", "nightly"],
  ]);
  assertEquals(events[0].initiatedBy, "service:scheduler");
  assertEquals(
    events[0].detail,
    "fireTime=2026-09-29T00:00:00.000Z oldestFireTime=2026-09-28T00:00:00.000Z missed=2 reason=serve_down caughtUp=false",
  );
  assertEquals(
    events[1].detail,
    "fireTime=2026-09-29T00:00:00.000Z oldestFireTime=2026-09-28T00:00:00.000Z missed=2 reason=serve_down caughtUp=true",
  );
});

Deno.test("auditScheduledEvent: a saturated missed count is reported as a lower bound", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_missed",
    workflowId: WF_ID,
    workflowName: "nightly",
    fireTime: "2026-09-29T00:00:00.000Z",
    oldestFireTime: "2026-09-28T00:00:00.000Z",
    missedCount: 1000,
    saturated: true,
    caughtUp: false,
  });
  assertEquals(events[0].detail?.includes("missed=1000+"), true);
});

Deno.test("auditScheduledEvent: other scheduler events are not audited", () => {
  const { events, emitter } = recorder();
  auditScheduledEvent({ auditEmitter: emitter }, {
    kind: "schedule_fired",
    workflowId: WF_ID,
    workflowName: "nightly",
    fireTime: "2026-09-29T00:00:00.000Z",
  });
  assertEquals(events.length, 0);
});

Deno.test("createScheduledRunAuthorizer: decides as the scheduler and audits refusals", async () => {
  const { events, emitter } = recorder();
  const seen: string[] = [];
  const authorize: TriggerAuthorizer = (principal, workflow) => {
    seen.push(`${principal.kind}:${principal.id}`);
    return Promise.resolve({
      allowed: workflow !== "blocked",
      workflowIdOrName: workflow,
      resource: {
        kind: "workflow",
        name: workflow,
        fields: { name: workflow },
      },
      decision: null,
      reason: workflow === "blocked" ? "denied" : undefined,
    });
  };
  const authorizeRun = createScheduledRunAuthorizer(authorize, {
    auditEmitter: emitter,
  });
  assertEquals(
    (await authorizeRun({ workflowName: "nightly", replayed: false })).allowed,
    true,
  );
  assertEquals(events.length, 0);
  assertEquals(
    (await authorizeRun({
      workflowName: "blocked",
      fireTime: new Date("2026-09-29T00:00:00.000Z"),
      replayed: false,
    })).allowed,
    false,
  );
  assertEquals(seen, ["service:scheduler", "service:scheduler"]);
  assertEquals(events.length, 1);
  assertEquals(events[0].category, "access");
  assertEquals(
    events[0].detail,
    "fireTime=2026-09-29T00:00:00.000Z reason=denied",
  );
});

Deno.test("auditWebhookEvent: a started run is a workflow.webhook.fire from the sender", () => {
  const { events, emitter } = recorder();
  auditWebhookEvent({ auditEmitter: emitter }, {
    kind: "webhook_started",
    route: "/hooks/gh",
    workflowName: "deploy",
    runId: "run-3",
    sourceIp: "203.0.113.9",
    replayed: false,
  }, new WebhookRejectionCoalescer());
  assertEquals(events.length, 1);
  assertEquals(events[0].action, "workflow.webhook.fire");
  assertEquals(events[0].initiatedBy, "service:webhook");
  assertEquals(events[0].sourceIp, "203.0.113.9");
  assertEquals(events[0].detail, "route=/hooks/gh run=run-3");
});

Deno.test("auditWebhookEvent: rejections are coalesced per route and reason", () => {
  const { events, emitter } = recorder();
  let now = 0;
  const coalescer = new WebhookRejectionCoalescer({
    windowMs: 1000,
    now: () => now,
  });
  const reject = () =>
    auditWebhookEvent({ auditEmitter: emitter }, {
      kind: "webhook_rejected",
      route: "/hooks/gh",
      workflowName: "deploy",
      reason: "Invalid signature",
      sourceIp: "198.51.100.7",
    }, coalescer);
  reject();
  reject();
  reject();
  now = 1000;
  reject();
  assertEquals(events.map((e) => [e.action, e.outcome, e.detail]), [
    [
      "workflow.webhook.rejected",
      "failure",
      "route=/hooks/gh reason=Invalid signature",
    ],
    [
      "workflow.webhook.rejected",
      "failure",
      "route=/hooks/gh reason=Invalid signature suppressed=2",
    ],
  ]);
  assertEquals(events[0].resourceName, "deploy");
});

Deno.test("auditWebhookEvent: queued and completed deliveries are not audited", () => {
  const { events, emitter } = recorder();
  const coalescer = new WebhookRejectionCoalescer();
  auditWebhookEvent({ auditEmitter: emitter }, {
    kind: "webhook_queued",
    route: "/hooks/gh",
    workflowName: "deploy",
    runId: "run-1",
  }, coalescer);
  auditWebhookEvent({ auditEmitter: emitter }, {
    kind: "webhook_completed",
    route: "/hooks/gh",
    workflowName: "deploy",
    runId: "r",
  }, coalescer);
  assertEquals(events.length, 0);
});

Deno.test("createWebhookRunAuthorizer: decides as the webhook principal and audits refusals with the sender", async () => {
  const { events, emitter } = recorder();
  const seen: string[] = [];
  const authorize: TriggerAuthorizer = (principal, workflow) => {
    seen.push(`${principal.kind}:${principal.id}`);
    return Promise.resolve({
      allowed: false,
      workflowIdOrName: workflow,
      resource: {
        kind: "workflow",
        name: workflow,
        fields: { name: workflow },
      },
      decision: null,
      reason: "denied",
    });
  };
  const result = await createWebhookRunAuthorizer(authorize, {
    auditEmitter: emitter,
  })({
    workflowIdOrName: "deploy",
    route: "/hooks/gh",
    sourceIp: "203.0.113.9",
    replayed: false,
  });
  assertEquals(result.allowed, false);
  assertEquals(seen, ["service:webhook"]);
  assertEquals(events[0].category, "access");
  assertEquals(events[0].sourceIp, "203.0.113.9");
  assertEquals(events[0].detail, "route=/hooks/gh reason=denied");
});

Deno.test("createWebhookRunAuthorizer: a refusal audit names the run id the sender was told", async () => {
  const { events, emitter } = recorder();
  const authorize: TriggerAuthorizer = (_principal, workflow) =>
    Promise.resolve({
      allowed: false,
      workflowIdOrName: workflow,
      resource: {
        kind: "workflow",
        name: workflow,
        fields: { name: workflow },
      },
      decision: null,
      reason: "denied",
    });
  await createWebhookRunAuthorizer(authorize, { auditEmitter: emitter })({
    workflowIdOrName: "deploy",
    route: "/hooks/gh",
    replayed: false,
    runId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  });
  assertEquals(
    events[0].detail,
    "route=/hooks/gh run=7c9e6679-7425-40de-944b-e07fc1f90ae7 reason=denied",
  );
});

Deno.test("auditLifecycleTimerEvent: a firing is a behavior.lifecycle.timer.fire on the behavior, as the timer service", () => {
  const { events, emitter } = recorder();
  auditLifecycleTimerEvent({ auditEmitter: emitter }, {
    kind: "timer_fired",
    behaviorName: "change-1",
    timer: "escalate",
    in: "review",
    run: "escalate",
    anchorVersion: 4,
    dueAt: "2026-12-14T09:00:00.000Z",
    lateMs: 1500,
    runId: "run-1",
  });
  assertEquals(events.length, 1);
  const event = events[0];
  assertEquals(event.action, "behavior.lifecycle.timer.fire");
  assertEquals(event.category, "execution");
  assertEquals(event.outcome, "success");
  assertEquals(event.resourceKind, "model");
  assertEquals(event.resourceName, "change-1");
  assertEquals(event.principalKind, "service");
  assertEquals(event.initiatedBy, "service:lifecycle-timer");
  assertEquals(event.sourceIp, "127.0.0.1");
  assertEquals(
    event.detail,
    "timer=escalate in=review run=escalate anchorVersion=4 dueAt=2026-12-14T09:00:00.000Z lateMs=1500 runId=run-1",
  );
});

Deno.test("auditLifecycleTimerEvent: a skip that loses a firing fails, one that loses nothing succeeds", () => {
  const outcomes: Record<string, string> = {};
  for (
    const reason of [
      "stale",
      "wrong_state",
      "transition_pending",
      "claimed",
      "too_late",
      "paused",
      "remote_unsupported",
      "requires_not_met",
    ] as const
  ) {
    const { events, emitter } = recorder();
    auditLifecycleTimerEvent({ auditEmitter: emitter }, {
      kind: "timer_skipped",
      behaviorName: "change-1",
      timer: "escalate",
      reason,
      anchorVersion: 4,
    });
    assertEquals(events[0].action, "behavior.lifecycle.timer.skipped");
    assertEquals(events[0].resourceKind, "model");
    assertEquals(
      events[0].detail,
      `timer=escalate reason=${reason} anchorVersion=4`,
    );
    outcomes[reason] = events[0].outcome;
  }
  assertEquals(outcomes, {
    stale: "success",
    wrong_state: "success",
    transition_pending: "failure",
    claimed: "success",
    too_late: "failure",
    paused: "success",
    remote_unsupported: "failure",
    requires_not_met: "success",
  });
});

Deno.test("auditLifecycleTimerEvent: a firing that ran and failed is a fire event with outcome failure and its error code, with no run id when it had none, and exports as such", () => {
  const { events, emitter } = recorder();
  auditLifecycleTimerEvent({ auditEmitter: emitter }, {
    kind: "timer_fired",
    behaviorName: "change-1",
    timer: "review:escalate",
    in: "review",
    run: "escalate",
    anchorVersion: 4,
    dueAt: "2026-12-14T09:00:00.000Z",
    lateMs: 1500,
    errorCode: "method_execution_failed",
  });
  assertEquals(events.length, 1);
  const event = events[0];
  assertEquals(event.action, "behavior.lifecycle.timer.fire");
  assertEquals(event.outcome, "failure");
  assertEquals(
    event.detail,
    "timer=review:escalate in=review run=escalate anchorVersion=4 dueAt=2026-12-14T09:00:00.000Z lateMs=1500 errorCode=method_execution_failed",
  );
  const csv = formatAuditCsvRow(event);
  assertEquals(csv.includes("behavior.lifecycle.timer.fire"), true, csv);
  assertEquals(csv.includes("failure"), true, csv);
  assertEquals(csv.includes("errorCode=method_execution_failed"), true, csv);
  const cef = formatCefLine(event);
  assertEquals(cef.includes("outcome=failure"), true, cef);
});

Deno.test("auditLifecycleTriggerEvent: a firing is a behavior.lifecycle.trigger.fire as the trigger service, and a skip that loses a firing fails", () => {
  const fired = recorder();
  auditLifecycleTriggerEvent({ auditEmitter: fired.emitter }, {
    kind: "trigger_fired",
    behaviorName: "change-1",
    trigger: "self reaching review -> approve",
    event: "v3",
    run: "approve",
    depth: 2,
    runId: "run-1",
  });
  assertEquals(fired.events[0].action, "behavior.lifecycle.trigger.fire");
  assertEquals(fired.events[0].initiatedBy, "service:lifecycle-trigger");
  assertEquals(fired.events[0].resourceKind, "model");
  const outcomes: Record<string, string> = {};
  for (
    const reason of [
      "stale",
      "claimed",
      "claim_failed",
      "trigger_chain_too_deep",
      "target_missing",
      "requires_not_met",
    ] as const
  ) {
    const { events, emitter } = recorder();
    auditLifecycleTriggerEvent({ auditEmitter: emitter }, {
      kind: "trigger_skipped",
      behaviorName: "change-1",
      trigger: "t",
      event: "v3",
      reason,
    });
    assertEquals(events[0].action, "behavior.lifecycle.trigger.skipped");
    outcomes[reason] = events[0].outcome;
  }
  assertEquals(outcomes, {
    stale: "success",
    claimed: "success",
    claim_failed: "failure",
    trigger_chain_too_deep: "failure",
    target_missing: "failure",
    requires_not_met: "success",
  });
});

Deno.test("auditLifecycleTriggerEvent: a signal is a behavior.lifecycle.trigger.signalled naming where it went and how it ended; only a refusal fails", () => {
  const base = {
    kind: "trigger_signalled",
    behaviorName: "change-1",
    trigger: "t",
    event: "v3",
    depth: 2,
    workflow: "deploy",
    key: "ready",
  } as const;
  const results = [
    { outcome: "accepted" },
    { outcome: "held" },
    { outcome: "started", recorded: false },
    { outcome: "duplicate" },
  ] as const;
  for (const result of results) {
    const { events, emitter } = recorder();
    auditLifecycleTriggerEvent({ auditEmitter: emitter }, {
      ...base,
      result,
    });
    assertEquals(events[0].action, "behavior.lifecycle.trigger.signalled");
    assertEquals(events[0].initiatedBy, "service:lifecycle-trigger");
    assertEquals([events[0].resourceKind, events[0].resourceName], [
      "model",
      "change-1",
    ]);
    assertEquals(events[0].outcome, "success");
    assertEquals(
      events[0].detail,
      `trigger="t" event=v3 workflow="deploy" key="ready" outcome=${result.outcome} depth=2`,
    );
  }
  const { events, emitter } = recorder();
  auditLifecycleTriggerEvent({ auditEmitter: emitter }, {
    ...base,
    scope: "a outcome=accepted",
    result: { outcome: "refused", code: "forbidden", message: "no grant" },
  });
  assertEquals(events[0].outcome, "failure");
  assertEquals(
    events[0].detail,
    'trigger="t" event=v3 workflow="deploy" key="ready" scope="a outcome=accepted" outcome=refused depth=2 errorCode=forbidden message="no grant"',
  );
});

Deno.test("auditLifecycleTriggerEvent: versions a look dropped past its cap are a failed behavior.lifecycle.trigger.versions_skipped naming the range", () => {
  const { events, emitter } = recorder();
  auditLifecycleTriggerEvent({ auditEmitter: emitter }, {
    kind: "versions_skipped",
    behaviorName: "change-1",
    from: 6,
    to: 15,
    count: 10,
  });
  assertEquals(events.length, 1);
  const event = events[0];
  assertEquals(event.action, "behavior.lifecycle.trigger.versions_skipped");
  assertEquals(event.outcome, "failure");
  assertEquals(event.initiatedBy, "service:lifecycle-trigger");
  assertEquals(event.resourceKind, "model");
  assertEquals(event.detail, "from=6 to=15 count=10");
  const csv = formatAuditCsvRow(event);
  assertEquals(
    csv.includes("behavior.lifecycle.trigger.versions_skipped"),
    true,
    csv,
  );
  assertEquals(formatCefLine(event).includes("outcome=failure"), true);
});

Deno.test("auditEventSourceNotice: starts, ends and refusals are recorded on the workflow as service:event-source, without the message", () => {
  const { events, emitter } = recorder();
  const entry = {
    name: "orders",
    type: "@acme/kafka",
    config: { password: "zq" },
    signal: { workflow: "deploy", key: "k", filter: "zq" },
  };
  const audit = (notice: Parameters<typeof auditEventSourceNotice>[2]) =>
    auditEventSourceNotice({ auditEmitter: emitter }, entry, notice);
  audit({ kind: "started" });
  audit({ kind: "ended", reason: "ended" });
  audit({ kind: "ended", reason: "failed" });
  audit({ kind: "ended", reason: "returned" });
  audit({
    kind: "ended",
    reason: "stopped",
    code: "forbidden",
    event: '"e reason=ended"',
    message: "zq",
  });
  audit({ kind: "refused", code: "busy", event: '"e-2"' });
  audit({ kind: "started", worker: "plant-7" });
  audit({ kind: "ended", reason: "worker_gone", worker: "plant-7" });
  assertEquals(
    events.map((event) => [event.action, event.outcome, event.detail]),
    [
      [
        "workflow.event_source.start",
        "success",
        "source=orders type=@acme/kafka",
      ],
      [
        "workflow.event_source.stop",
        "success",
        "source=orders type=@acme/kafka reason=ended",
      ],
      [
        "workflow.event_source.stop",
        "failure",
        "source=orders type=@acme/kafka reason=failed",
      ],
      [
        "workflow.event_source.stop",
        "failure",
        "source=orders type=@acme/kafka reason=returned",
      ],
      [
        "workflow.event_source.stop",
        "failure",
        'source=orders type=@acme/kafka reason=stopped errorCode=forbidden event="e\\u0020reason\\u003dended"',
      ],
      [
        "workflow.event_source.refused",
        "failure",
        'source=orders type=@acme/kafka errorCode=busy event="e-2"',
      ],
      [
        "workflow.event_source.start",
        "success",
        "source=orders type=@acme/kafka worker=plant-7",
      ],
      [
        "workflow.event_source.stop",
        "failure",
        "source=orders type=@acme/kafka reason=worker_gone worker=plant-7",
      ],
    ],
  );
  assertEquals(events[0].initiatedBy, "service:event-source");
  assertEquals(events[0].resourceName, "deploy");
  assertEquals(JSON.stringify(events).includes("zq"), false);
});
