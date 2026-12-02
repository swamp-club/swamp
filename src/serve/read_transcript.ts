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

import type { AccessResource } from "../domain/access/access_decision_service.ts";
import type { Action } from "../domain/access/action.ts";
import {
  canonicalAnswer,
  type TranscriptAnswerer,
  type TranscriptQuestion,
  type TranscriptRecorder,
} from "../domain/datastore_v3/access_transcript.ts";
import type { AggregateResourceResolver } from "../domain/datastore_v3/commit_authorization.ts";
import type { DefinitionKind } from "../domain/datastore_v3/partition_key.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { DefinitionLookupResult } from "../domain/models/model_lookup.ts";
import type { V3Datastore } from "../infrastructure/datastore_v3/v3_datastore.ts";
import { memoized, serveResolver } from "./commit_read_filter.ts";
import {
  type AccessCaller,
  callerResourceDecider,
  type ConnectionContext,
} from "./handlers/shared.ts";

/**
 * What a read filter asked while it built a join template, so another caller
 * may be judged to read exactly what the template holds.
 */
export interface DatastoreReadRecorder {
  resolver(inner: AggregateResourceResolver): AggregateResourceResolver;
  decider(
    action: Action,
    decide: (resource: AccessResource) => boolean,
  ): (resource: AccessResource) => boolean;
  /** the feed dropped a commit some of whose ops the caller may read */
  droppedPartial(): void;
}

export class UnrecordableReadError extends Error {
  constructor(what: string) {
    super(`A join template build cannot record ${what}`);
    this.name = "UnrecordableReadError";
  }
}

function modelAnswer(lookup: DefinitionLookupResult | undefined): string {
  return canonicalAnswer(
    lookup === undefined ? null : {
      type: lookup.type.normalized,
      definition: lookup.definition.toData(),
    },
  );
}

/** both sides spell a question the same way, so a replay asks what was recorded */
const QUESTIONS = {
  model: (ref: { type: string; id: string }): TranscriptQuestion => ({
    kind: "resolve",
    method: "model",
    args: [{ type: ref.type, id: ref.id }],
  }),
  definitionTags: (
    kind: DefinitionKind,
    name: string,
    type: ModelType | undefined,
  ): TranscriptQuestion => ({
    kind: "resolve",
    method: "definitionTags",
    args: [kind, name, type?.normalized ?? null],
  }),
  workflow: (id: string): TranscriptQuestion => ({
    kind: "resolve",
    method: "workflow",
    args: [id],
  }),
  keyOwner: (key: string): TranscriptQuestion => ({
    kind: "resolve",
    method: "keyOwner",
    args: [key],
  }),
  isRestrictedType: (type: ModelType): TranscriptQuestion => ({
    kind: "resolve",
    method: "isRestrictedType",
    args: [type.normalized],
  }),
  runRecordGuarded: (
    workflowId: string,
    runId: string,
  ): TranscriptQuestion => ({
    kind: "resolve",
    method: "runRecordGuarded",
    args: [workflowId, runId],
  }),
};

export function recordingReads(
  recorder: TranscriptRecorder,
): DatastoreReadRecorder {
  return {
    resolver: (inner) => ({
      model: async (ref) => {
        const lookup = await inner.model(ref);
        recorder.record(QUESTIONS.model(ref), modelAnswer(lookup));
        return lookup;
      },
      definitionTags: async (kind, name, type) => {
        const tags = await inner.definitionTags(kind, name, type);
        recorder.record(
          QUESTIONS.definitionTags(kind, name, type),
          canonicalAnswer(tags),
        );
        return tags;
      },
      workflow: async (id) => {
        const workflow = await inner.workflow(id);
        recorder.record(QUESTIONS.workflow(id), canonicalAnswer(workflow));
        return workflow;
      },
      keyOwner: async (key) => {
        const owner = await inner.keyOwner(key);
        recorder.record(QUESTIONS.keyOwner(key), canonicalAnswer(owner));
        return owner;
      },
      isRestrictedType: (type) => {
        const restricted = inner.isRestrictedType(type);
        recorder.record(
          QUESTIONS.isRestrictedType(type),
          canonicalAnswer(restricted),
        );
        return restricted;
      },
      runRecordGuarded: async (workflowId, runId) => {
        const guarded = await inner.runRecordGuarded(workflowId, runId);
        recorder.record(
          QUESTIONS.runRecordGuarded(workflowId, runId),
          canonicalAnswer(guarded),
        );
        return guarded;
      },
    }),
    droppedPartial: () => recorder.noteDroppedPartial(),
    decider: (action, decide) => (resource) => {
      const allowed = decide(resource);
      recorder.record(
        { kind: "decide", action, resource },
        canonicalAnswer(allowed),
      );
      return allowed;
    },
  };
}

/** answers as the filter would for `caller` now, with a resolver of its own */
export function readAnswerer(
  caller: AccessCaller,
  ctx: ConnectionContext,
  v3: V3Datastore,
): TranscriptAnswerer {
  return readAnswererFor(
    memoized(serveResolver(ctx, v3)),
    (action) => callerResourceDecider(caller, action, ctx),
  );
}

/** asks each recorded question of `resolver` and `deciderFor`, spelled as recorded */
export function readAnswererFor(
  resolver: AggregateResourceResolver,
  deciderFor: (action: Action) => (resource: AccessResource) => boolean,
): TranscriptAnswerer {
  const deciders = new Map<string, (resource: AccessResource) => boolean>();
  return {
    answer: async (question) => {
      if (question.kind === "decide") {
        let decide = deciders.get(question.action);
        if (decide === undefined) {
          decide = deciderFor(question.action as Action);
          deciders.set(question.action, decide);
        }
        return canonicalAnswer(decide(question.resource as AccessResource));
      }
      const args = question.args;
      switch (question.method) {
        case "model":
          return modelAnswer(
            await resolver.model(args[0] as { type: string; id: string }),
          );
        case "definitionTags":
          return canonicalAnswer(
            await resolver.definitionTags(
              args[0] as DefinitionKind,
              args[1] as string,
              args[2] === null
                ? undefined
                : ModelType.create(args[2] as string),
            ),
          );
        case "workflow":
          return canonicalAnswer(await resolver.workflow(args[0] as string));
        case "keyOwner":
          return canonicalAnswer(await resolver.keyOwner(args[0] as string));
        case "isRestrictedType":
          return canonicalAnswer(
            resolver.isRestrictedType(ModelType.create(args[0] as string)),
          );
        case "runRecordGuarded":
          return canonicalAnswer(
            await resolver.runRecordGuarded(
              args[0] as string,
              args[1] as string,
            ),
          );
        default:
          // a question this binary does not ask never matches
          return canonicalAnswer({ unknownMethod: question.method });
      }
    },
  };
}
