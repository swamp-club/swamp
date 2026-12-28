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

import { EVENT_SOURCE_PRINCIPAL } from "../../domain/access/service_principal.ts";
import { decideDelivery } from "../../domain/event_sources/event_delivery.ts";
import {
  eventIdempotencyKey,
  type EventSignalMapping,
} from "../../domain/event_sources/event_signal_mapping.ts";
import type { SourceEvent } from "../../domain/event_sources/event_source.ts";
import {
  copyOfEvent,
  shownEventId,
  sourceEventProblem,
} from "../../domain/event_sources/source_event.ts";
import type {
  SignalSender,
  SignalSendOutcome,
} from "../../domain/models/signal_sender.ts";
import type { TemplateEvaluate } from "../../domain/signal_template.ts";
import type { RunPublisher } from "../../domain/workflows/run_publisher.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { isLeaseLost } from "../run_publisher.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

const FIRST_RESEND_MS = 250;
const LONGEST_RESEND_MS = 30_000;
/** longer than the lock wait a launched run may sit in before it is recorded */
export const UNRECORDED_LIMIT_MS = 10 * 60_000;

export interface EventSourceClock {
  readonly now: () => number;
  /** resolves early, without an error, when signal is aborted */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface EventWait {
  /** why the event is not delivered yet: a refusal's code, or run_not_recorded */
  readonly code: string;
  readonly since: number;
  /** the id as it may be shown */
  readonly event: string;
}

export interface EventStop {
  readonly message: string;
  readonly code: string;
  readonly event?: string;
}

export interface EventSignalEmitterDeps {
  readonly source: string;
  readonly mapping: EventSignalMapping;
  readonly sender: SignalSender;
  readonly evaluate: TemplateEvaluate;
  /** whether this instance may still act for the source */
  readonly leads: () => boolean;
  readonly untrusted: () => string | undefined;
  /**
   * asked for before each send, so it holds the lease the run commits under;
   * undefined where nothing replicates
   */
  readonly publisher: (
    signal: AbortSignal,
  ) => Promise<RunPublisher | undefined>;
  /** the run's own: once aborted no emit resolves */
  readonly signal: AbortSignal;
  readonly clock: EventSourceClock;
  readonly onDelivered: () => void;
  readonly onWait: (wait: EventWait | undefined) => void;
  /** the source cannot get past this event; the caller aborts signal */
  readonly onStop: (stop: EventStop) => void;
  /** this instance lost the lead; the caller aborts signal */
  readonly onFenced: () => void;
}

/** the emit of one run of a source: at most one event at a time, resolved only once swamp holds it */
export class EventSignalEmitter {
  readonly #deps: EventSignalEmitterDeps;
  #pending: Promise<void> | undefined;

  constructor(deps: EventSignalEmitterDeps) {
    this.#deps = deps;
  }

  emit(event: SourceEvent): Promise<void> {
    const { signal } = this.#deps;
    if (signal.aborted) return Promise.reject(endedError());
    if (this.#pending !== undefined) {
      return Promise.reject(
        new Error("emit was called while an earlier emit is still pending"),
      );
    }
    const delivery = this.#deliver(event);
    const pending = delivery.catch(() => {}).finally(() => {
      this.#pending = undefined;
      this.#deps.onWait(undefined);
    });
    this.#pending = pending;
    // the abort answers at once, though a send already begun runs to its end
    return new Promise<void>((resolve, reject) => {
      const ended = () => reject(endedError());
      signal.addEventListener("abort", ended, { once: true });
      delivery.then(resolve, reject).finally(() =>
        signal.removeEventListener("abort", ended)
      );
    });
  }

  /** resolves once no send is under way */
  async settled(): Promise<void> {
    await this.#pending;
  }

  async #deliver(event: SourceEvent): Promise<void> {
    const { source, mapping, signal } = this.#deps;
    const problem = sourceEventProblem(event);
    if (problem !== undefined) {
      const id = (event as Partial<SourceEvent> | null)?.id;
      throw this.#stop(
        "invalid_event",
        problem,
        typeof id === "string" ? shownEventId(id) : undefined,
      );
    }
    const copy = copyOfEvent(event);
    const shown = shownEventId(copy.id);
    this.#checkMayAct(shown);
    const mapped = await mapping.map(source, copy, this.#deps.evaluate);
    if (signal.aborted) throw endedError();
    if (mapped.kind === "failed") {
      throw this.#stop("mapping_failed", mapped.message, shown);
    }
    if (mapped.kind === "signal") {
      const { kind: _, ...values } = mapped;
      await this.#send(
        { ...values, idempotencyKey: eventIdempotencyKey(source, copy.id) },
        shown,
      );
    }
    this.#checkMayAct(shown);
    if (signal.aborted) throw endedError();
    this.#deps.onDelivered();
  }

  async #send(
    values: {
      readonly scope?: string;
      readonly payload: Record<string, unknown>;
      readonly idempotencyKey: string;
    },
    shown: string,
  ): Promise<void> {
    const { mapping, signal, clock } = this.#deps;
    const { workflow, key } = mapping;
    const startedAt = clock.now();
    let unrecordedSince: number | undefined;
    for (
      let delay = FIRST_RESEND_MS;;
      delay = Math.min(delay * 2, LONGEST_RESEND_MS)
    ) {
      this.#checkMayAct(shown);
      let publisher: RunPublisher | undefined;
      let outcome: SignalSendOutcome;
      try {
        publisher = await this.#deps.publisher(signal);
        this.#checkMayAct(shown);
        outcome = await this.#deps.sender.send({
          workflow,
          key,
          ...values,
          sender: EVENT_SOURCE_PRINCIPAL,
        }, signal);
      } catch (error) {
        if (signal.aborted) throw endedError();
        if (isLeaseLost(error)) {
          this.#deps.onFenced();
          throw endedError();
        }
        // the error's text may hold the payload, so only its class is said
        logger.debug(
          "Sending an event of source {source} failed: {error}",
          {
            source: this.#deps.source,
            error: error instanceof Error ? error.name : typeof error,
          },
        );
        outcome = { outcome: "refused", code: "failed", message: "" };
      }
      const decision = decideDelivery(outcome);
      switch (decision.action) {
        case "acknowledge":
          if (decision.startedRun) await this.#published(publisher);
          return;
        case "stop":
          if (signal.aborted) throw endedError();
          throw this.#stop(
            decision.code,
            refusalText(decision.code, workflow, key),
            shown,
          );
        case "resend":
          if (decision.unrecorded) {
            unrecordedSince ??= clock.now();
            if (clock.now() - unrecordedSince >= UNRECORDED_LIMIT_MS) {
              throw this.#stop(
                decision.code,
                `the run it started of workflow ${workflow} was not recorded within ${
                  UNRECORDED_LIMIT_MS / 60_000
                } minutes`,
                shown,
              );
            }
          }
          if (signal.aborted) throw endedError();
          this.#deps.onWait({
            code: decision.code,
            since: startedAt,
            event: shown,
          });
      }
      await clock.sleep(delay, signal);
    }
  }

  async #published(publisher: RunPublisher | undefined): Promise<void> {
    try {
      await publisher?.published();
    } catch (error) {
      if (isLeaseLost(error)) this.#deps.onFenced();
      throw endedError();
    }
  }

  #checkMayAct(shown: string): void {
    const { signal, leads, untrusted } = this.#deps;
    if (signal.aborted) throw endedError();
    if (!leads()) {
      this.#deps.onFenced();
      throw endedError();
    }
    const refused = untrusted();
    if (refused !== undefined) throw this.#stop("untrusted", refused, shown);
  }

  #stop(code: string, message: string, event: string | undefined): Error {
    this.#deps.onStop({
      code,
      message,
      ...(event !== undefined ? { event } : {}),
    });
    return new Error("the event was refused and its source is stopped");
  }
}

function endedError(): Error {
  return new Error("the source was stopped before the event was delivered");
}

/** serve reload applies no grant, so a source started again too early stops again */
const NEW_GRANT_NOTE =
  "a new grant counts once 'swamp access reload --server <url>' has applied it, which 'swamp serve reload' does not do";

export function missingSignalGrantText(workflow: string): string {
  return `service:event-source may not signal workflow ${workflow}: allow it the signal action on workflow:${workflow}; ${NEW_GRANT_NOTE}`;
}

/** the refusal's own message may repeat the payload, so it is not used */
function refusalText(code: string, workflow: string, key: string): string {
  switch (code) {
    case "forbidden":
      return missingSignalGrantText(workflow);
    case "not_found":
      return `no workflow has the name or id ${workflow}`;
    case "unknown":
      return `workflow ${workflow} does not exist, or takes the key ${key} neither on a wait_for_signal step nor as trigger.signal`;
    case "invalid_payload":
      return `workflow ${workflow} refuses the payload for key ${key}`;
    case "start_denied":
      return `the run this signal starts of workflow ${workflow} is not allowed: a grant or the access settings refuse service:signal-trigger the run action on it; ${NEW_GRANT_NOTE}`;
    case "scope_mismatch":
      return `workflow ${workflow} does not take this scope for key ${key}`;
    case "invalid_request":
      return `the signal for workflow ${workflow} is out of form; a scope is at most 256 characters with no control characters`;
    default:
      return `workflow ${workflow} refused the signal for key ${key}`;
  }
}
