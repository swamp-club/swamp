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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { v2StoreFixture } from "./v2_store_fixture.ts";
import {
  V2SymlinkRefusedError,
  walkV2Datastore,
} from "./v2_filesystem_source.ts";

const saves = [
  { kind: "save" as const, model: 0, name: 0, bytes: 10, keep: 10 },
  { kind: "save" as const, model: 0, name: 0, bytes: 70_000, keep: 10 },
  { kind: "save" as const, model: 1, name: 2, bytes: 5, keep: 10 },
];

Deno.test("walkV2Datastore: every file is classified, data gets its model partition, and the catalog is excluded", async () => {
  await using store = await v2StoreFixture(saves);
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const counts = manifest.counts();
  assertEquals(counts.moved.data_raw, 3);
  assertEquals(counts.moved.data_metadata, 3);
  assertEquals(counts.moved.data_latest, 2);
  assert(counts.excluded.catalog >= 1);
  for (const entry of manifest.moved()) {
    assert(entry.sha256 !== undefined, entry.path);
    assert(entry.moved!.partition?.startsWith("model--"), entry.path);
  }
});

Deno.test("walkV2Datastore: an incomplete version and metadata the schema refuses are excluded with their reasons", async () => {
  await using store = await v2StoreFixture(saves);
  const first = await walkV2Datastore(store.datastoreRoot);
  const raw = first.manifest.moved().find((e) =>
    e.moved!.kind === "data_raw" && e.data?.name === "state"
  )!;
  await Deno.remove(join(store.datastoreRoot, raw.path));
  const metadata = first.manifest.moved().find((e) =>
    e.moved!.kind === "data_metadata" && e.data?.name === "vpc" &&
    e.data.version === 1
  )!;
  await Deno.writeTextFile(
    join(store.datastoreRoot, metadata.path),
    "name: vpc\n",
  );
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const state = manifest.get(raw.path.replace(/raw$/, "metadata.yaml"))!;
  assertEquals(state.excluded?.reason, "incomplete_version");
  assertEquals(
    manifest.get(metadata.path)!.excluded?.reason,
    "legacy_metadata",
  );
  assertEquals(
    manifest.get(metadata.path.replace(/metadata\.yaml$/, "raw"))!.excluded
      ?.reason,
    "legacy_metadata",
  );
  // the name's latest refuses with it: v2 may resolve it to that version
  const latest = metadata.path.replace(/\/\d+\/metadata\.yaml$/, "/latest");
  assertEquals(manifest.get(latest)!.excluded?.reason, "legacy_metadata");
  assertEquals(manifest.refusals().length, 3);
});

Deno.test("walkV2Datastore: a second walk reuses a large unchanged file's hash, re-reads small and changed ones, and its delta names what changed", async () => {
  await using store = await v2StoreFixture(saves);
  const first = await walkV2Datastore(store.datastoreRoot);
  // a Date: Deno.utime reads a number as seconds, and so distant a time panics Deno on Windows
  const old = new Date(Date.now() - 60_000);
  for (const entry of first.manifest.entries()) {
    await Deno.utime(join(store.datastoreRoot, entry.path), old, old)
      .catch(() => {});
  }
  const settled = await walkV2Datastore(store.datastoreRoot);
  await store.apply([{ kind: "save", model: 2, name: 1, bytes: 9, keep: 10 }]);
  const second = await walkV2Datastore(store.datastoreRoot, {
    previous: { manifest: settled.manifest, takenAtMs: settled.takenAtMs },
  });
  assert(second.filesRead < settled.filesRead + 4, `${second.filesRead}`);
  const delta = settled.manifest.delta(second.manifest);
  assert(
    delta.added.some((p) => p.includes("/subnet/1/raw")),
    delta.added.join(),
  );
  assertEquals(delta.removed, []);
});

/** the manifest's hash of each moved path, which must be what v2 reads */
async function movedHashes(root: string): Promise<Map<string, string>> {
  const { manifest } = await walkV2Datastore(root);
  return new Map(
    manifest.moved().map((entry) => [entry.path, entry.sha256!] as const),
  );
}

async function readsAs(path: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      await Deno.readFile(path),
    ),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test({
  name:
    "walkV2Datastore: a file and a metadata.yaml that are symbolic links are followed as v2 reads them, byte for byte, and every link followed is listed",
  ignore: Deno.build.os === "windows",
  async fn() {
    await using store = await v2StoreFixture(saves);
    const root = store.datastoreRoot;
    const before = await movedHashes(root);
    const outside = join(store.repoDir, "outside");
    await Deno.mkdir(outside, { recursive: true });
    const raw = [...before.keys()].find((p) => p.endsWith("/raw"))!;
    const meta = [...before.keys()].find((p) =>
      p.endsWith("/metadata.yaml") && !p.startsWith(dirname(raw))
    )!;
    await Deno.rename(join(root, raw), join(outside, "raw"));
    await Deno.symlink(join(outside, "raw"), join(root, raw), { type: "file" });
    await Deno.rename(join(root, meta), join(outside, "metadata.yaml"));
    await Deno.symlink(join(outside, "metadata.yaml"), join(root, meta), {
      type: "file",
    });
    const walk = await walkV2Datastore(root);
    const after = new Map(
      walk.manifest.moved().map((e) => [e.path, e.sha256!] as const),
    );
    assertEquals(after, before);
    for (const [path, sha] of after) {
      assertEquals(await readsAs(join(root, path)), sha, path);
    }
    assertEquals(
      walk.manifest.entries().filter((e) =>
        e.excluded?.reason === "legacy_metadata"
      ),
      [],
    );
    const followed = walk.followedLinks.map((l) => l.path);
    assert(followed.includes(raw), JSON.stringify(followed));
    assert(followed.includes(meta), JSON.stringify(followed));
  },
});

Deno.test({
  name:
    "walkV2Datastore: a directory symbolic link that loops back, or one to nothing, refuses naming it as a symbolic link",
  ignore: Deno.build.os === "windows",
  async fn() {
    await using store = await v2StoreFixture(saves);
    const root = store.datastoreRoot;
    const loop = join(root, "data", "loop");
    await Deno.symlink(join(root, "data"), loop, { type: "dir" });
    await assertRejects(
      () => walkV2Datastore(root),
      V2SymlinkRefusedError,
      "data/loop is a symbolic link that loops back",
    );
    await Deno.remove(loop);
    await Deno.symlink(join(store.repoDir, "gone"), loop, { type: "dir" });
    await assertRejects(
      () => walkV2Datastore(root),
      V2SymlinkRefusedError,
      "data/loop is a symbolic link to nothing swamp can read",
    );
  },
});

Deno.test({
  name:
    "walkV2Datastore: a directory that is a symbolic link refuses naming it, under data/ or among the records, since v2 lists nothing through one",
  ignore: Deno.build.os === "windows",
  async fn() {
    await using store = await v2StoreFixture(saves);
    const root = store.datastoreRoot;
    const raw = [...(await movedHashes(root)).keys()].find((p) =>
      p.endsWith("/raw")
    )!;
    const modelDir = dirname(dirname(dirname(raw)));
    const outside = join(store.repoDir, "outside-model");
    await Deno.rename(join(root, modelDir), outside);
    await Deno.symlink(outside, join(root, modelDir), { type: "dir" });
    const refused = await assertRejects(
      () => walkV2Datastore(root),
      V2SymlinkRefusedError,
    );
    assertStringIncludes(refused.message, modelDir);
    assertStringIncludes(
      refused.message,
      "replace each link with the directory",
    );
    // every linked directory is named in one refusal, not one per run
    const records = join(root, "auto-definitions", "test");
    await Deno.mkdir(join(records, "fixture"), { recursive: true });
    await Deno.writeTextFile(join(records, "fixture", "def.yaml"), "name: d\n");
    await Deno.rename(records, join(store.repoDir, "outside-records"));
    await Deno.symlink(join(store.repoDir, "outside-records"), records, {
      type: "dir",
    });
    const both = (await assertRejects(() =>
      walkV2Datastore(root), V2SymlinkRefusedError))
      .message;
    assertStringIncludes(both, "2 linked directories");
    assertStringIncludes(both, modelDir);
    assertStringIncludes(both, "auto-definitions/test");
    await Deno.remove(join(root, modelDir));
    await Deno.rename(outside, join(root, modelDir));
    // a root itself linked elsewhere is read through, as v2 reads it
    await Deno.remove(records);
    await Deno.rename(join(store.repoDir, "outside-records"), records);
    const data = join(store.repoDir, "data-elsewhere");
    await Deno.rename(join(root, "data"), data);
    await Deno.symlink(data, join(root, "data"), { type: "dir" });
    const walk = await walkV2Datastore(root);
    assert(walk.manifest.moved().some((e) => e.path === raw));
  },
});

Deno.test("walkV2Datastore: the catalog writer registry a shared datastore keeps at its root is excluded as catalog_writers, not unrecognised", async () => {
  await using store = await v2StoreFixture(saves);
  // as a datastore set up with `datastore setup filesystem` holds it
  await Deno.mkdir(join(store.datastoreRoot, ".catalog-writers", "w1"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(store.datastoreRoot, ".catalog-writers", "w1", "writer.json"),
    "{}",
  );
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const counts = manifest.counts();
  assertEquals(counts.excluded.unrecognised, 0);
  assert(counts.excluded.catalog_writers >= 1);
});
