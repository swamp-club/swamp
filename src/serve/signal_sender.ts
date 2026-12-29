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

import { principalToString } from "../domain/access/principal.ts";
import { isServicePrincipal } from "../domain/access/service_principal.ts";
import type {
  SignalSender,
  SignalSendOutcome,
  SignalSendRequest,
} from "../domain/models/signal_sender.ts";
import {
  IDEMPOTENCY_KEY_FORM,
  isIdempotencyKey,
  SignalChainSchema,
} from "../domain/workflows/signal_wait.ts";
import {
  isWaitScope,
  WAIT_SCOPE_FORM,
} from "../domain/workflows/wait_scope.ts";
import type { AccessCaller, ConnectionContext } from "./handlers/shared.ts";
import {
  deliverAnswerAndContinue,
  emitSignalResponseAudit,
  type SignalDeliveryResult,
} from "./signal_delivery.ts";
import { signalRunRecorded } from "./signal_start.ts";
import { LOCAL_SOURCE_IP } from "./trigger_audit.ts";

function refused(code: string, message: string): SignalSendOutcome {
  return { outcome: "refused", code, message };
}

/**
 * a woken run is accepted and a signal kept for an unopened wait held, told
 * apart by the server-only run field
 */
export function signalSendOutcome(
  result: SignalDeliveryResult,
  recorded = false,
): SignalSendOutcome {
  switch (result.status) {
    case "delivered":
      return { outcome: result.data.duplicate ? "duplicate" : "accepted" };
    case "pending":
      return { outcome: result.data.duplicate ? "duplicate" : "held" };
    case "accepted":
      if (result.started) {
        return {
          outcome: result.data.duplicate ? "duplicate" : "started",
          recorded,
        };
      }
      return {
        outcome: result.data.duplicate
          ? "duplicate"
          : result.run
          ? "accepted"
          : "held",
      };
    case "started":
      return {
        outcome: result.data.duplicate ? "duplicate" : "started",
        recorded,
      };
    default:
      return refused(result.status, result.message);
  }
}

function requestRefusal(
  request: SignalSendRequest,
): SignalSendOutcome | undefined {
  // a person's identity would deliver, and be audited, as that person
  if (!isServicePrincipal(request.sender)) {
    return refused(
      "invalid_request",
      `Signal refused: sender "${
        principalToString(request.sender)
      }" is not a service principal`,
    );
  }
  if (request.scope !== undefined && !isWaitScope(request.scope)) {
    return refused(
      "invalid_request",
      `Signal refused: the scope must be ${WAIT_SCOPE_FORM}`,
    );
  }
  if (!isIdempotencyKey(request.idempotencyKey)) {
    return refused(
      "invalid_request",
      `Signal refused: the idempotency key must be ${IDEMPOTENCY_KEY_FORM}`,
    );
  }
  if (
    request.chain !== undefined &&
    !SignalChainSchema.safeParse(request.chain).success
  ) {
    return refused(
      "invalid_request",
      "Signal refused: the chain needs an id and a positive whole depth",
    );
  }
  return undefined;
}

/** a third transport beside the HTTP route and the WebSocket, for serve's own services */
export function createSignalSender(ctx: ConnectionContext): SignalSender {
  return {
    async send(request, signal) {
      if (signal.aborted) {
        return refused("aborted", "Signal refused: the send was cancelled");
      }
      const refusal = requestRefusal(request);
      if (refusal) return refusal;

      const caller: AccessCaller = {
        principal: request.sender,
        collectives: [],
        groups: [],
        sourceIp: LOCAL_SOURCE_IP,
        agent: undefined,
      };
      const requestId = crypto.randomUUID();
      let named = request.workflow;
      let resolved = false;
      let denied: { workflow: string; lookupFailed: boolean } | undefined;
      const result = await deliverAnswerAndContinue(
        ctx,
        caller,
        {
          requestId,
          workflow: request.workflow,
          key: request.key,
          ...(request.scope !== undefined ? { scope: request.scope } : {}),
          payload: request.payload,
          holdEarly: true,
          acceptsReceipt: true,
          idempotencyKey: request.idempotencyKey,
          ...(request.chain !== undefined
            ? { chain: { id: request.chain.id, depth: request.chain.depth } }
            : {}),
        },
        { principal: request.sender },
        {
          onWorkflowResolved: (name) => {
            named = name;
            resolved = true;
          },
          onSignalDenied: (workflow, lookupFailed) => {
            denied = { workflow, lookupFailed };
          },
          answer: (result) =>
            emitSignalResponseAudit(ctx, caller, requestId, named, result),
        },
      );
      // no outside caller reads this, so it may tell a denial from an absence
      if (result.status === "not_found" && denied !== undefined) {
        const { workflow, lookupFailed } = denied;
        if (lookupFailed) {
          return refused("failed", `Workflow ${workflow} could not be read`);
        }
        const sender = principalToString(request.sender);
        return refused(
          "forbidden",
          `${sender} may not signal workflow ${workflow}: allow it the signal action on workflow:${workflow}`,
        );
      }
      if (result.status === "not_found" && !resolved) {
        return refused("not_found", `No workflow has the name or id ${named}`);
      }
      const started = "started" in result ? result.started : undefined;
      return signalSendOutcome(
        result,
        started !== undefined && await signalRunRecorded(ctx, started),
      );
    },
  };
}
