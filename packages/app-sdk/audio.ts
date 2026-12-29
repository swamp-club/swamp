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

import type {
  AppMessage,
  AudioRecordEnd,
  AudioRecordResult,
  AudioRecordState,
  AudioRecordStatus,
} from "./bridge.ts";

/** The bridge as recording sees it; the host answers by recording id. */
export interface AudioChannel {
  /** False when the host offers no recording (an older dashboard). */
  readonly supported: boolean;
  post(message: AppMessage): void;
  listen(
    handler: (message: AudioRecordState | AudioRecordResult) => void,
  ): () => void;
}

export interface RecordedAudio {
  readonly blob: Blob;
  readonly mimeType: string;
  readonly durationMs: number;
  readonly ended: AudioRecordEnd;
}

/** Why a recording produced nothing. */
export class AudioRecordError extends Error {
  readonly status: "denied" | "unsupported" | "error";

  constructor(status: AudioRecordError["status"], message: string) {
    super(message);
    this.name = "AudioRecordError";
    this.status = status;
  }
}

export interface AudioRecordOptions {
  /** Ends the recording sooner than the host's ceiling. */
  readonly maxSeconds?: number;
  /** A preference; the host records in what the browser supports. */
  readonly mimeType?: string;
  onStatus?(status: AudioRecordStatus, level?: number): void;
}

export interface AudioRecording {
  readonly id: string;
  /** Ends the recording; `result` then resolves. */
  stop(): void;
  /** Resolves however the recording ends, stopped or cut off by a ceiling. */
  readonly result: Promise<RecordedAudio>;
}

let sequence = 0;

/** Records through the dashboard, which holds the microphone for the app. */
export function recordAudio(
  channel: AudioChannel,
  options: AudioRecordOptions = {},
): AudioRecording {
  const id = `audio:${++sequence}`;
  if (!channel.supported) {
    const result = Promise.reject(
      new AudioRecordError(
        "unsupported",
        "This dashboard cannot record audio for apps. Upgrade swamp.",
      ),
    );
    // a caller that only calls stop() must not see an unhandled rejection
    result.catch(() => {});
    return { id, stop() {}, result };
  }
  let unlisten = () => {};
  const result = new Promise<RecordedAudio>((resolve, reject) => {
    unlisten = channel.listen((message) => {
      if (message.id !== id) return;
      if (message.kind === "audio-record-result") {
        unlisten();
        resolve({
          blob: new Blob([message.audio], { type: message.mimeType }),
          mimeType: message.mimeType,
          durationMs: message.durationMs,
          ended: message.ended,
        });
        return;
      }
      options.onStatus?.(message.status, message.level);
      if (
        message.status === "denied" || message.status === "unsupported" ||
        message.status === "error"
      ) {
        unlisten();
        reject(
          new AudioRecordError(
            message.status,
            message.reason ?? `Recording ${message.status}.`,
          ),
        );
      }
    });
  });
  result.catch(() => {});
  channel.post({
    kind: "audio-record-start",
    id,
    ...(options.maxSeconds === undefined
      ? {}
      : { maxSeconds: options.maxSeconds }),
    ...(options.mimeType === undefined ? {} : { mimeType: options.mimeType }),
  });
  return {
    id,
    stop: () => channel.post({ kind: "audio-record-stop", id }),
    result,
  };
}

/** One recording at a time: the host holds a stopped recording until its bytes are ready, so a new start waits for it. */
export class AudioRecorder {
  readonly #channel: AudioChannel;
  #current: AudioRecording | null = null;

  constructor(channel: AudioChannel) {
    this.#channel = channel;
  }

  get supported(): boolean {
    return this.#channel.supported;
  }

  /** Ends any recording in progress, then records; resolves however the new one ends. */
  async start(options: AudioRecordOptions = {}): Promise<RecordedAudio> {
    const previous = this.#current;
    if (previous !== null) {
      previous.stop();
      await previous.result.catch(() => {});
    }
    const recording = recordAudio(this.#channel, options);
    this.#current = recording;
    try {
      return await recording.result;
    } finally {
      if (this.#current === recording) this.#current = null;
    }
  }

  stop(): void {
    this.#current?.stop();
  }
}

const BASE64_CHUNK = 0x8000;

/** For a method argument: behaviors receive audio as base64 text. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    parts.push(
      Array.from(
        bytes.subarray(i, i + BASE64_CHUNK),
        (byte) => String.fromCharCode(byte),
      ).join(""),
    );
  }
  return btoa(parts.join(""));
}

export function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}
