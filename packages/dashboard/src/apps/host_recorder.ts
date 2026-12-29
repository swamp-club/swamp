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
  AUDIO_MAX_BYTES,
  AUDIO_MAX_SECONDS,
  type AudioRecordEnd,
  type AudioRecordStart,
  type HostMessage,
} from "../../../app-sdk/bridge.ts";
import type { Timers } from "../client/connection.ts";

/** Ample for speech, and keeps a full-length recording well under the byte ceiling. */
export const AUDIO_BITS_PER_SECOND = 32_000;

export interface CaptureHandlers {
  /** The running total of recorded bytes. */
  onBytes(total: number): void;
  /** Input loudness, 0 to 1. */
  onLevel(level: number): void;
  onFailure(reason: string): void;
}

export interface AudioCapture {
  readonly mimeType: string;
  /** Ends the recording, releases the microphone, and resolves with every byte. */
  finish(): Promise<ArrayBuffer>;
  /** Releases the microphone without waiting for the bytes. */
  abort(): void;
}

/** The browser's microphone, behind a port so the recorder is testable. */
export interface AudioMedia {
  /** Why this page cannot record, or null when it can. */
  unavailable(): string | null;
  supportsMimeType(mimeType: string): boolean;
  /** Rejects with a `NotAllowedError` when the viewer or browser refuses. */
  capture(
    options: { readonly mimeType?: string; readonly bitsPerSecond: number },
    handlers: CaptureHandlers,
  ): Promise<AudioCapture>;
}

export type RecorderPost = (
  message: HostMessage,
  transfer?: Transferable[],
) => void;

type Active =
  | { readonly id: string; phase: "requesting"; pending: AudioRecordEnd | null }
  | {
    readonly id: string;
    phase: "recording" | "finishing";
    readonly capture: AudioCapture;
    readonly startedAt: number;
    readonly timer: number;
  };

/** One app's recordings, run in the dashboard's realm: an app frame's opaque origin cannot hold a microphone grant. */
export class HostRecorder {
  readonly #media: AudioMedia;
  readonly #post: RecorderPost;
  readonly #timers: Timers;
  readonly #now: () => number;
  #active: Active | null = null;
  #closed = false;

  constructor(
    media: AudioMedia,
    post: RecorderPost,
    timers: Timers,
    now: () => number = Date.now,
  ) {
    this.#media = media;
    this.#post = post;
    this.#timers = timers;
    this.#now = now;
  }

  start(message: AudioRecordStart): void {
    if (this.#closed) return;
    const { id } = message;
    if (this.#active !== null) {
      this.#state(id, "error", "This app is already recording.");
      return;
    }
    const unavailable = this.#media.unavailable();
    if (unavailable !== null) {
      this.#state(id, "unsupported", unavailable);
      return;
    }
    const seconds = Math.min(
      message.maxSeconds ?? AUDIO_MAX_SECONDS,
      AUDIO_MAX_SECONDS,
    );
    const mimeType = message.mimeType !== undefined &&
        this.#media.supportsMimeType(message.mimeType)
      ? message.mimeType
      : undefined;
    const active: Active = { id, phase: "requesting", pending: null };
    this.#active = active;
    this.#state(id, "requesting");
    this.#media.capture(
      { mimeType, bitsPerSecond: AUDIO_BITS_PER_SECOND },
      {
        onBytes: (total) => {
          if (total >= AUDIO_MAX_BYTES) this.#finish(id, "byte_limit");
        },
        onLevel: (level) => {
          if (this.#isRecording(id)) {
            this.#post({
              kind: "audio-record-state",
              id,
              status: "recording",
              level,
            });
          }
        },
        onFailure: (reason) => this.#fail(id, reason),
      },
    ).then((capture) => {
      if (this.#active !== active || this.#closed) {
        capture.abort();
        return;
      }
      if (active.pending !== null) {
        capture.abort();
        this.#active = null;
        this.#state(id, "error", "Stopped before the microphone opened.");
        return;
      }
      this.#active = {
        id,
        phase: "recording",
        capture,
        startedAt: this.#now(),
        timer: this.#timers.setTimer(
          () => this.#finish(id, "time_limit"),
          seconds * 1000,
        ),
      };
      this.#state(id, "recording");
    }).catch((error: unknown) => {
      if (this.#active !== active) return;
      this.#active = null;
      const denied = error instanceof Error && error.name === "NotAllowedError";
      this.#state(
        id,
        denied ? "denied" : "error",
        denied
          ? "The microphone was refused."
          : error instanceof Error
          ? error.message
          : String(error),
      );
    });
  }

  stop(id: string): void {
    this.#finish(id, "stopped");
  }

  /** The dashboard went hidden: whatever is recording ends and is delivered. */
  hide(): void {
    if (this.#active !== null) this.#finish(this.#active.id, "hidden");
  }

  /** The broker closed: the microphone is released and nothing more is sent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const active = this.#active;
    this.#active = null;
    if (active === null) return;
    if (active.phase === "requesting") return;
    this.#timers.clearTimer(active.timer);
    active.capture.abort();
  }

  #isRecording(id: string): boolean {
    return this.#active?.id === id && this.#active.phase === "recording";
  }

  #finish(id: string, ended: AudioRecordEnd): void {
    const active = this.#active;
    if (active === null || active.id !== id || this.#closed) return;
    if (active.phase === "requesting") {
      active.pending ??= ended;
      return;
    }
    if (active.phase !== "recording") return;
    active.phase = "finishing";
    this.#timers.clearTimer(active.timer);
    const durationMs = Math.max(0, this.#now() - active.startedAt);
    active.capture.finish().then((audio) => {
      if (this.#active !== active) return;
      this.#active = null;
      this.#post({
        kind: "audio-record-result",
        id,
        audio,
        mimeType: active.capture.mimeType,
        durationMs,
        ended,
      }, [audio]);
    }).catch((error: unknown) => {
      this.#fail(id, error instanceof Error ? error.message : String(error));
    });
  }

  #fail(id: string, reason: string): void {
    const active = this.#active;
    if (active === null || active.id !== id) return;
    this.#active = null;
    if (active.phase !== "requesting") {
      this.#timers.clearTimer(active.timer);
      active.capture.abort();
    }
    this.#state(id, "error", reason);
  }

  #state(
    id: string,
    status: "requesting" | "recording" | "denied" | "unsupported" | "error",
    reason?: string,
  ): void {
    if (this.#closed) return;
    this.#post({
      kind: "audio-record-state",
      id,
      status,
      ...(reason === undefined ? {} : { reason }),
    });
  }
}
