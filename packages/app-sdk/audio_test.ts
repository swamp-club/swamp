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

import { assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  type AudioChannel,
  AudioRecorder,
  AudioRecordError,
  base64ToBlob,
  blobToBase64,
  recordAudio,
} from "./audio.ts";
import { connectApp } from "./connect.ts";
import { createMockHost, type MockAudio } from "./mock_host.ts";

async function channelFor(
  capabilities: string[],
  audio: MockAudio | undefined,
): Promise<AudioChannel> {
  const listeners = new Set<Parameters<AudioChannel["listen"]>[0]>();
  const host = createMockHost({ app: { capabilities }, audio });
  const { transport, session } = await connectApp({
    onAudio: (message) => {
      for (const listener of [...listeners]) listener(message);
    },
  }, host.port);
  return {
    supported: session.features.includes("audio-record"),
    post: (message) => transport.post(message),
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

Deno.test("recordAudio: a stopped recording resolves with a typed blob", async () => {
  const channel = await channelFor(["microphone"], {
    bytes: new Uint8Array([9, 8, 7, 6]),
    mimeType: "audio/ogg",
    durationMs: 1500,
  });
  const statuses: string[] = [];
  const recording = recordAudio(channel, {
    onStatus: (status) => statuses.push(status),
  });
  recording.stop();
  const clip = await recording.result;
  assertEquals(clip.mimeType, "audio/ogg");
  assertEquals(clip.blob.type, "audio/ogg");
  assertEquals(clip.durationMs, 1500);
  assertEquals(clip.ended, "stopped");
  assertEquals([...new Uint8Array(await clip.blob.arrayBuffer())], [
    9,
    8,
    7,
    6,
  ]);
  assertEquals(statuses, ["requesting", "recording"]);
});

Deno.test("recordAudio: an app without microphone is denied", async () => {
  const channel = await channelFor(["data:read"], {});
  const error = await assertRejects(
    () => recordAudio(channel).result,
    AudioRecordError,
  );
  assertEquals(error.status, "denied");
});

Deno.test("recordAudio: a host that offers no recording is unsupported at once", async () => {
  const channel = await channelFor(["microphone"], undefined);
  assertEquals(channel.supported, false);
  const error = await assertRejects(
    () => recordAudio(channel).result,
    AudioRecordError,
  );
  assertEquals(error.status, "unsupported");
});

Deno.test("recordAudio: a refused microphone rejects with denied", async () => {
  const channel = await channelFor(["microphone"], { outcome: "denied" });
  const error = await assertRejects(
    () => recordAudio(channel).result,
    AudioRecordError,
  );
  assertEquals(error.status, "denied");
});

Deno.test("AudioRecorder: a start while recording waits for the last to be delivered, then records", async () => {
  const channel = await channelFor(["microphone"], {});
  const recorder = new AudioRecorder(channel);
  const statuses: string[] = [];
  const first = recorder.start();
  const second = recorder.start({
    onStatus: (status) => statuses.push(status),
  });
  assertEquals((await first).ended, "stopped");
  await waitFor(() => statuses.includes("recording"), "the second recording");
  recorder.stop();
  assertEquals((await second).ended, "stopped");
});

Deno.test("recordAudio: a start sent before the last recording is delivered is refused", async () => {
  const channel = await channelFor(["microphone"], {});
  const first = recordAudio(channel);
  first.stop();
  const error = await assertRejects(
    () => recordAudio(channel).result,
    AudioRecordError,
  );
  assertEquals(error.status, "error");
  await first.result;
});

Deno.test("blobToBase64: round-trips through base64ToBlob, past one chunk", async () => {
  const bytes = new Uint8Array(100_000).map((_, i) => (i * 31) % 256);
  const text = await blobToBase64(new Blob([bytes]));
  const back = base64ToBlob(text, "audio/webm");
  assertEquals(back.type, "audio/webm");
  assertEquals(new Uint8Array(await back.arrayBuffer()), bytes);
});
