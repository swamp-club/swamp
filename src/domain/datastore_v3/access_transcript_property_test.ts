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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  AccessTranscript,
  canonicalAnswer,
  type TranscriptAnswerer,
  type TranscriptQuestion,
  TranscriptRecorder,
} from "./access_transcript.ts";

// A toy read filter shaped like serve's: each entry needs every access of a
// list (short-circuiting) on resources that a lookup derives from definitions.
interface Entry {
  readonly owner: string;
  readonly needs: readonly ("read" | "admin")[];
}

interface Caller {
  readonly principal: string;
  readonly groups: readonly string[];
}

interface Policy {
  // per (action, resource name): the principals and groups allowed
  readonly allows: Record<string, { principals: string[]; groups: string[] }>;
}

type Definitions = Record<string, string>; // owner -> tag

function decider(policy: Policy, caller: Caller) {
  return (action: string, resource: { name: string; tag: string }) => {
    const rule = policy.allows[`${action}:${resource.name}:${resource.tag}`];
    if (rule === undefined) return false;
    return rule.principals.includes(caller.principal) ||
      caller.groups.some((group) => rule.groups.includes(group));
  };
}

async function filter(
  entries: readonly Entry[],
  decide: (action: string, resource: { name: string; tag: string }) => boolean,
  lookup: (owner: string) => Promise<string | undefined>,
): Promise<number[]> {
  const kept: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const tag = (await lookup(entry.owner)) ?? "unresolved";
    const resource = { name: entry.owner, tag };
    if (entry.needs.every((action) => decide(action, resource))) kept.push(i);
  }
  return kept;
}

function recording(
  recorder: TranscriptRecorder,
  policy: Policy,
  caller: Caller,
  definitions: Definitions,
) {
  const decide = decider(policy, caller);
  return {
    decide: (action: string, resource: { name: string; tag: string }) => {
      const allowed = decide(action, resource);
      recorder.record(
        { kind: "decide", action, resource },
        canonicalAnswer(allowed),
      );
      return allowed;
    },
    lookup: (owner: string) => {
      const tag = definitions[owner];
      recorder.record(
        { kind: "resolve", method: "model", args: [owner] },
        canonicalAnswer(tag),
      );
      return Promise.resolve(tag);
    },
  };
}

function answererFor(
  policy: Policy,
  caller: Caller,
  definitions: Definitions,
): TranscriptAnswerer {
  const decide = decider(policy, caller);
  return {
    answer: (question: TranscriptQuestion) =>
      Promise.resolve(
        question.kind === "decide"
          ? canonicalAnswer(
            decide(
              question.action,
              question.resource as { name: string; tag: string },
            ),
          )
          : canonicalAnswer(definitions[question.args[0] as string]),
      ),
  };
}

const owners = fc.constantFrom("m1", "m2", "m3", "w1");
const tags = fc.constantFrom("prod", "dev");
const people = fc.constantFrom("alice", "bob", "carol");
const groupNames = fc.constantFrom("ops", "dev", "audit");

const callerArb: fc.Arbitrary<Caller> = fc.record({
  principal: people,
  groups: fc.uniqueArray(groupNames, { maxLength: 2 }),
});

const policyArb: fc.Arbitrary<Policy> = fc.dictionary(
  fc.tuple(fc.constantFrom("read", "admin"), owners, tags).map((
    [a, o, t],
  ) => `${a}:${o}:${t}`),
  fc.record({
    principals: fc.uniqueArray(people, { maxLength: 2 }),
    groups: fc.uniqueArray(groupNames, { maxLength: 2 }),
  }),
).map((allows) => ({ allows }));

const definitionsArb: fc.Arbitrary<Definitions> = fc.dictionary(owners, tags);

const entriesArb: fc.Arbitrary<Entry[]> = fc.array(
  fc.record({
    owner: owners,
    needs: fc.array(fc.constantFrom("read" as const, "admin" as const), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  { maxLength: 30 },
);

Deno.test("AccessTranscript.replay: a valid replay means the same filter output", async () => {
  await fc.assert(
    fc.asyncProperty(
      entriesArb,
      policyArb,
      definitionsArb,
      definitionsArb,
      callerArb,
      callerArb,
      async (entries, policy, builtWith, now, builder, joiner) => {
        const recorder = new TranscriptRecorder([]);
        const hooks = recording(recorder, policy, builder, builtWith);
        const built = await filter(entries, hooks.decide, hooks.lookup);
        const transcript = AccessTranscript.fromJSON(
          JSON.parse(JSON.stringify(recorder.finish().toJSON())),
        );
        const valid = await transcript.replay(
          answererFor(policy, joiner, now),
          [],
        );
        const decideNow = decider(policy, joiner);
        const own = await filter(
          entries,
          decideNow,
          (owner) => Promise.resolve(now[owner]),
        );
        if (valid) assertEquals(own, built);
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("AccessTranscript.replay: the builder itself always replays valid", async () => {
  await fc.assert(
    fc.asyncProperty(
      entriesArb,
      policyArb,
      definitionsArb,
      callerArb,
      async (entries, policy, definitions, caller) => {
        const recorder = new TranscriptRecorder(["f"]);
        const hooks = recording(recorder, policy, caller, definitions);
        await filter(entries, hooks.decide, hooks.lookup);
        assert(
          await recorder.finish().replay(
            answererFor(policy, caller, definitions),
            ["f"],
          ),
        );
      },
    ),
    { numRuns: 200 },
  );
});
