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
import type { AccessResource } from "../domain/access/access_decision_service.ts";
import { TranscriptRecorder } from "../domain/datastore_v3/access_transcript.ts";
import type { AggregateResourceResolver } from "../domain/datastore_v3/commit_authorization.ts";
import { Definition } from "../domain/definitions/definition.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { readAnswererFor, recordingReads } from "./read_transcript.ts";

const TYPE = ModelType.create("command/shell");
const MODEL = Definition.create({ name: "web", globalArguments: {} });

function resolverWith(
  tags: Record<string, string>,
): AggregateResourceResolver {
  return {
    model: (ref) =>
      Promise.resolve(
        ref.id === MODEL.id ? { definition: MODEL, type: TYPE } : undefined,
      ),
    definitionTags: () => Promise.resolve(tags),
    workflow: (id) =>
      Promise.resolve(id === "wf" ? { name: "deploy", tags } : undefined),
    keyOwner: () => Promise.resolve({ owner: "model--x--1", present: true }),
    isRestrictedType: (type) => type.normalized === "swamp/admin",
    runRecordGuarded: () => Promise.resolve(false),
  };
}

const RESOURCE: AccessResource = {
  kind: "model",
  name: "web",
  fields: { tags: { env: "prod" } },
};

/** asks every resolver method and one decision, as a read filter would */
async function askEverything(
  resolver: AggregateResourceResolver,
  decide: (resource: AccessResource) => boolean,
): Promise<void> {
  await resolver.model({ type: TYPE.normalized, id: MODEL.id });
  await resolver.model({ type: TYPE.normalized, id: "missing" });
  await resolver.definitionTags("model", "web", TYPE);
  await resolver.definitionTags("workflow", "deploy");
  await resolver.workflow("wf");
  await resolver.keyOwner("data/x/1/raw");
  resolver.isRestrictedType(TYPE);
  await resolver.runRecordGuarded("wf", "run-1");
  decide(RESOURCE);
}

Deno.test("recordingReads and readAnswererFor: a replay asks every recorded question as recorded, so the same answers match", async () => {
  const recorder = new TranscriptRecorder([]);
  const reads = recordingReads(recorder);
  const allow = () => true;
  await askEverything(
    reads.resolver(resolverWith({ env: "prod" })),
    reads.decider("read", allow),
  );
  const transcript = recorder.finish();
  assertEquals(transcript.size, 9);
  assert(
    await transcript.replay(
      readAnswererFor(resolverWith({ env: "prod" }), () => allow),
      [],
    ),
  );
});

Deno.test("readAnswererFor: a changed resolver answer or decision no longer matches", async () => {
  const recorder = new TranscriptRecorder([]);
  const reads = recordingReads(recorder);
  await askEverything(
    reads.resolver(resolverWith({ env: "prod" })),
    reads.decider("read", () => true),
  );
  const transcript = recorder.finish();
  assertFalse(
    await transcript.replay(
      readAnswererFor(resolverWith({ env: "dev" }), () => () => true),
      [],
    ),
  );
  assertFalse(
    await transcript.replay(
      readAnswererFor(resolverWith({ env: "prod" }), () => () => false),
      [],
    ),
  );
});

Deno.test("recordingReads: the feed dropping a partly readable commit is noted", () => {
  const recorder = new TranscriptRecorder([]);
  recordingReads(recorder).droppedPartial();
  assert(recorder.droppedPartial);
});

Deno.test("recordingReads: one question answered two ways in a build is refused", async () => {
  const recorder = new TranscriptRecorder([]);
  const reads = recordingReads(recorder);
  let allow = true;
  const decide = reads.decider("read", () => allow);
  decide(RESOURCE);
  allow = false;
  assertThrows(() => decide(RESOURCE));
  await Promise.resolve();
});
