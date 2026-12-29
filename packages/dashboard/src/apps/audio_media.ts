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
  AudioCapture,
  AudioMedia,
  CaptureHandlers,
} from "./host_recorder.ts";

const CHUNK_MS = 250;
const LEVEL_MS = 100;

/** The dashboard document's microphone; getUserMedia runs only when a recording starts, so nothing prompts earlier. */
export const browserAudioMedia: AudioMedia = {
  unavailable() {
    if (!globalThis.isSecureContext) {
      return "Recording needs the dashboard on HTTPS or localhost.";
    }
    if (
      typeof navigator.mediaDevices?.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      return "This browser cannot record audio.";
    }
    return null;
  },
  supportsMimeType: (mimeType) => MediaRecorder.isTypeSupported(mimeType),
  async capture(options, handlers) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    try {
      return startCapture(stream, options, handlers);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  },
};

function startCapture(
  stream: MediaStream,
  options: { readonly mimeType?: string; readonly bitsPerSecond: number },
  handlers: CaptureHandlers,
): AudioCapture {
  const recorder = new MediaRecorder(stream, {
    ...(options.mimeType === undefined ? {} : { mimeType: options.mimeType }),
    audioBitsPerSecond: options.bitsPerSecond,
  });
  const chunks: Blob[] = [];
  let total = 0;
  recorder.ondataavailable = (event) => {
    if (event.data.size === 0) return;
    chunks.push(event.data);
    total += event.data.size;
    handlers.onBytes(total);
  };
  recorder.onerror = () => handlers.onFailure("The recording failed.");
  const meter = levelMeter(stream, handlers.onLevel);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    meter.stop();
    for (const track of stream.getTracks()) track.stop();
  };
  recorder.start(CHUNK_MS);
  const mimeType = () => recorder.mimeType || chunks[0]?.type || "audio/webm";
  return {
    get mimeType() {
      return mimeType();
    },
    finish() {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const done = () => {
          release();
          new Blob(chunks, { type: mimeType() }).arrayBuffer().then(
            resolve,
            reject,
          );
        };
        if (recorder.state === "inactive") {
          done();
        } else {
          recorder.onstop = done;
          recorder.stop();
        }
      });
    },
    abort() {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}

/** RMS of the input, sampled on a timer; a level is best effort, so a page without Web Audio gets none. */
function levelMeter(
  stream: MediaStream,
  onLevel: (level: number) => void,
): { stop(): void } {
  if (typeof AudioContext === "undefined") return { stop() {} };
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    onLevel(Math.min(1, Math.sqrt(sum / samples.length) * 4));
  }, LEVEL_MS);
  return {
    stop() {
      clearInterval(timer);
      context.close().catch(() => {});
    },
  };
}
