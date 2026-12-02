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

import { assert } from "@std/assert";
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  Definition,
  type DefinitionId,
} from "../src/domain/definitions/definition.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { JoinTemplate } from "../src/infrastructure/datastore_v3/join_template_build.ts";
import type { JoinArtifactManifest } from "../src/infrastructure/datastore_v3/join_template_build.ts";
import { ServeDatastoreClient } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { serveUpstreamLocalRoot } from "../src/infrastructure/datastore_v3/serve_upstream_binding.ts";
import {
  accessResetDue,
  SERVE_UPSTREAM_STATE_FILE,
  ServeUpstreamState,
} from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  readModelStateDir,
  v3CatalogPath,
} from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { READ_MODEL_STATE_FILE } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { grant } from "./serve_request_harness.ts";
import type {
  JoinSnapshotRequest,
  JoinSnapshotSource,
} from "../src/serve/join_snapshot_source.ts";
import {
  blobSaveOps,
  commitBody,
  partitionPath,
  post,
  type Server,
  sha256Hex,
} from "./serve_datastore_api_harness.ts";

export const BOB_GRANTS = [
  grant({
    subject: { kind: "user", name: "bob" },
    actions: ["read"],
    resource: { kind: "model", pattern: "web" },
  }),
  grant({
    subject: { kind: "user", name: "bob" },
    actions: ["read"],
    resource: { kind: "data", pattern: "web" },
  }),
];

// carol is granted what bob is, so a template built for one serves the other
export const CAROL_GRANTS = BOB_GRANTS.map((granted) => ({
  ...granted,
  id: crypto.randomUUID(),
  subject: { kind: "user" as const, name: "carol" },
}));

export const TOKEN_PRINCIPALS: Record<string, string> = {
  "alice-token": "user:caller",
  "bob-token": "user:bob",
  "carol-token": "user:carol",
};

export interface Seeded {
  readonly secretId: string;
}

export async function saveVersion(
  server: Server,
  modelId: DefinitionId,
  name: string,
  version: number,
): Promise<void> {
  const content = new TextEncoder().encode(
    `content of ${name} ${version} ${"x".repeat(version * 13)}`,
  );
  const reply = await post(
    partitionPath(server, modelId),
    "alice-token",
    commitBody({
      expectedSeq: version - 1,
      txnId: crypto.randomUUID(),
      ops: await blobSaveOps(server, name, version, content, modelId),
      chunks: [{ sha256: await sha256Hex(content), size: content.length }],
    }, [content]),
  );
  assert(reply.status < 300, JSON.stringify(reply.json));
}

/** history, a compaction, then a tail past it */
export async function seed(
  server: Server,
  before: number,
  after: number,
): Promise<Seeded> {
  const secret = Definition.create({ name: "secret", globalArguments: {} });
  const repos = server.ctx.repoContext;
  await runInRootUnitOfWork(
    repos,
    { flush: undefined },
    () => repos.definitionRepo.save(server.modelType, secret),
  );
  for (let v = 1; v <= before; v++) {
    await saveVersion(server, server.model.id, "vpc", v);
    await saveVersion(server, secret.id, "keys", v);
  }
  const store = server.v3.commitStore;
  const fence = store.writerFence();
  await store.compactHistory(Number.MAX_SAFE_INTEGER, {
    ...(fence !== undefined ? { fence } : {}),
  });
  for (let v = before + 1; v <= before + after; v++) {
    await saveVersion(server, server.model.id, "vpc", v);
    await saveVersion(server, secret.id, "keys", v);
  }
  return { secretId: secret.id };
}

export interface Member {
  readonly repoDir: string;
  readonly template: JoinTemplate;
  readonly client: () => ServeDatastoreClient;
  readonly baseReads: () => number;
  /** what serve answered each join snapshot part request with */
  readonly partStatuses: () => number[];
}

export interface ArtifactServed {
  readonly dir: string;
  readonly manifest: JoinArtifactManifest;
  readonly templateLogId: string;
}

export function accessOf(server: Server, repoDir: string): string {
  const state = ServeUpstreamState.open(
    join(copyDirOf(server, repoDir), SERVE_UPSTREAM_STATE_FILE),
  );
  try {
    const built = state.access().built;
    assert(built !== undefined, "the classic copy recorded its access");
    return built;
  } finally {
    state.close();
  }
}

/** as the next command's first reply records serve's fingerprint, then judges */
export function accessDueOf(
  server: Server,
  repoDir: string,
  fingerprint: string,
): "current" | "reset" | "cooling" {
  const state = ServeUpstreamState.open(
    join(copyDirOf(server, repoDir), SERVE_UPSTREAM_STATE_FILE),
  );
  try {
    return accessResetDue(state.recordAccessSeen(fingerprint), Date.now());
  } finally {
    state.close();
  }
}

export function logIdOf(server: Server, repoDir: string): string {
  const db = new DatabaseSync(join(copyDirOf(server, repoDir), "commits.db"), {
    readOnly: true,
  });
  try {
    return (db.prepare("SELECT log_id FROM log_identity WHERE id = 1")
      .get() as {
        log_id: string;
      }).log_id;
  } finally {
    db.close();
  }
}

/** what serve offers each principal, filled in as templates are built */
export type Offered = Map<string, ArtifactServed>;

export function offeredSource(offered: Offered): JoinSnapshotSource {
  const of = (request: JoinSnapshotRequest) =>
    offered.get(request.caller.principal);
  return {
    manifestFor: (request) => Promise.resolve(of(request)?.manifest),
    holdPart: (request, artifact, part) => {
      const served = of(request);
      return Promise.resolve(
        served === undefined || served.manifest.artifact !== artifact
          ? undefined
          : { path: join(served.dir, `${part}.gz`), release: () => {} },
      );
    },
  };
}

export async function openMember(
  server: Server,
  root: string,
  name: string,
  token: string,
  options: {
    readonly noJoin?: boolean;
    /** runs once the manifest arrives, before any part is asked for */
    readonly afterManifest?: () => Promise<void>;
  } = {},
): Promise<Member> {
  const origin = new URL(server.url).origin;
  const repoDir = join(root, name);
  let baseReads = 0;
  const partStatuses: number[] = [];
  const fetchFor = async (
    input: Request | URL | string,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/base")) baseReads++;
    if (options.noJoin === true && url.pathname.includes("/join-snapshot")) {
      return Response.json({ code: "not_found" }, { status: 404 });
    }
    const response = await fetch(input, init);
    if (url.pathname.endsWith("/join-snapshot/part")) {
      partStatuses.push(response.status);
    }
    if (url.pathname.endsWith("/join-snapshot") && response.ok) {
      await options.afterManifest?.();
    }
    return response;
  };
  const client = () =>
    new ServeDatastoreClient({ baseUrl: origin, token, fetch: fetchFor });
  const template = await JoinTemplate.open({
    repoDir,
    serverUrl: origin,
    namespace: "",
    client,
  });
  return {
    repoDir,
    template,
    client,
    baseReads: () => baseReads,
    partStatuses: () => [...partStatuses],
  };
}

export function copyDirOf(server: Server, repoDir: string): string {
  const root = serveUpstreamLocalRoot(
    repoDir,
    new URL(server.url).origin,
    "",
  );
  return dirname(v3CommitsDbPath(root, repoDir));
}

// when this checkout's catalog began tracking writes: its own setup time
export const CHECKOUT_TIMES = [
  "dirty_tracking_since",
  "touched_tracking_since",
];

/** every row of every table, sorted, with the named columns or tables left out */
export function dumpDb(
  path: string,
  leaveOut: Record<string, readonly string[] | true> = {},
): Record<string, string[]> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    ).all() as { name: string }[]).map((row) => row.name);
    const out: Record<string, string[]> = {};
    for (const table of tables) {
      const rule = leaveOut[table];
      if (rule === true) continue;
      const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<
        string,
        unknown
      >[];
      out[table] = rows.filter((row) =>
        !(table === "catalog_meta" &&
          CHECKOUT_TIMES.includes(String(row.key)))
      ).map((row) => {
        const kept = { ...row };
        for (const column of rule ?? []) delete kept[column];
        return JSON.stringify(
          kept,
          (_k, v) => v instanceof Uint8Array ? Array.from(v) : v,
        );
      }).sort();
    }
    return out;
  } finally {
    db.close();
  }
}

export async function filesOf(
  repoDir: string,
): Promise<Record<string, string>> {
  const root = join(repoDir, ".swamp");
  const files: Record<string, string> = {};
  for await (const entry of walk(root, { includeDirs: false })) {
    const rel = relative(root, entry.path);
    if (
      rel.startsWith("_read_model_v3") || rel.startsWith("_datastore_v3_copies")
    ) {
      continue;
    }
    const info = await Deno.lstat(entry.path);
    files[rel] = `${await sha256Hex(await Deno.readFile(entry.path))} ${
      Deno.build.os === "windows" ? "" : (info.mode ?? 0) & 0o777
    }`;
  }
  return files;
}

export interface MemberState {
  readonly commits: Record<string, string[]>;
  readonly readModel: Record<string, string[]>;
  readonly catalog: Record<string, string[]>;
  readonly files: Record<string, string>;
}

export function stateOf(server: Server, member: Member): Promise<MemberState> {
  const commitsDb = join(copyDirOf(server, member.repoDir), "commits.db");
  return filesOf(member.repoDir).then((files) => ({
    // each copy keeps its own identity; everything else must match
    commits: dumpDb(commitsDb, {
      log_identity: true,
      writer_fence: true,
      datastore_owner: true,
    }),
    readModel: dumpDb(
      join(readModelStateDir(member.repoDir), READ_MODEL_STATE_FILE),
      // the inode and times of a file written on another disk
      { written_files: ["ino", "dev", "mtime", "ctime"] },
    ),
    catalog: dumpDb(v3CatalogPath(member.repoDir)),
    files,
  }));
}
