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
import { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import {
  mountsFromMountinfo,
  mountsFromMountTable,
  mountTypeAt,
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

Deno.test("walkV2Datastore: metadata whose name or version is not its path's refuses that version and its latest, naming both", async () => {
  await using store = await v2StoreFixture(saves);
  const first = await walkV2Datastore(store.datastoreRoot);
  const metadataOf = (version: number) =>
    first.manifest.moved().find((e) =>
      e.moved!.kind === "data_metadata" && e.data?.name === "vpc" &&
      e.data.version === version
    )!;
  const one = join(store.datastoreRoot, metadataOf(1).path);
  await Deno.writeTextFile(
    one,
    (await Deno.readTextFile(one)).replace(/^name: .*$/m, "name: other"),
  );
  const two = join(store.datastoreRoot, metadataOf(2).path);
  await Deno.writeTextFile(
    two,
    (await Deno.readTextFile(two)).replace(/^version: .*$/m, "version: 7"),
  );
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const named = manifest.get(metadataOf(1).path)!.excluded;
  assertEquals(named?.reason, "metadata_name_mismatch");
  assertStringIncludes(named?.detail ?? "", 'metadata names "other"');
  assertStringIncludes(named?.detail ?? "", 'its path names "vpc"');
  const numbered = manifest.get(metadataOf(2).path)!.excluded;
  assertEquals(numbered?.reason, "metadata_name_mismatch");
  assertStringIncludes(numbered?.detail ?? "", "version 7");
  assertEquals(
    manifest.get(metadataOf(1).path.replace(/metadata\.yaml$/, "raw"))!
      .excluded?.reason,
    "metadata_name_mismatch",
  );
  const latest = metadataOf(1).path.replace(
    /\/\d+\/metadata\.yaml$/,
    "/latest",
  );
  assertEquals(
    manifest.get(latest)!.excluded?.reason,
    "metadata_name_mismatch",
  );
  assertEquals(
    manifest.refusals().every((e) =>
      e.excluded?.reason === "metadata_name_mismatch"
    ),
    true,
  );
});

Deno.test("walkV2Datastore: a path whose metadata gives another existing path's name and version refuses as a collision with that path", async () => {
  await using store = await v2StoreFixture(saves);
  const first = await walkV2Datastore(store.datastoreRoot);
  const metadata = first.manifest.moved().find((e) =>
    e.moved!.kind === "data_metadata" && e.data?.name === "vpc" &&
    e.data.version === 1
  )!;
  const versionDir = dirname(join(store.datastoreRoot, metadata.path));
  const copyDir = join(dirname(dirname(versionDir)), "vpc-copy", "1");
  await Deno.mkdir(copyDir, { recursive: true });
  for (const file of ["raw", "metadata.yaml"]) {
    await Deno.copyFile(join(versionDir, file), join(copyDir, file));
  }
  await Deno.writeTextFile(join(dirname(copyDir), "latest"), "1");
  const { manifest } = await walkV2Datastore(store.datastoreRoot);
  const copied = metadata.path.replace("/vpc/", "/vpc-copy/");
  const refused = manifest.get(copied)!.excluded;
  assertEquals(refused?.reason, "metadata_name_mismatch");
  assertStringIncludes(
    refused?.detail ?? "",
    `collides with ${dirname(metadata.path)}`,
  );
  // the version it collides with still moves
  assertEquals(manifest.get(metadata.path)!.moved?.kind, "data_metadata");
});

Deno.test("walkV2Datastore: a second walk reuses an unchanged file's hash, re-reads changed ones, and its delta names what changed", async () => {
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
    filesystemTypeOf: () => Promise.resolve("apfs"),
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

async function secondWalk(
  options: {
    type?: string;
    tamper?: boolean;
  },
) {
  const store = await v2StoreFixture(saves);
  const first = await walkV2Datastore(store.datastoreRoot);
  const old = new Date(Date.now() - 60_000);
  for (const entry of first.manifest.entries()) {
    await Deno.utime(join(store.datastoreRoot, entry.path), old, old);
  }
  const settled = await walkV2Datastore(store.datastoreRoot);
  let previous = settled.manifest;
  let tampered: string | undefined;
  if (options.tamper) {
    // a stat that lies: the previous hash no longer matches the bytes
    const entries = [...previous.entries()];
    const at = entries.findIndex((e) => e.moved?.kind === "data_raw");
    tampered = entries[at].path;
    entries[at] = { ...entries[at], sha256: "0".repeat(64) };
    previous = V2Manifest.fromEntries(entries);
  }
  const second = await walkV2Datastore(store.datastoreRoot, {
    previous: { manifest: previous, takenAtMs: settled.takenAtMs },
    filesystemTypeOf: () => Promise.resolve(options.type),
    spotCheckPick: (count) => Array.from({ length: count }, (_, i) => i),
  });
  return { store, settled, second, tampered };
}

Deno.test({
  name:
    "walkV2Datastore: on a local filesystem an unchanged file of any size keeps its hash, and every trusted file the spot-check picks is re-read",
  ignore: Deno.build.os === "windows",
  async fn() {
    const { store, settled, second } = await secondWalk({ type: "apfs" });
    await using _ = store;
    const moved = settled.manifest.moved().length;
    assertEquals(second.trust?.off, undefined);
    assertEquals(second.trust?.trusted, moved);
    assertEquals(second.trust?.spotChecked, moved);
    assertEquals(second.filesRead, 0);
  },
});

Deno.test({
  name:
    "walkV2Datastore: on a network filesystem, or one whose type cannot be read, no hash is reused, and the walk says why",
  ignore: Deno.build.os === "windows",
  async fn() {
    for (
      const [type, says] of [
        ["nfs4", "nfs4 filesystem"],
        ["macfuse", "macfuse filesystem"],
        ["fuse.sshfs", "fuse.sshfs filesystem"],
        ["fakeowner", "fakeowner filesystem"],
        [undefined, "could not be read"],
      ] as const
    ) {
      const { store, settled, second } = await secondWalk({ type });
      await using _ = store;
      assertStringIncludes(second.trust?.off ?? "", says);
      assertEquals(second.trust?.trusted, 0);
      assertEquals(second.filesRead, settled.filesRead);
    }
  },
});

Deno.test({
  name:
    "walkV2Datastore: a spot-checked file whose bytes differ from its trusted hash makes the walk re-read every file, naming it",
  ignore: Deno.build.os === "windows",
  async fn() {
    const { store, settled, second, tampered } = await secondWalk({
      type: "apfs",
      tamper: true,
    });
    await using _ = store;
    assertEquals(second.trust?.mismatch, tampered);
    assertEquals(second.filesRead, settled.filesRead);
    assertEquals(
      second.manifest.get(tampered!)!.sha256,
      settled.manifest.get(tampered!)!.sha256,
    );
  },
});

Deno.test("mountsFromMountinfo, mountsFromMountTable, mountTypeAt: the deepest mount holding a path names its type, from Linux mountinfo with escaped spaces and from macOS mount output", () => {
  const linux = mountsFromMountinfo(
    [
      "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
      "40 22 0:45 / /srv/team\\040data rw - nfs4 server:/export rw",
      "41 22 0:46 / /home/u/remote rw - fuse.sshfs u@h:/ rw",
      "",
    ].join("\n"),
  );
  assertEquals(mountTypeAt("/srv/team data/.swamp", linux), "nfs4");
  assertEquals(mountTypeAt("/srv/team data", linux), "nfs4");
  assertEquals(mountTypeAt("/srv/team datax/.swamp", linux), "ext4");
  assertEquals(mountTypeAt("/home/u/remote/repo", linux), "fuse.sshfs");
  assertEquals(mountTypeAt("/home/u/repo", linux), "ext4");
  const mac = mountsFromMountTable(
    [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
      "//u@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by u)",
    ].join("\n"),
  );
  assertEquals(
    mountTypeAt("/System/Volumes/Data/Users/u/repo", mac),
    "apfs",
  );
  assertEquals(mountTypeAt("/Volumes/share/repo", mac), "smbfs");
  assertEquals(mountTypeAt("/Volumes/sharex", mac), "apfs");
  assertEquals(mountTypeAt("relative", mac), undefined);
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
