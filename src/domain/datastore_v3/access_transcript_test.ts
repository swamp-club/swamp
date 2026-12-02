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

import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";
import {
  AccessTranscript,
  AccessTranscriptFormatError,
  canonicalAnswer,
  questionKey,
  type TranscriptAnswerer,
  TranscriptConflictError,
  type TranscriptQuestion,
  TranscriptRecorder,
} from "./access_transcript.ts";

const decide = (name: string): TranscriptQuestion => ({
  kind: "decide",
  action: "read",
  resource: { kind: "model", name, fields: { tags: { env: "prod" } } },
});

const resolve = (id: string): TranscriptQuestion => ({
  kind: "resolve",
  method: "model",
  args: [{ type: "command/shell", id }],
});

function answering(
  answers: Map<string, string>,
  asked: string[] = [],
): TranscriptAnswerer {
  return {
    answer: (question) => {
      const key = questionKey(question);
      asked.push(key);
      return Promise.resolve(answers.get(key) ?? "null");
    },
  };
}

Deno.test("canonicalAnswer: sorts object keys at every depth", () => {
  assertEquals(
    canonicalAnswer({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } }),
    '{"a":{"c":[{"y":2,"z":1}],"d":2},"b":1}',
  );
  assertEquals(canonicalAnswer(undefined), "null");
});

Deno.test("questionKey: equal questions with keys in another order share a key", () => {
  assertEquals(
    questionKey({
      kind: "decide",
      action: "read",
      resource: { name: "a", kind: "model", fields: {} },
    }),
    questionKey({
      kind: "decide",
      action: "read",
      resource: { kind: "model", fields: {}, name: "a" },
    }),
  );
});

Deno.test("TranscriptRecorder.record: refuses a second, different answer", () => {
  const recorder = new TranscriptRecorder([]);
  recorder.record(decide("a"), "true");
  recorder.record(decide("a"), "true");
  assertThrows(
    () => recorder.record(decide("a"), "false"),
    TranscriptConflictError,
  );
});

Deno.test("AccessTranscript.replay: valid only when every answer and the features match", async () => {
  const recorder = new TranscriptRecorder(["b", "a"]);
  recorder.record(decide("a"), "true");
  recorder.record(resolve("m1"), '{"tags":{}}');
  const transcript = recorder.finish();
  const answers = new Map([
    [questionKey(decide("a")), "true"],
    [questionKey(resolve("m1")), '{"tags":{}}'],
  ]);
  assert(await transcript.replay(answering(answers), ["a", "b"]));
  assertFalse(await transcript.replay(answering(answers), ["a"]));
  answers.set(questionKey(decide("a")), "false");
  assertFalse(await transcript.replay(answering(answers), ["a", "b"]));
});

Deno.test("AccessTranscript.replay: stops at the first answer that differs", async () => {
  const recorder = new TranscriptRecorder([]);
  recorder.record(decide("a"), "true");
  recorder.record(decide("b"), "true");
  const asked: string[] = [];
  assertFalse(
    await recorder.finish().replay(answering(new Map(), asked), []),
  );
  assertEquals(asked.length, 1);
});

Deno.test("AccessTranscript.fromJSON: round-trips and refuses other shapes", () => {
  const recorder = new TranscriptRecorder(["f"]);
  recorder.record(decide("a"), "true");
  recorder.record(resolve("m1"), "null");
  const transcript = recorder.finish();
  const back = AccessTranscript.fromJSON(
    JSON.parse(JSON.stringify(transcript.toJSON())),
  );
  assertEquals(back.toJSON(), transcript.toJSON());
  assertThrows(
    () => AccessTranscript.fromJSON({ features: [1], entries: [] }),
    AccessTranscriptFormatError,
  );
  assertThrows(
    () =>
      AccessTranscript.fromJSON({
        features: [],
        entries: [{ question: { kind: "other" }, answer: "x" }],
      }),
    AccessTranscriptFormatError,
  );
  assertThrows(
    () =>
      AccessTranscript.fromJSON({
        features: [],
        entries: [
          { question: decide("a"), answer: "true" },
          { question: decide("a"), answer: "false" },
        ],
      }),
    TranscriptConflictError,
  );
});

Deno.test("TranscriptRecorder.noteDroppedPartial: is remembered", () => {
  const recorder = new TranscriptRecorder([]);
  assertFalse(recorder.droppedPartial);
  recorder.noteDroppedPartial();
  assert(recorder.droppedPartial);
});
