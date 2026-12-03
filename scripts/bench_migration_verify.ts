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

// Times verifyMigration on a synthetic v2 store of NAMES x VERSIONS versions,
// its manifest and a v3 log built from it.

import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { createHash } from "node:crypto";
import { ModelType } from "../src/domain/models/model_type.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import { dataVersionOp, putOp } from "../src/domain/datastore_v3/op.ts";
import { PartitionKey } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { modelCommit } from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  V2Manifest,
  type V2ManifestEntry,
} from "../src/domain/datastore_v3/migration/v2_manifest.ts";
import { ChunkStore } from "../src/domain/datastore_v3/chunk_store.ts";
import { FileSystemStorage } from "../src/infrastructure/persistence/fs_datastore_storage.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { verifyMigration } from "../src/infrastructure/datastore_v3/migration/migration_verify.ts";

const NAMES = Number(Deno.args[0] ?? "1000");
const VERSIONS = Number(Deno.args[1] ?? "100");
const MODELS = 10;
const TYPE = "bench/model";
const modelType = ModelType.create(TYPE);
const modelIds = Array.from(
  { length: MODELS },
  (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
);

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const enc = new TextEncoder();

const dir = await Deno.makeTempDir({ prefix: "bench-migrate-verify-" });
try {
  const repoDir = join(dir, "repo");
  const datastoreRoot = join(repoDir, ".swamp");
  await Deno.mkdir(join(datastoreRoot, "data"), { recursive: true });
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const entries: V2ManifestEntry[] = [];
  const seqs = new Map<string, number>();
  const built = performance.now();
  for (let n = 0; n < NAMES; n++) {
    const modelId = modelIds[n % MODELS];
    const name = `name-${n}`;
    const partition = PartitionKey.forModel(modelType.normalized, modelId);
    const nameDir = `data/${modelType.normalized}/${modelId}/${name}`;
    const ops = [];
    for (let v = 1; v <= VERSIONS; v++) {
      const raw = enc.encode(`content ${n} ${v} `.repeat(4));
      const metadata = {
        id: crypto.randomUUID(),
        name,
        version: v,
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 100,
        streaming: false,
        tags: { type: "resource" },
        ownerDefinition: { ownerType: "model-method", ownerRef: `${TYPE}:m` },
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, v)).toISOString(),
        size: raw.length,
        checksum: sha(raw),
      };
      const metadataBytes = enc.encode(stringifyYaml(metadata));
      const versionDir = join(datastoreRoot, ...nameDir.split("/"), String(v));
      await Deno.mkdir(versionDir, { recursive: true });
      await Deno.writeFile(join(versionDir, "raw"), raw);
      await Deno.writeFile(join(versionDir, "metadata.yaml"), metadataBytes);
      const intent = createIntent({
        kind: "data.save",
        name,
        version: v,
        model: modelRef(modelType, modelId),
      });
      for (
        const [leaf, bytes, kind] of [
          ["raw", raw, "data_raw"],
          ["metadata.yaml", metadataBytes, "data_metadata"],
        ] as const
      ) {
        const key = `${nameDir}/${v}/${leaf}`;
        const info = await Deno.lstat(join(versionDir, leaf));
        entries.push({
          path: key,
          moved: { kind, partition: partition.toString(), key },
          sha256: sha(bytes),
          fingerprint: {
            size: info.size,
            mtimeMs: info.mtime?.getTime() ?? 0,
            ...(info.ctime ? { ctimeMs: info.ctime.getTime() } : {}),
            ...(info.ino !== null ? { ino: info.ino } : {}),
          },
          data: { type: modelType.normalized, modelId, name, version: v },
        });
        ops.push(
          await putOp({ intent, key: RecordKey.create(key), inline: base64(bytes) }),
        );
      }
      ops.push(dataVersionOp({
        key: RecordKey.create(`${nameDir}/${v}/metadata.yaml`),
        metadata: metadata as never,
      }));
    }
    const latest = enc.encode(String(VERSIONS));
    await Deno.writeFile(
      join(datastoreRoot, ...nameDir.split("/"), "latest"),
      latest,
    );
    entries.push({
      path: `${nameDir}/latest`,
      moved: {
        kind: "data_latest",
        partition: partition.toString(),
        key: `${nameDir}/latest`,
      },
      sha256: sha(latest),
      fingerprint: { size: latest.length, mtimeMs: 0 },
      data: { type: modelType.normalized, modelId, name },
    });
    ops.push(
      await putOp({
        intent: createIntent({
          kind: "data.save",
          name,
          version: VERSIONS,
          model: modelRef(modelType, modelId),
        }),
        key: RecordKey.create(`${nameDir}/latest`),
        inline: base64(latest),
      }),
    );
    const seq = (seqs.get(partition.toString()) ?? 0) + 1;
    seqs.set(partition.toString(), seq);
    await store.append(
      modelCommit(seq, ops, { partition, txnId: `bench-${n}` }),
    );
  }
  console.log(
    `BUILT names=${NAMES} versions=${
      NAMES * VERSIONS
    } entries=${entries.length} in ${
      Math.round(performance.now() - built)
    } ms`,
  );
  const started = performance.now();
  const verdict = await verifyMigration({
    v2: { repoDir, datastoreRoot, namespace: "" },
    manifest: V2Manifest.fromEntries(entries),
    v3: {
      commitStore: store,
      chunkStore: new ChunkStore(new FileSystemStorage(join(dir, "chunks"))),
      namespace: "",
    },
    signal: AbortSignal.timeout(24 * 60 * 60 * 1000),
  });
  console.log(
    `VERIFY ok=${verdict.ok} mismatches=${
      verdict.mismatches.length + verdict.unlisted
    } total_ms=${Math.round(performance.now() - started)} durations=${
      JSON.stringify(verdict.durationsMs)
    } rss_mb=${Math.round(Deno.memoryUsage().rss / 1e6)}`,
  );
  for (const m of verdict.mismatches.slice(0, 3)) console.log(JSON.stringify(m));
  await store.close();
} finally {
  await Deno.remove(dir, { recursive: true });
}
