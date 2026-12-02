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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertFalse } from "@std/assert";
import { join } from "@std/path";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { clearServeUnreachableLatches } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { JOIN_INSTALL_MARKER } from "../src/infrastructure/datastore_v3/join_snapshot_install.ts";
import {
  readJoinFiles,
  writeJoinFiles,
} from "../src/infrastructure/datastore_v3/join_snapshot.ts";
import type { JoinFileEntry } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { createHash } from "node:crypto";
import {
  countFeedReads,
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";
import {
  accessDueOf,
  accessOf,
  type ArtifactServed,
  BOB_GRANTS,
  copyDirOf,
  logIdOf,
  type MemberState,
  type Offered,
  offeredSource,
  openMember,
  seed,
  type Seeded,
  stateOf,
  TOKEN_PRINCIPALS,
} from "./join_snapshot_harness.ts";

await initializeLogging({});

async function withMembers(
  fn: (
    server: Server,
    root: string,
    seeded: Seeded,
    offered: Offered,
  ) => Promise<void>,
): Promise<void> {
  const offered: Offered = new Map();
  await withServer(
    [...writer(), ...BOB_GRANTS],
    async (server) => {
      const seeded = await seed(server, 8, 5);
      const root = await Deno.realPath(
        await Deno.makeTempDir({ prefix: "swamp-join-snapshot-" }),
      );
      try {
        await fn(server, root, seeded, offered);
      } finally {
        clearServeUnreachableLatches();
        await Deno.remove(root, { recursive: true }).catch(() => {});
      }
    },
    undefined,
    { joinSnapshots: offeredSource(offered) },
  );
}

/** builds a template as `token` and writes its artifact */
async function artifactAs(
  server: Server,
  root: string,
  token: string,
): Promise<ArtifactServed> {
  const builder = await openMember(server, root, `template-${token}`, token);
  try {
    await builder.template.catchUp(new AbortController().signal);
    const dir = join(root, `artifact-${token}`);
    const manifest = await builder.template.writeArtifact(dir);
    return { dir, manifest, templateLogId: logIdOf(server, builder.repoDir) };
  } finally {
    await builder.template.close();
  }
}

async function joinAndCompare(
  server: Server,
  root: string,
  token: string,
  offered: Offered,
  artifact: ArtifactServed,
): Promise<
  {
    classic: MemberState;
    snapshot: MemberState;
    snapshotBaseReads: number;
    /** reads of the copy's feed from its start, as a reset's replay makes */
    snapshotReplays: number;
    snapshotLogId: string;
    /** what the next command's bind decides for the snapshot copy */
    snapshotAccess: "current" | "reset" | "cooling";
  }
> {
  const signal = new AbortController().signal;
  const principal = TOKEN_PRINCIPALS[token];
  const classic = await openMember(server, root, `classic-${token}`, token);
  const snapshot = await openMember(server, root, `snapshot-${token}`, token);
  try {
    offered.delete(principal);
    await classic.template.catchUp(signal);
    offered.set(principal, artifact);
    const reads = await countFeedReads(
      snapshot.template.datastore.commitStore,
      () => snapshot.template.catchUp(signal),
    );
    // a second command must keep the copy, not reset it for its access
    await snapshot.template.catchUp(signal);
    await classic.template.catchUp(signal);
    return {
      classic: await stateOf(server, classic),
      snapshot: await stateOf(server, snapshot),
      snapshotBaseReads: snapshot.baseReads(),
      snapshotReplays: reads.fromStart,
      snapshotLogId: logIdOf(server, snapshot.repoDir),
      snapshotAccess: accessDueOf(
        server,
        snapshot.repoDir,
        accessOf(server, classic.repoDir),
      ),
    };
  } finally {
    await classic.template.close();
    await snapshot.template.close();
  }
}

Deno.test({
  name:
    "join snapshot: a member that installs its own template equals one that loads serve's base, table by table and file by file",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withMembers(async (server, root, _seeded, offered) => {
      const artifact = await artifactAs(server, root, "alice-token");
      const {
        classic,
        snapshot,
        snapshotBaseReads,
        snapshotLogId,
        snapshotAccess,
        snapshotReplays,
      } = await joinAndCompare(server, root, "alice-token", offered, artifact);
      assertEquals(snapshotReplays, 0, "the installed read model is not reset");
      assertEquals(
        snapshotAccess,
        "current",
        "the next command keeps the copy",
      );
      assertEquals(
        snapshotBaseReads,
        0,
        "the snapshot member never paged the base",
      );
      assert(
        snapshotLogId !== artifact.templateLogId,
        "the copy keeps its own log identity",
      );
      assert(
        Object.keys(snapshot.files).length > 0,
        "the snapshot wrote the template's files",
      );
      assertEquals(snapshot.files, classic.files);
      assertEquals(snapshot.catalog, classic.catalog);
      assertEquals(snapshot.readModel, classic.readModel);
      assertEquals(snapshot.commits, classic.commits);
    });
  },
});

Deno.test({
  name:
    "join snapshot: a restricted member installs exactly what its own grants give, and nothing of a hidden behavior",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withMembers(async (server, root, seeded, offered) => {
      const artifact = await artifactAs(server, root, "bob-token");
      const { classic, snapshot, snapshotBaseReads, snapshotAccess } =
        await joinAndCompare(server, root, "bob-token", offered, artifact);
      assertEquals(snapshotBaseReads, 0);
      assertEquals(snapshotAccess, "current");
      assertEquals(snapshot.files, classic.files);
      assertEquals(snapshot.catalog, classic.catalog);
      assertEquals(snapshot.readModel, classic.readModel);
      assertEquals(snapshot.commits, classic.commits);
      const everything = JSON.stringify(snapshot);
      assertFalse(
        everything.includes(seeded.secretId),
        "no row, file or chunk ref of the hidden behavior",
      );
    });
  },
});

Deno.test({
  name:
    "join snapshot: a template built under wider grants is not what a restricted member's own join gives",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // the comparison above can tell a wrong template: alice's holds bob's
    // hidden behavior, so installing it for bob differs from bob's own join
    await withMembers(async (server, root, seeded, offered) => {
      const alices = await artifactAs(server, root, "alice-token");
      const { classic, snapshot } = await joinAndCompare(
        server,
        root,
        "bob-token",
        offered,
        alices,
      );
      assert(JSON.stringify(snapshot).includes(seeded.secretId));
      assertFalse(JSON.stringify(classic).includes(seeded.secretId));
    });
  },
});

Deno.test({
  name:
    "join snapshot: a tampered artifact, or an install cut short, leaves the member to load serve's base, and it still ends as a classic join does",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withMembers(async (server, root, _seeded, offered) => {
      const artifact = await artifactAs(server, root, "alice-token");
      const files = join(artifact.dir, "files.gz");
      const bytes = await Deno.readFile(files);
      bytes[bytes.length - 9] ^= 0xff;
      await Deno.writeFile(files, bytes);
      const tampered = await joinAndCompare(
        server,
        root,
        "alice-token",
        offered,
        artifact,
      );
      assert(
        tampered.snapshotBaseReads > 0,
        "the tampered artifact was refused",
      );
      assertEquals(tampered.snapshot.files, tampered.classic.files);
      assertEquals(tampered.snapshot.readModel, tampered.classic.readModel);
      assertEquals(tampered.snapshot.catalog, tampered.classic.catalog);

      // a marker left by a crash part way through an install
      const fresh = await artifactAs(server, root, "bob-token");
      offered.set(TOKEN_PRINCIPALS["bob-token"], fresh);
      const cut = await openMember(server, root, "cut-short", "bob-token");
      try {
        await Deno.writeTextFile(
          join(copyDirOf(server, cut.repoDir), JOIN_INSTALL_MARKER),
          "{}",
        );
        await cut.template.catchUp(new AbortController().signal);
        assert(cut.baseReads() > 0, "a marker found means the base is loaded");
      } finally {
        await cut.template.close();
      }
    });
  },
});

Deno.test({
  name:
    "join snapshot: a template of a log serve has since reset is refused before the copy is touched, and the member joins as a classic join does (swamp-club#5316)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withMembers(async (server, root, _seeded, offered) => {
      const artifact = await artifactAs(server, root, "alice-token");
      const stale: ArtifactServed = {
        ...artifact,
        manifest: {
          ...artifact.manifest,
          position: { ...artifact.manifest.position, logId: "a-reset-log" },
        },
      };
      const joined = await joinAndCompare(
        server,
        root,
        "alice-token",
        offered,
        stale,
      );
      assert(joined.snapshotBaseReads > 0, "the stale template was refused");
      assertEquals(joined.snapshotReplays, 0, "the copy was never replaced");
      assertEquals(joined.snapshot.files, joined.classic.files);
      assertEquals(joined.snapshot.readModel, joined.classic.readModel);
      assertEquals(joined.snapshot.catalog, joined.classic.catalog);
      assertEquals(joined.snapshot.commits, joined.classic.commits);
      assertEquals(
        joined.snapshotLogId,
        logIdOf(server, join(root, "classic-alice-token")),
      );
    });
  },
});

/** the files part with one entry's bytes changed, and a manifest naming it */
async function withBadEntry(artifact: ArtifactServed): Promise<ArtifactServed> {
  const path = join(artifact.dir, "files.gz");
  const entries: JoinFileEntry[] = [];
  const input = await Deno.open(path, { read: true });
  for await (
    const entry of readJoinFiles(
      input.readable.pipeThrough(new DecompressionStream("gzip")),
      1024 * 1024 * 1024,
    )
  ) {
    entries.push(entry);
  }
  // past the first entries, so some files land before the refusal
  const at = Math.floor(entries.length * 0.75);
  entries[at] = { ...entries[at], bytes: new TextEncoder().encode("bad") };
  const framed = new TransformStream<Uint8Array, Uint8Array>();
  const writer = framed.writable.getWriter();
  const gz = new Response(
    framed.readable.pipeThrough(
      new CompressionStream("gzip") as unknown as TransformStream<
        Uint8Array,
        Uint8Array
      >,
    ),
  ).bytes();
  await writeJoinFiles(
    (async function* () {
      yield* entries;
    })(),
    writer,
  );
  await writer.close();
  const bytes = await gz;
  await Deno.writeFile(path, bytes);
  const parts = {
    ...artifact.manifest.parts,
    files: {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    },
  };
  return { ...artifact, manifest: { ...artifact.manifest, parts } };
}

Deno.test({
  name:
    "join snapshot: an install refused part way, after state, catalog rows and some files went in, still ends as a classic join does",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withMembers(async (server, root, _seeded, offered) => {
      const artifact = await withBadEntry(
        await artifactAs(server, root, "alice-token"),
      );
      const half = await joinAndCompare(
        server,
        root,
        "alice-token",
        offered,
        artifact,
      );
      assert(half.snapshotBaseReads > 0, "the refused install loads the base");
      assertEquals(half.snapshot.files, half.classic.files);
      // a replay keeps more keys to check after a reboot: only extra checks
      const { unsynced_keys: unsynced, ...rest } = half.snapshot.readModel;
      const { unsynced_keys: classicUnsynced, ...classicRest } =
        half.classic.readModel;
      assertEquals(rest, classicRest);
      for (const key of classicUnsynced ?? []) {
        assert((unsynced ?? []).includes(key), `${key} is still checked`);
      }
      assertEquals(half.snapshot.catalog, half.classic.catalog);
      assertEquals(half.snapshot.commits, half.classic.commits);
    });
  },
});
