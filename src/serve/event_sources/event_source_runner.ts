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

import { isStopSourceError } from "../../domain/event_sources/event_source.ts";
import { EventSignalMapping } from "../../domain/event_sources/event_signal_mapping.ts";
import type { SignalSender } from "../../domain/models/signal_sender.ts";
import type { TemplateEvaluate } from "../../domain/signal_template.ts";
import type { RunPublisher } from "../../domain/workflows/run_publisher.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  EventSignalEmitter,
  type EventSourceClock,
  type EventStop,
  type EventWait,
} from "./event_signal_emitter.ts";
import {
  type BuiltEventSource,
  type EventSourceBuild,
  untrustedMessage,
} from "./event_source_builder.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";
import type { SourcePlace } from "./source_placements.ts";
import {
  type EventSourcePlacement,
  SourceWorkerGoneError,
} from "./worker_event_source.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

export const FIRST_RESTART_MS = 1_000;
export const LONGEST_RESTART_MS = 5 * 60_000;
const STANDBY_CHECK_MS = 1_000;
const PLACE_CHECK_MS = 1_000;
/** told of any sooner, every start still being recorded would be a refusal */
const QUIET_WAIT_MS = 5_000;

/**
 * standby: this instance may not start it now. Only stopped needs an operator;
 * unplaced: it waits for a worker;
 * stopping: told to end, and its code has not returned yet
 */
export type EventSourceState =
  | "standby"
  | "unplaced"
  | "starting"
  | "running"
  | "retrying"
  | "stopping"
  | "stopped";

export interface EventSourceRunnerStatus {
  readonly state: EventSourceState;
  readonly lastEventAt?: number;
  readonly restarts: number;
  readonly waiting?: EventWait;
  /** the worker it runs on, unless it runs in serve */
  readonly worker?: string;
  /** what an unplaced source needs before it can start */
  readonly waitingFor?: string;
  /** may repeat an extension's own error, so it is for admins and the log only */
  readonly lastError?: string;
}

export type EventSourceNotice =
  | { readonly kind: "started"; readonly worker?: string }
  | {
    readonly kind: "ended";
    /**
     * ended: shutdown, reload or a lost lead; worker_gone: its worker left; the
     * others are the source's own
     */
    readonly reason:
      | "ended"
      | "returned"
      | "failed"
      | "stopped"
      | "worker_gone";
    readonly worker?: string;
    readonly code?: string;
    readonly event?: string;
    readonly message?: string;
  }
  | { readonly kind: "refused"; readonly code: string; readonly event: string };

export interface EventSourceRunnerDeps {
  readonly place: (
    entry: EventSourceConfigEntry,
    options: { readonly lastFailedOn?: string },
  ) => SourcePlace;
  readonly build: (
    entry: EventSourceConfigEntry,
    placement: EventSourcePlacement | undefined,
  ) => Promise<EventSourceBuild>;
  /** whether this instance may act for sources now */
  readonly leads: () => boolean;
  /** false while a reload replaces extension types, when one may be missing */
  readonly typesSettled: () => boolean;
  readonly sender: SignalSender;
  readonly evaluate: TemplateEvaluate;
  readonly publisher: (
    signal: AbortSignal,
  ) => Promise<RunPublisher | undefined>;
  /** why the source's next event would be refused, as far as can be told now */
  readonly foreseenRefusal: (
    entry: EventSourceConfigEntry,
  ) => Promise<string | undefined>;
  readonly clock: EventSourceClock;
  readonly onNotice: (
    entry: EventSourceConfigEntry,
    notice: EventSourceNotice,
  ) => void;
}

type RunEnd =
  | { readonly kind: "stopped" }
  | { readonly kind: "ended" }
  | {
    readonly kind: "failed";
    readonly message: string;
    readonly workerGone: boolean;
  };

/** runs one configured source, one run at a time, until it is stopped or cannot go on */
export class EventSourceRunner {
  readonly entry: EventSourceConfigEntry;
  readonly #deps: EventSourceRunnerDeps;
  readonly #mapping: EventSignalMapping;
  readonly #ending = new AbortController();
  readonly #firstOutcome = Promise.withResolvers<void>();
  #state: EventSourceState = "standby";
  #built: BuiltEventSource | undefined;
  #loop: Promise<void> | undefined;
  #lastEventAt: number | undefined;
  #delivered = 0;
  #restarts = 0;
  #waiting: EventWait | undefined;
  #lastError: string | undefined;
  #worker: string | undefined;
  #waitingFor: string | undefined;
  #lastFailedOn: string | undefined;

  constructor(entry: EventSourceConfigEntry, deps: EventSourceRunnerDeps) {
    this.entry = entry;
    this.#deps = deps;
    this.#mapping = EventSignalMapping.create(entry.signal);
  }

  /** once; a runner that ended is replaced, not started again */
  start(): void {
    this.#loop ??= this.#run().catch((error) => {
      // nothing in the loop is meant to throw; the source must not vanish
      this.#stopFor({
        code: "internal",
        message: `serve failed to run it (${
          error instanceof Error ? error.name : typeof error
        })`,
      });
    }).finally(() => {
      this.#built = undefined;
      this.#firstOutcome.resolve();
    });
  }

  /** resolves once it runs, retries or stopped for the first time */
  get firstOutcome(): Promise<void> {
    return this.#firstOutcome.promise;
  }

  /** resolves once the source's code has returned and no send is under way */
  get ended(): Promise<void> {
    return this.#loop ?? Promise.resolve();
  }

  /** from here on no emit resolves; ended tells when the code has returned */
  end(): void {
    if (this.#ending.signal.aborted) return;
    if (this.#state !== "stopped") this.#state = "stopping";
    this.#ending.abort();
  }

  /** false too for a source that has not been built, which nothing keeps from starting afresh */
  isCurrent(entry: EventSourceConfigEntry, code: unknown): boolean {
    return this.#state === "running" && this.#built !== undefined &&
      this.#built.code === code &&
      this.#built.untrustedCollective() === undefined &&
      JSON.stringify(this.entry) === JSON.stringify(entry);
  }

  status(): EventSourceRunnerStatus {
    return {
      state: this.#state,
      ...(this.#lastEventAt !== undefined
        ? { lastEventAt: this.#lastEventAt }
        : {}),
      restarts: this.#restarts,
      ...(this.#waiting !== undefined ? { waiting: this.#waiting } : {}),
      ...(this.#worker !== undefined ? { worker: this.#worker } : {}),
      ...(this.#state === "unplaced" && this.#waitingFor !== undefined
        ? { waitingFor: this.#waitingFor }
        : {}),
      ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
    };
  }

  async #run(): Promise<void> {
    const { clock, leads, typesSettled } = this.#deps;
    const { signal } = this.#ending;
    let delay = FIRST_RESTART_MS;
    while (!signal.aborted) {
      if (!leads() || !typesSettled()) {
        this.#state = "standby";
        await clock.sleep(STANDBY_CHECK_MS, signal);
        continue;
      }
      const place = this.#deps.place(
        this.entry,
        this.#lastFailedOn === undefined
          ? {}
          : { lastFailedOn: this.#lastFailedOn },
      );
      if (place.kind === "waiting") {
        this.#toldUnplaced(place.waitingFor);
        await clock.sleep(PLACE_CHECK_MS, signal);
        continue;
      }
      this.#waitingFor = undefined;
      this.#state = "starting";
      let failure: string;
      let startAfresh = false;
      try {
        const placement = place.kind === "worker" ? place.placement : undefined;
        this.#worker = placement?.worker;
        const build = await this.#deps.build(this.entry, placement);
        if (signal.aborted) return;
        if (build.kind === "operator") {
          return this.#stopFor({
            code: "not_startable",
            message: build.message,
          });
        } else if (build.kind === "passing") {
          failure = build.message;
        } else {
          const before = this.#delivered;
          const startedAt = clock.now();
          const end = await this.#runOnce(build.built);
          if (end.kind === "stopped" || signal.aborted) return;
          // a lost lead: the loop's start decides when it may run again
          if (end.kind === "ended") {
            this.#state = "standby";
            await clock.sleep(STANDBY_CHECK_MS, signal);
            continue;
          }
          failure = end.message;
          if (!end.workerGone) this.#lastFailedOn = this.#worker;
          // rare network cuts must not add up to a long wait
          startAfresh = this.#delivered > before ||
            (end.workerGone && clock.now() - startedAt >= LONGEST_RESTART_MS);
        }
      } finally {
        this.#worker = undefined;
        if (place.kind === "worker") place.release();
      }
      if (startAfresh) delay = FIRST_RESTART_MS;
      this.#restarts++;
      this.#lastError = failure;
      this.#state = "retrying";
      this.#firstOutcome.resolve();
      logger.warn(
        "Event source {source} is not running and starts again in {seconds}s: {reason}",
        { source: this.entry.name, seconds: delay / 1000, reason: failure },
      );
      await clock.sleep(delay, signal);
      delay = Math.min(delay * 2, LONGEST_RESTART_MS);
    }
  }

  async #runOnce(built: BuiltEventSource): Promise<RunEnd> {
    const { clock, leads } = this.#deps;
    const refusal = await this.#deps.foreseenRefusal(this.entry);
    if (this.#ending.signal.aborted) return { kind: "ended" };
    if (refusal !== undefined) {
      logger.warn(
        "Event source {source} stops at its next event unless this is put right first: {reason}",
        { source: this.entry.name, reason: refusal },
      );
    }
    this.#built = built;
    const run = new AbortController();
    const signal = AbortSignal.any([this.#ending.signal, run.signal]);
    let stopped = false;
    let toldFor: string | undefined;
    const emitter = new EventSignalEmitter({
      source: this.entry.name,
      mapping: this.#mapping,
      sender: this.#deps.sender,
      evaluate: this.#deps.evaluate,
      publisher: this.#deps.publisher,
      leads,
      untrusted: () => {
        const collective = built.untrustedCollective();
        return collective === undefined
          ? undefined
          : untrustedMessage(this.entry.type, collective);
      },
      signal,
      clock,
      onDelivered: () => {
        this.#lastEventAt = clock.now();
        this.#delivered++;
        toldFor = undefined;
      },
      onWait: (wait) => {
        this.#waiting = wait;
        if (wait === undefined || toldFor === wait.event) return;
        if (
          wait.code === "run_not_recorded" &&
          clock.now() - wait.since < QUIET_WAIT_MS
        ) return;
        toldFor = wait.event;
        this.#toldOfWait(wait);
      },
      onStop: (stop) => {
        stopped = true;
        this.#stopFor(stop);
        run.abort();
      },
      onFenced: () => run.abort(),
    });

    this.#state = "running";
    this.#firstOutcome.resolve();
    const on = this.#worker === undefined ? {} : { worker: this.#worker };
    this.#deps.onNotice(this.entry, { kind: "started", ...on });
    if (this.#worker === undefined) {
      logger.info("Event source {source} started", { source: this.entry.name });
    } else {
      logger.info("Event source {source} started on worker {worker}", {
        source: this.entry.name,
        worker: this.#worker,
      });
    }
    let failure: string | undefined;
    let workerGone = false;
    try {
      await built.source.run({ emit: (event) => emitter.emit(event), signal });
    } catch (error) {
      failure = built.shownError(error);
      workerGone = error instanceof SourceWorkerGoneError;
      if (isStopSourceError(error) && !signal.aborted) {
        stopped = true;
        this.#stopFor({ code: "source_gave_up", message: failure });
      }
    }
    const ended = signal.aborted;
    // a send left behind by a source that did not wait for it ends first
    run.abort();
    await emitter.settled();
    this.#built = undefined;
    if (stopped) return { kind: "stopped" };
    this.#deps.onNotice(this.entry, {
      kind: "ended",
      reason: ended
        ? "ended"
        : failure === undefined
        ? "returned"
        : workerGone
        ? "worker_gone"
        : "failed",
      ...on,
    });
    if (ended) return { kind: "ended" };
    return {
      kind: "failed",
      message: failure ?? "its run returned without being told to stop",
      workerGone,
    };
  }

  #toldUnplaced(waitingFor: string): void {
    this.#state = "unplaced";
    this.#firstOutcome.resolve();
    if (this.#waitingFor === waitingFor) return;
    this.#waitingFor = waitingFor;
    logger.warn("Event source {source} does not run: it waits for {what}", {
      source: this.entry.name,
      what: waitingFor,
    });
  }

  #toldOfWait(wait: EventWait): void {
    logger.warn(
      "Event source {source} waits at event {event}, which is not delivered yet ({code}); it is sent again until it is",
      { source: this.entry.name, event: wait.event, code: wait.code },
    );
    this.#deps.onNotice(this.entry, {
      kind: "refused",
      code: wait.code,
      event: wait.event,
    });
  }

  #stopFor(stop: EventStop): void {
    this.#state = "stopped";
    this.#lastError = stop.event === undefined
      ? stop.message
      : `event ${stop.event}: ${stop.message}`;
    this.#firstOutcome.resolve();
    const properties = {
      source: this.entry.name,
      reason: this.#lastError,
      command: "swamp serve reload",
    };
    if (stop.event === undefined) {
      logger.error(
        "Event source {source} is stopped: {reason}. Fix the cause, then run {command}",
        properties,
      );
    } else {
      logger.error(
        "Event source {source} is stopped: {reason}. Fix the cause, or leave the event out with the source's filter, then run {command}",
        properties,
      );
    }
    this.#deps.onNotice(this.entry, {
      kind: "ended",
      reason: "stopped",
      code: stop.code,
      message: this.#lastError,
      ...(stop.event !== undefined ? { event: stop.event } : {}),
      ...(this.#worker !== undefined ? { worker: this.#worker } : {}),
    });
  }
}
