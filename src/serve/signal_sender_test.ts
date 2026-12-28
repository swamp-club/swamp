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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { createSignalSender, signalSendOutcome } from "./signal_sender.ts";
import type { SignalDeliveryResult } from "./signal_delivery.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import type { SignalSendRequest } from "../domain/models/signal_sender.ts";
import {
  EVENT_SOURCE_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
} from "../domain/access/service_principal.ts";

const SIGNAL = {
  id: "00000000-0000-4000-8000-000000000001",
  receivedAt: "2026-01-01T00:00:00.000Z",
  submittedBy: "service:lifecycle-trigger",
};
const WORKFLOW = { id: "wf-id", name: "release" };
const RUN = { workflowId: "wf-id", runId: "run-1", recordAvailable: true };

function delivered(duplicate?: true): SignalDeliveryResult {
  return {
    status: "delivered",
    run: RUN,
    data: {
      waitId: "00000000-0000-4000-8000-000000000002",
      signal: SIGNAL,
      ...(duplicate ? { duplicate } : {}),
    },
  } as SignalDeliveryResult;
}

function pending(duplicate?: true): SignalDeliveryResult {
  return {
    status: "pending",
    workflow: WORKFLOW,
    data: {
      signal: SIGNAL,
      heldUntil: "2026-01-01T01:00:00.000Z",
      ...(duplicate ? { duplicate } : {}),
    },
  };
}

function accepted(woke: boolean, duplicate?: true): SignalDeliveryResult {
  return {
    status: "accepted",
    workflow: WORKFLOW,
    ...(woke ? { run: RUN } : {}),
    data: { signal: SIGNAL, ...(duplicate ? { duplicate } : {}) },
  };
}

Deno.test("signalSendOutcome: a woken run is accepted, whether the sender may read the workflow or not", () => {
  assertEquals(signalSendOutcome(delivered()), { outcome: "accepted" });
  assertEquals(signalSendOutcome(accepted(true)), { outcome: "accepted" });
});

Deno.test("signalSendOutcome: a signal kept for a wait not yet open is held", () => {
  assertEquals(signalSendOutcome(pending()), { outcome: "held" });
  assertEquals(signalSendOutcome(accepted(false)), { outcome: "held" });
});

Deno.test("signalSendOutcome: any answer for a key seen before is duplicate", () => {
  for (
    const result of [
      delivered(true),
      pending(true),
      accepted(true, true),
      accepted(false, true),
    ]
  ) {
    assertEquals(signalSendOutcome(result), { outcome: "duplicate" });
  }
});

Deno.test("signalSendOutcome: every refusal is refused with its status as the code", () => {
  const refusals: SignalDeliveryResult[] = [
    { status: "not_found", message: "Signal wait not found" },
    { status: "invalid_payload", message: "Payload refused", errors: ["x"] },
    { status: "no_open_wait", message: "No open wait" },
    { status: "expired", message: "expired" },
    { status: "already_pending", message: "pending" },
    { status: "upgrade_required", message: "upgrade" },
    { status: "failed", message: "Signal delivery failed" },
  ];
  for (const result of refusals) {
    assertEquals(signalSendOutcome(result), {
      outcome: "refused",
      code: result.status,
      message: (result as { message: string }).message,
    });
  }
});

/** a refusal decided from the request alone must not reach delivery */
const UNTOUCHED = new Proxy({}, {
  get(_target, property) {
    throw new Error(`delivery read ctx.${String(property)}`);
  },
}) as ConnectionContext;

function request(
  overrides: Partial<SignalSendRequest> = {},
): SignalSendRequest {
  return {
    workflow: "release",
    key: "approved",
    payload: { verdict: "ship" },
    idempotencyKey: "trigger-fire-1",
    sender: LIFECYCLE_TRIGGER_PRINCIPAL,
    chain: { id: "behavior-1:v3", depth: 2 },
    ...overrides,
  };
}

async function refusalCode(
  overrides: Partial<SignalSendRequest>,
  signal = new AbortController().signal,
): Promise<string | undefined> {
  const outcome = await createSignalSender(UNTOUCHED).send(
    request(overrides),
    signal,
  );
  return outcome.outcome === "refused" ? outcome.code : undefined;
}

Deno.test("createSignalSender: a person's identity as sender is refused before delivery", async () => {
  assertEquals(
    await refusalCode({ sender: { kind: "user", id: "ada" } }),
    "invalid_request",
  );
});

Deno.test("createSignalSender: a scope out of form is refused before delivery, and the reason does not repeat it", async () => {
  for (const scope of ["", "zq\n", "x".repeat(257)]) {
    const outcome = await createSignalSender(UNTOUCHED).send(
      request({ scope }),
      new AbortController().signal,
    );
    assert(outcome.outcome === "refused");
    assertEquals(outcome.code, "invalid_request");
    assert(!JSON.stringify(outcome).includes("zq"));
  }
});

Deno.test("createSignalSender: an idempotency key out of form is refused", async () => {
  assertEquals(
    await refusalCode({ idempotencyKey: "has spaces\n" }),
    "invalid_request",
  );
});

Deno.test("createSignalSender: a malformed chain is refused, so none is stored", async () => {
  for (
    const chain of [
      { id: "", depth: 1 },
      { id: "x".repeat(257), depth: 1 },
      { id: "c", depth: 0 },
      { id: "c", depth: 1.5 },
      { id: "c", depth: Number.MAX_SAFE_INTEGER + 2 },
    ]
  ) {
    assertEquals(await refusalCode({ chain }), "invalid_request");
  }
});

Deno.test("createSignalSender: a request without a chain passes the form checks and reaches delivery", async () => {
  await assertRejects(
    () =>
      createSignalSender(UNTOUCHED).send(
        request({ sender: EVENT_SOURCE_PRINCIPAL, chain: undefined }),
        new AbortController().signal,
      ),
    Error,
    "delivery read ctx.",
  );
});

Deno.test("createSignalSender: a cancelled send is refused before delivery", async () => {
  const controller = new AbortController();
  controller.abort();
  assertEquals(await refusalCode({}, controller.signal), "aborted");
});

Deno.test("signalSendOutcome: a signal that started a run is started, whether the sender may read the workflow or not", () => {
  const run = {
    workflowId: "wf-id",
    runId: "00000000-0000-4000-8000-000000000003",
  };
  const started: SignalDeliveryResult = {
    status: "started",
    workflow: WORKFLOW,
    started: run,
    data: {
      signal: SIGNAL,
      key: "pr-opened",
      workflowId: "wf-id",
      workflowName: "release",
      runId: run.runId,
    },
  };
  assertEquals(signalSendOutcome(started), {
    outcome: "started",
    recorded: false,
  });
  assertEquals(signalSendOutcome(started, true), {
    outcome: "started",
    recorded: true,
  });
  assertEquals(
    signalSendOutcome({
      status: "accepted",
      workflow: WORKFLOW,
      started: run,
      data: { signal: SIGNAL },
    }),
    { outcome: "started", recorded: false },
  );
  assertEquals(
    signalSendOutcome({
      ...started,
      data: { ...started.data, duplicate: true },
    } as SignalDeliveryResult, true),
    { outcome: "duplicate", recorded: true },
  );
  assertEquals(
    signalSendOutcome({ status: "busy", message: "busy" }).outcome,
    "refused",
  );
});
