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
import { dirname, join } from "@std/path";
import { createInMemoryRemote } from "../../../packages/testing/in_memory_remote.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import { planV2IndexDamageRepairs } from "../../domain/datastore/v2_index_damage.ts";
import { UserError } from "../../domain/errors.ts";
import { FileSystemControlPlaneStore } from "./fs_control_plane_store.ts";
import {
  liveServeRefusal,
  namespaceHeartbeats,
  readLocalMarker,
  scanV2BucketIndex,
  scanV2LocalData,
  v2BucketWriteRefusal,
} from "./v2_index_damage_scan.ts";

const base = "data/command/shell/m1/result";

async function writeTree(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(dirname(join(root, path)), { recursive: true });
    await Deno.writeTextFile(join(root, path), text);
  }
}

const tree = {
  [`${base}/1/metadata.yaml`]: "m",
  [`${base}/1/raw`]: "r",
  [`${base}/2/metadata.yaml`]: "m",
  [`${base}/2/raw`]: "r",
  [`${base}/3/metadata.yaml`]: "m",
  [`${base}/3/raw`]: "r",
  [`${base}/latest`]: "2",
};

Deno.test("scanV2BucketIndex: a lost object and a lagging marker are planned from the index (swamp-club#5827)", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-scan-" });
  try {
    await writeTree(join(root, "w"), tree);
    const remote = createInMemoryRemote();
    const writer = remote.connect(join(root, "w"));
    await writer.markDirty();
    await writer.pushChanged();
    remote.removeObject(`${base}/3/metadata.yaml`);
    const service = remote.connect(
      join(root, "r"),
    ) as unknown as DatastoreSyncService;
    const views = await scanV2BucketIndex(service, {
      fetchRemote: (relPath) => service.fetchContent!(relPath),
    });
    const plan = planV2IndexDamageRepairs(views);
    assertEquals(
      plan.repairs.map((
        r,
      ) => [r.removeVersions, r.latestFrom, r.becomesLatest]),
      [[[3], 2, 2]],
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("scanV2BucketIndex: an extension that cannot list its index refuses", async () => {
  await assertRejects(
    () =>
      scanV2BucketIndex({} as DatastoreSyncService, {
        fetchRemote: () => Promise.resolve(null),
      }),
    UserError,
    "cannot list its remote index",
  );
});

Deno.test("scanV2LocalData: a filesystem datastore's lagging marker, legacy symlink included, is planned forward", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-scan-" });
  try {
    await writeTree(root, tree);
    assertEquals(
      planV2IndexDamageRepairs(await scanV2LocalData(root)).repairs.map((r) => [
        r.latestFrom,
        r.becomesLatest,
      ]),
      [[2, 3]],
    );
    await Deno.remove(join(root, base, "latest"));
    await Deno.symlink("2", join(root, base, "latest"), { type: "dir" });
    assertEquals(
      new TextDecoder().decode(
        (await readLocalMarker(join(root, base, "latest")))!,
      ),
      "2",
    );
    assertEquals(await scanV2LocalData(join(root, "absent")), []);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("liveServeRefusal: a fresh or unreadable serve heartbeat refuses; a stopped or stale one does not", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-beat-" });
  try {
    const store = new FileSystemControlPlaneStore(root);
    const now = Date.parse("2026-12-14T12:00:00Z");
    const beat = (record: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(record));
    assertEquals(await liveServeRefusal([store], () => now), undefined);
    await store.put(
      "heartbeats/old",
      beat({ heartbeatAt: "2026-12-14T11:00:00Z" }),
    );
    await store.put(
      "heartbeats/stopped",
      beat({ heartbeatAt: "2026-12-14T12:00:00Z", stoppedAt: "x" }),
    );
    assertEquals(await liveServeRefusal([store], () => now), undefined);
    await store.put(
      "heartbeats/live",
      beat({ heartbeatAt: "2026-12-14T11:59:30Z" }),
    );
    const refusal = await liveServeRefusal([store], () => now);
    assertEquals(refusal?.includes("heartbeats/live"), true);
    assertEquals(refusal?.includes("stop serve"), true);
    await store.delete("heartbeats/live");
    await store.put("heartbeats/torn", new TextEncoder().encode("{"));
    assertEquals(
      (await liveServeRefusal([store], () => now))?.includes("heartbeats/torn"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("scanV2BucketIndex: a cached marker the index does not record (an unpushed write) is read from the remote instead", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-scan-" });
  try {
    await writeTree(join(root, "w"), { ...tree, [`${base}/latest`]: "3" });
    const remote = createInMemoryRemote();
    const writer = remote.connect(join(root, "w"));
    await writer.markDirty();
    await writer.pushChanged();
    const service = remote.connect(
      join(root, "r"),
    ) as unknown as DatastoreSyncService;
    const local = new Map([[`${base}/latest`, "4"]]);
    const views = await scanV2BucketIndex(service, {
      readLocal: (relPath) =>
        Promise.resolve(
          local.has(relPath)
            ? new TextEncoder().encode(local.get(relPath))
            : null,
        ),
      fetchRemote: (relPath) => service.fetchContent!(relPath),
    });
    assertEquals(planV2IndexDamageRepairs(views).repairs, []);
    local.set(`${base}/latest`, "3");
    let fetched = 0;
    await scanV2BucketIndex(service, {
      readLocal: (relPath) =>
        Promise.resolve(new TextEncoder().encode(local.get(relPath))),
      fetchRemote: () => {
        fetched++;
        return Promise.resolve(null);
      },
    });
    assertEquals(fetched, 0);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("namespaceHeartbeats: a namespace's own heartbeats are read through readControlPlane; an extension without it refuses", async () => {
  const beat = new TextEncoder().encode(
    JSON.stringify({ heartbeatAt: new Date().toISOString() }),
  );
  const service = {
    readControlPlane: (options: { namespace?: string }) => {
      assertEquals(options.namespace, "team");
      return Promise.resolve({
        own: (async function* () {
          yield { key: "heartbeats/serve-1", bytes: beat };
          yield { key: "token-secrets/encryption-key", bytes: beat };
        })(),
        rootCandidates: [],
      });
    },
  } as unknown as DatastoreSyncService;
  const view = await namespaceHeartbeats(service, "team");
  if (typeof view === "string") throw new Error(view);
  assertEquals(await view.list("heartbeats/"), ["heartbeats/serve-1"]);
  assertEquals(
    (await liveServeRefusal([view]))?.includes("heartbeats/serve-1"),
    true,
  );
  const refused = await namespaceHeartbeats(
    {} as DatastoreSyncService,
    "team",
  );
  assertEquals(typeof refused, "string");
});

Deno.test("scanV2BucketIndex: a lost object whose indexed bytes this cache holds is kept, not planned for removal", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-scan-" });
  try {
    await writeTree(join(root, "w"), { ...tree, [`${base}/latest`]: "3" });
    const remote = createInMemoryRemote();
    const writer = remote.connect(join(root, "w"));
    await writer.markDirty();
    await writer.pushChanged();
    remote.removeObject(`${base}/3/metadata.yaml`);
    const service = remote.connect(
      join(root, "r"),
    ) as unknown as DatastoreSyncService;
    const scan = (cache: string) =>
      scanV2BucketIndex(service, {
        readLocal: (relPath) => readLocalMarker(join(cache, relPath)),
        fetchRemote: (relPath) => service.fetchContent!(relPath),
      });
    const held = planV2IndexDamageRepairs(await scan(join(root, "w")));
    assertEquals(held.repairs, []);
    assertEquals(held.cachedOnly?.map((v) => v.version), [3]);
    const gone = planV2IndexDamageRepairs(await scan(join(root, "empty")));
    assertEquals(gone.repairs.map((r) => r.removeVersions), [[3]]);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v2BucketWriteRefusal: a cache with unpushed writes refuses; a clean one does not, unless its namespace has a fresh serve heartbeat", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-gate-" });
  try {
    const remote = createInMemoryRemote({ controlPlane: true });
    const cache = join(root, "cache");
    await writeTree(join(cache, "team"), tree);
    const service = remote.connect(cache) as unknown as DatastoreSyncService;
    await service.markDirty({ namespace: "team" });
    const options = { datastoreType: "@swamp/s3-datastore", namespace: "team" };
    assertEquals(
      (await v2BucketWriteRefusal(service, options))?.includes(
        "swamp datastore sync --push",
      ),
      true,
    );
    await service.pushChanged({ namespace: "team" });
    assertEquals(await v2BucketWriteRefusal(service, options), undefined);
    await service.controlPlaneStore!().put(
      "heartbeats/serve-1",
      new TextEncoder().encode(
        JSON.stringify({ heartbeatAt: new Date().toISOString() }),
      ),
    );
    assertEquals(
      (await v2BucketWriteRefusal(service, options))?.includes(
        "heartbeats/serve-1",
      ),
      true,
    );
    assertEquals(
      (await v2BucketWriteRefusal({} as DatastoreSyncService, options))
        ?.includes("cannot report whether this cache holds unpushed writes"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("scanV2BucketIndex: a lost object the cache holds is kept even when its index entry records no hash, and a sound marker is judged without a read", async () => {
  const entries = [
    { relPath: `${base}/1/metadata.yaml`, present: true },
    { relPath: `${base}/1/raw`, present: true },
    { relPath: `${base}/2/metadata.yaml`, present: false },
    { relPath: `${base}/2/raw`, present: true },
  ];
  const sha1 = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("1"),
  );
  const hex = [...new Uint8Array(sha1)].map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  const service = {
    readRemoteIndex: () =>
      Promise.resolve({
        fingerprint: "f",
        entries: (async function* () {
          for (const e of entries) {
            yield {
              relPath: e.relPath,
              objectKey: e.relPath,
              size: 1,
              ...(e.present ? { object: { size: 1, version: "v" } } : {}),
            };
          }
          yield {
            relPath: `${base}/latest`,
            objectKey: `${base}/latest`,
            size: 1,
            sha256: hex,
            object: { size: 1, version: "v" },
          };
        })(),
      }),
  } as unknown as DatastoreSyncService;
  let reads = 0;
  const plan = planV2IndexDamageRepairs(
    await scanV2BucketIndex(service, {
      readLocal: (relPath) =>
        Promise.resolve(
          relPath.endsWith("2/metadata.yaml")
            ? new TextEncoder().encode("held")
            : null,
        ),
      fetchRemote: () => {
        reads++;
        return Promise.resolve(null);
      },
    }),
  );
  assertEquals(plan.repairs, []);
  assertEquals(plan.cachedOnly?.map((v) => v.version), [2]);
  assertEquals(reads, 0);
});
