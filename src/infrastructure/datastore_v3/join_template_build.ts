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

import { dirname, join } from "@std/path";
import { ServeUpstreamTarget } from "../../domain/datastore_v3/serve_upstream.ts";
import {
  artifactIdOf,
  JOIN_SNAPSHOT_FORMAT,
  type JoinSnapshotManifest,
  OWN_JOIN_SCHEMAS,
  writeJoinArtifact,
} from "./join_snapshot.ts";
import { readModelStateDir, v3CatalogPath } from "./record_path_guard.ts";
import { READ_MODEL_STATE_FILE } from "./sqlite_read_model.ts";
import {
  READER_FEATURES,
  type ServeDatastoreClient,
} from "./serve_datastore_client.ts";
import { serveUpstreamLocalRoot } from "./serve_upstream_binding.ts";
import { registerServeUpstream } from "./serve_upstream_registry.ts";
import {
  SERVE_UPSTREAM_STATE_FILE,
  ServeUpstreamState,
} from "./serve_upstream_state.ts";
import {
  initializeV3Datastore,
  openV3Datastore,
  v3CacheRoot,
  v3CommitsDbPath,
  type V3Datastore,
} from "./v3_datastore.ts";

export interface JoinTemplateOptions {
  /** the template checkout's own directory, made if absent */
  readonly repoDir: string;
  /** names the copy as a member's checkout names it; never dialled */
  readonly serverUrl: string;
  readonly namespace: string;
  /** a client that reaches serve as the caller the template is built for */
  readonly client: () => ServeDatastoreClient;
}

/** an artifact's manifest as serve keeps it; the fingerprint is added per caller */
export type JoinArtifactManifest = Omit<JoinSnapshotManifest, "fingerprint">;

/**
 * a lazy serve-mode member checkout, built and caught up by the same code a
 * member runs, so its state is exactly what that caller would build
 */
export class JoinTemplate {
  readonly #options: JoinTemplateOptions;
  readonly #root: string;
  readonly #handle: V3Datastore;

  private constructor(
    options: JoinTemplateOptions,
    root: string,
    handle: V3Datastore,
  ) {
    this.#options = options;
    this.#root = root;
    this.#handle = handle;
  }

  static async open(given: JoinTemplateOptions): Promise<JoinTemplate> {
    await Deno.mkdir(join(given.repoDir, ".swamp"), { recursive: true });
    // the datastore opens on canonical paths, and finds its upstream by them
    const options = { ...given, repoDir: await Deno.realPath(given.repoDir) };
    const root = serveUpstreamLocalRoot(
      options.repoDir,
      options.serverUrl,
      options.namespace,
    );
    registerServeUpstream({
      root,
      target: ServeUpstreamTarget.create({ serverUrl: options.serverUrl }),
      namespace: options.namespace,
      client: options.client,
    });
    await initializeV3Datastore(root, "join-template");
    const handle = openV3Datastore({
      repoDir: options.repoDir,
      datastorePath: root,
      namespace: options.namespace,
      lazyModelFiles: true,
    });
    return new JoinTemplate(options, root, handle);
  }

  get datastore(): V3Datastore {
    return this.#handle;
  }

  /** follows serve's feed, loading a base when serve compacted past it */
  async catchUp(signal: AbortSignal): Promise<void> {
    await this.#handle.catchUp(signal, { ignoresStop: true });
  }

  feedCursor(): number {
    const state = this.#upstream();
    try {
      return state.feedCursor();
    } finally {
      state.close();
    }
  }

  basePoint(): number {
    const state = this.#upstream();
    try {
      return state.basePoint();
    } finally {
      state.close();
    }
  }

  /**
   * writes an artifact of the template as it stands into `dir`; the template
   * must not catch up meanwhile
   */
  async writeArtifact(
    dir: string,
    signal?: AbortSignal,
  ): Promise<JoinArtifactManifest> {
    const commitsDb = v3CommitsDbPath(this.#root, this.#options.repoDir);
    const state = this.#upstream();
    let position;
    try {
      position = state.joinPosition();
    } finally {
      state.close();
    }
    const parts = await writeJoinArtifact(
      {
        commitsDb,
        readModelDb: join(
          readModelStateDir(this.#options.repoDir),
          READ_MODEL_STATE_FILE,
        ),
        catalogDb: v3CatalogPath(this.#options.repoDir),
        cacheRoot: (namespace) => v3CacheRoot(this.#options.repoDir, namespace),
      },
      dir,
      signal,
    );
    return {
      format: JOIN_SNAPSHOT_FORMAT,
      artifact: artifactIdOf(parts),
      namespace: this.#options.namespace,
      features: [...READER_FEATURES],
      schemas: OWN_JOIN_SCHEMAS,
      position,
      parts,
    };
  }

  async close(): Promise<void> {
    await this.#handle.close();
  }

  #upstream(): ServeUpstreamState {
    const commitsDb = v3CommitsDbPath(this.#root, this.#options.repoDir);
    return ServeUpstreamState.open(
      join(dirname(commitsDb), SERVE_UPSTREAM_STATE_FILE),
    );
  }
}
