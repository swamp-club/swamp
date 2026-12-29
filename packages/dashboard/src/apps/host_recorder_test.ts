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
import {
  AUDIO_MAX_BYTES,
  AUDIO_MAX_SECONDS,
  type HostMessage,
} from "../../../app-sdk/bridge.ts";
import { AUDIO_BITS_PER_SECOND, HostRecorder } from "./host_recorder.ts";
import { fakeAudioMedia, fakeTimers } from "./audio_media_test_helpers.ts";

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function setup(media = fakeAudioMedia()) {
  const posted: { message: HostMessage; transfer?: Transferable[] }[] = [];
  const timers = fakeTimers();
  let clock = 1000;
  const recorder = new HostRecorder(
    media,
    (message, transfer) => posted.push({ message, transfer }),
    timers,
    () => clock,
  );
  const states = () =>
    posted.flatMap(({ message }) =>
      message.kind === "audio-record-state" ? [message.status] : []
    );
  const results = () =>
    posted.flatMap(({ message, transfer }) =>
      message.kind === "audio-record-result" ? [{ message, transfer }] : []
    );
  return {
    media,
    timers,
    recorder,
    posted,
    states,
    results,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

Deno.test("HostRecorder: asks for the microphone only when a recording starts", async () => {
  const { media, recorder, states } = setup();
  assertEquals(media.opened, 0);
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  assertEquals(media.opened, 1);
  assertEquals(states(), ["requesting", "recording"]);
  assertEquals(media.requested?.bitsPerSecond, AUDIO_BITS_PER_SECOND);
});

Deno.test("HostRecorder: stop transfers the bytes and releases the microphone", async () => {
  const { media, recorder, results, advance } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  advance(2500);
  recorder.stop("a");
  await drain();
  const [{ message, transfer }] = results();
  assertEquals(
    message.kind === "audio-record-result" && message.ended,
    "stopped",
  );
  assertEquals(
    message.kind === "audio-record-result" && message.durationMs,
    2500,
  );
  assertEquals(
    message.kind === "audio-record-result" &&
      [...new Uint8Array(message.audio)],
    [1, 2, 3],
  );
  assertEquals(
    transfer?.[0],
    message.kind === "audio-record-result" ? message.audio : undefined,
  );
  assertEquals(media.live, 0);
});

Deno.test("HostRecorder: the time ceiling ends a recording, and maxSeconds cannot raise it", async () => {
  const { recorder, results, timers } = setup();
  recorder.start({
    kind: "audio-record-start",
    id: "a",
    maxSeconds: AUDIO_MAX_SECONDS * 10,
  });
  await drain();
  assertEquals(timers.pending, 1);
  timers.fire();
  await drain();
  const [{ message }] = results();
  assertEquals(
    message.kind === "audio-record-result" && message.ended,
    "time_limit",
  );
});

Deno.test("HostRecorder: the byte ceiling ends a recording", async () => {
  const { media, recorder, results, timers } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  media.handlers?.onBytes(AUDIO_MAX_BYTES - 1);
  assertEquals(results().length, 0);
  media.handlers?.onBytes(AUDIO_MAX_BYTES);
  await drain();
  const [{ message }] = results();
  assertEquals(
    message.kind === "audio-record-result" && message.ended,
    "byte_limit",
  );
  assertEquals(timers.pending, 0);
});

Deno.test("HostRecorder: one recording at a time", async () => {
  const { media, recorder, posted } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  recorder.start({ kind: "audio-record-start", id: "b" });
  await drain();
  assertEquals(media.opened, 1);
  const second = posted.find(({ message }) =>
    message.kind === "audio-record-state" && message.id === "b"
  )?.message;
  assertEquals(second?.kind === "audio-record-state" && second.status, "error");
});

Deno.test("HostRecorder: a refused microphone reports denied", async () => {
  const { recorder, states } = setup(fakeAudioMedia({ refuse: true }));
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  assertEquals(states(), ["requesting", "denied"]);
});

Deno.test("HostRecorder: a page that cannot record says why, without asking", async () => {
  const media = fakeAudioMedia({ unavailable: "needs https" });
  const { recorder, posted } = setup(media);
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  assertEquals(media.opened, 0);
  assertEquals(posted[0]?.message, {
    kind: "audio-record-state",
    id: "a",
    status: "unsupported",
    reason: "needs https",
  });
});

Deno.test("HostRecorder: an unsupported mimeType preference is dropped", async () => {
  const media = fakeAudioMedia({ supported: ["audio/ogg"] });
  const { recorder } = setup(media);
  recorder.start({
    kind: "audio-record-start",
    id: "a",
    mimeType: "audio/x-anything",
  });
  await drain();
  assertEquals(media.requested?.mimeType, undefined);
});

Deno.test("HostRecorder: hiding the dashboard ends and delivers the recording", async () => {
  const { recorder, results } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  recorder.hide();
  await drain();
  const [{ message }] = results();
  assertEquals(
    message.kind === "audio-record-result" && message.ended,
    "hidden",
  );
});

Deno.test("HostRecorder: closing releases the microphone and sends nothing more", async () => {
  const { media, recorder, posted } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  const before = posted.length;
  recorder.close();
  recorder.stop("a");
  await drain();
  assertEquals(media.live, 0);
  assertEquals(posted.length, before);
});

Deno.test("HostRecorder: closing while the browser is asking releases the microphone once granted", async () => {
  const media = fakeAudioMedia({ manual: true });
  const { recorder } = setup(media);
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  recorder.close();
  media.grant();
  await drain();
  assertEquals(media.live, 0);
});

Deno.test("HostRecorder: a stop while the browser is asking ends it without recording", async () => {
  const media = fakeAudioMedia({ manual: true });
  const { recorder, states, results } = setup(media);
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  recorder.stop("a");
  media.grant();
  await drain();
  assertEquals(states(), ["requesting", "error"]);
  assertEquals(results().length, 0);
  assertEquals(media.live, 0);
});

Deno.test("HostRecorder: a capture failure reports an error and releases the microphone", async () => {
  const { media, recorder, states, timers } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  media.handlers?.onFailure("device lost");
  assertEquals(states(), ["requesting", "recording", "error"]);
  assertEquals(media.live, 0);
  assertEquals(timers.pending, 0);
});

Deno.test("HostRecorder: levels are reported only while recording", async () => {
  const { media, recorder, posted } = setup();
  recorder.start({ kind: "audio-record-start", id: "a" });
  await drain();
  media.handlers?.onLevel(0.5);
  recorder.stop("a");
  media.handlers?.onLevel(0.7);
  await drain();
  const levels = posted.flatMap(({ message }) =>
    message.kind === "audio-record-state" && message.level !== undefined
      ? [message.level]
      : []
  );
  assertEquals(levels, [0.5]);
});
