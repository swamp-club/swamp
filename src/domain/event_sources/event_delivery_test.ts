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
import type { SignalRefusalKind } from "../../libswamp/workflows/signal.ts";
import { decideDelivery } from "./event_delivery.ts";

const act = (code: string) =>
  decideDelivery({ outcome: "refused", code, message: "m" }).action;

Deno.test("decideDelivery: a stored signal and a recorded run are acknowledged", () => {
  for (const outcome of ["accepted", "held"] as const) {
    assertEquals(decideDelivery({ outcome }), {
      action: "acknowledge",
      startedRun: false,
    });
  }
  for (const outcome of ["started", "duplicate"] as const) {
    assertEquals(decideDelivery({ outcome, recorded: true }), {
      action: "acknowledge",
      startedRun: true,
    });
  }
});

Deno.test("decideDelivery: a repeat of a signal that started no run is acknowledged", () => {
  assertEquals(decideDelivery({ outcome: "duplicate" }), {
    action: "acknowledge",
    startedRun: false,
  });
});

Deno.test("decideDelivery: a run not on record yet is asked about again", () => {
  for (const outcome of ["started", "duplicate"] as const) {
    assertEquals(decideDelivery({ outcome, recorded: false }), {
      action: "resend",
      code: "run_not_recorded",
      unrecorded: true,
    });
  }
});

Deno.test("decideDelivery: every refusal a signal can meet has a place", () => {
  // a kind added to SignalRefusalKind fails to compile until it is placed here
  const placed: Record<SignalRefusalKind, "resend" | "stop"> = {
    unknown: "stop",
    no_open_wait: "resend",
    expired: "resend",
    invalid_payload: "stop",
    already_settled: "resend",
    already_pending: "resend",
    scope_mismatch: "stop",
    too_many_pending: "resend",
    closed: "resend",
    unreadable: "stop",
    unsupported: "stop",
    busy: "resend",
    start_denied: "stop",
  };
  for (const [code, action] of Object.entries(placed)) {
    assertEquals(act(code), action, code);
  }
});

Deno.test("decideDelivery: the sender's own refusals, and one it does not know", () => {
  assertEquals(act("failed"), "resend");
  assertEquals(act("aborted"), "resend");
  for (
    const code of [
      "forbidden",
      "not_found",
      "invalid_request",
      "upgrade_required",
      "added_later",
    ]
  ) {
    assertEquals(act(code), "stop", code);
  }
});
