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
import {
  canonicalAnswer,
  questionKey,
  type TranscriptAnswerer,
  type TranscriptQuestion,
  TranscriptRecorder,
} from "../domain/datastore_v3/access_transcript.ts";
import type { JoinArtifactManifest } from "../infrastructure/datastore_v3/join_template_build.ts";
import type { HttpCaller } from "./http_caller_auth.ts";
import type { JoinSnapshotRequest } from "./join_snapshot_source.ts";
import {
  type TemplateVersion,
  TemplateVersions,
} from "./join_template_versions.ts";

const question = (name: string): TranscriptQuestion => ({
  kind: "decide",
  action: "read",
  resource: { kind: "model", name, fields: {} },
});

function version(
  id: string,
  artifact: string,
  questions: readonly string[],
): TemplateVersion {
  const recorder = new TranscriptRecorder([]);
  for (const name of questions) {
    recorder.record(question(name), canonicalAnswer(true));
  }
  return {
    id,
    templateId: "t1",
    transcript: recorder.finish(),
    manifest: {
      artifact,
      position: { feedCursor: 10, basePoint: 5, heads: [] },
    } as unknown as JoinArtifactManifest,
    dir: `/artifacts/${id}`,
    droppedPartial: false,
  };
}

/** answers every question yes, each after `gate` opens */
function slowYes(gate: Promise<void>, asked: string[]): TranscriptAnswerer {
  return {
    answer: async (q) => {
      asked.push(questionKey(q));
      await gate;
      return canonicalAnswer(true);
    },
  };
}

function request(
  answerer: TranscriptAnswerer,
  accessKey?: string,
): JoinSnapshotRequest {
  return {
    caller: { principal: "user:carol" } as HttpCaller,
    answerer,
    features: [],
    compactionPoint: 5,
    ...(accessKey === undefined ? {} : { accessKey }),
  };
}

const yes: TranscriptAnswerer = {
  answer: () => Promise.resolve(canonicalAnswer(true)),
};

Deno.test("TemplateVersions.match: a refresh that lands mid-replay never swaps the version the caller was judged by", async () => {
  const dropped: string[] = [];
  const versions = new TemplateVersions((v) => {
    dropped.push(v.id);
    return Promise.resolve();
  });
  versions.publish(version("v1", "aaaaaaaaaaaaaaaa", ["web"]));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => open = resolve);
  const matching = versions.match(request(slowYes(gate, [])));
  // the refresh publishes a version whose transcript asked about more
  versions.publish(version("v2", "bbbbbbbbbbbbbbbb", ["web", "secret"]));
  open();
  const matched = await matching;
  assertEquals(matched?.id, "v1");
  assertEquals(matched?.manifest.artifact, "aaaaaaaaaaaaaaaa");
  await versions.drained();
});

Deno.test("TemplateVersions.hold: a part asked for after a refresh is of the matched version or gone, never another", async () => {
  const dropped: string[] = [];
  const versions = new TemplateVersions((v) => {
    dropped.push(v.id);
    return Promise.resolve();
  });
  versions.publish(version("v1", "aaaaaaaaaaaaaaaa", ["web"]));
  const matched = await versions.match(request(yes));
  assertEquals(matched?.id, "v1");
  versions.publish(version("v2", "bbbbbbbbbbbbbbbb", ["web", "secret"]));
  await versions.drained();
  assertEquals(dropped, ["v1"]);
  assertEquals(
    await versions.hold(request(yes), "aaaaaaaaaaaaaaaa", "files"),
    undefined,
  );
  const v2 = await versions.hold(request(yes), "bbbbbbbbbbbbbbbb", "files");
  assertEquals(v2?.path, "/artifacts/v2/files.gz");
  v2?.release();
});

Deno.test("TemplateVersions.hold: a version a download holds outlives its retirement until released", async () => {
  const dropped: string[] = [];
  const versions = new TemplateVersions((v) => {
    dropped.push(v.id);
    return Promise.resolve();
  });
  versions.publish(version("v1", "aaaaaaaaaaaaaaaa", ["web"]));
  const held = await versions.hold(request(yes), "aaaaaaaaaaaaaaaa", "commits");
  assertEquals(held?.path, "/artifacts/v1/commits.gz");
  versions.publish(version("v2", "bbbbbbbbbbbbbbbb", ["web"]));
  await versions.drained();
  assertEquals(dropped, []);
  // another caller may still finish downloading the version it matched
  const second = await versions.hold(
    request(yes),
    "aaaaaaaaaaaaaaaa",
    "files",
  );
  assert(second !== undefined);
  held!.release();
  second.release();
  await versions.drained();
  assertEquals(dropped, ["v1"]);
});

Deno.test("TemplateVersions.match: a cached match is never of a retired version", async () => {
  const versions = new TemplateVersions(() => Promise.resolve());
  versions.publish(version("v1", "aaaaaaaaaaaaaaaa", ["web"]));
  assertEquals((await versions.match(request(yes, "fp")))?.id, "v1");
  versions.publish(version("v2", "bbbbbbbbbbbbbbbb", ["web"]));
  const asked: string[] = [];
  const matched = await versions.match(
    request(slowYes(Promise.resolve(), asked), "fp"),
  );
  assertEquals(matched?.id, "v2");
  assert(asked.length > 0, "the caller was judged again, against v2");
  await versions.drained();
});

Deno.test("TemplateVersions.hold: a caller who no longer answers as the version was built gets nothing, and holds nothing", async () => {
  const dropped: string[] = [];
  const versions = new TemplateVersions((v) => {
    dropped.push(v.id);
    return Promise.resolve();
  });
  versions.publish(version("v1", "aaaaaaaaaaaaaaaa", ["web"]));
  const no: TranscriptAnswerer = {
    answer: () => Promise.resolve(canonicalAnswer(false)),
  };
  assertEquals(
    await versions.hold(request(no), "aaaaaaaaaaaaaaaa", "files"),
    undefined,
  );
  versions.remove("t1");
  await versions.drained();
  assertEquals(dropped, ["v1"]);
});

Deno.test("TemplateVersions.retiredHeldBytes: counts a retired version only while a download holds it", async () => {
  const versions = new TemplateVersions(() => Promise.resolve());
  const sized = (id: string, artifact: string) => ({
    ...version(id, artifact, ["web"]),
    manifest: {
      artifact,
      position: { feedCursor: 10, basePoint: 5, heads: [] },
      parts: {
        commits: { sha256: "", size: 100 },
        files: { sha256: "", size: 23 },
      },
    } as unknown as JoinArtifactManifest,
  });
  versions.publish(sized("v1", "aaaaaaaaaaaaaaaa"));
  assertEquals(
    versions.retiredHeldBytes(),
    0,
    "a current version is not retired",
  );
  const held = await versions.hold(request(yes), "aaaaaaaaaaaaaaaa", "files");
  versions.publish(sized("v2", "bbbbbbbbbbbbbbbb"));
  assertEquals(versions.retiredHeldBytes(), 123);
  held!.release();
  await versions.drained();
  assertEquals(versions.retiredHeldBytes(), 0);
});
