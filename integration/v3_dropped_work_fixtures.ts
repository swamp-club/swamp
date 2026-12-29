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
import { assert, assertEquals } from "@std/assert";
import { walk } from "@std/fs";
import { join, SEPARATOR } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { type ProcessHostHandle, startProcessHost } from "./process_host.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import {
  localWriterHost,
  type LocalWriterMessage,
  type LocalWriterRequest,
} from "./v3_local_writer_host.ts";

export class Process implements Disposable {
  readonly messages: LocalWriterMessage[] = [];
  readonly #host: ProcessHostHandle<LocalWriterRequest>;

  constructor(name: string) {
    this.#host = startProcessHost(
      name,
      localWriterHost,
      (message) => this.messages.push(message),
    );
  }

  send(request: LocalWriterRequest): void {
    this.#host.postMessage(request);
  }

  async seen<M extends LocalWriterMessage>(
    test: (message: LocalWriterMessage) => message is M,
    description: string,
  ): Promise<M> {
    await waitFor(
      () => this.messages.some((m) => test(m) || "failed" in m),
      description,
      { timeoutMs: 60_000 },
    );
    const failed = this.messages.find((m) => "failed" in m);
    if (failed !== undefined) throw new Error(JSON.stringify(failed));
    return this.messages.find(test)!;
  }

  async open(repoDir: string, type: string): Promise<void> {
    this.send({ kind: "open", repoDir, type });
    await this.seen((m) => "opened" in m, "opened");
  }

  async ended(id: string): Promise<string | undefined> {
    const message = await this.seen(
      (m): m is Extract<LocalWriterMessage, { ended: string }> =>
        "ended" in m && m.ended === id,
      `run ${id} ended`,
    );
    return message.error;
  }

  async paused(id: string): Promise<void> {
    await this.seen(
      (m): m is Extract<LocalWriterMessage, { paused: string }> =>
        "paused" in m && m.paused === id,
      `run ${id} paused`,
    );
  }

  written(
    id: string,
  ): Promise<Extract<LocalWriterMessage, { written: string }>> {
    return this.seen(
      (m): m is Extract<LocalWriterMessage, { written: string }> =>
        "written" in m && m.written === id,
      `write ${id}`,
    );
  }

  caughtUp(): number {
    return this.messages.filter((m) => "caughtUp" in m).length;
  }

  counts(id: string): number[] {
    return this.messages.flatMap((m) =>
      "stepped" in m && m.stepped === id ? [m.count] : []
    );
  }

  async close(): Promise<void> {
    this.send({ kind: "close" });
    await this.seen((m) => "closed" in m, "closed");
  }

  [Symbol.dispose](): void {
    this.#host.terminate();
  }
}

/** fails every append `refuses` picks, before it reaches the store */
export class AppendFault implements Disposable {
  readonly #original = SqliteCommitStore.prototype.append;
  failed = 0;
  error: () => Error = () => new Error("the disk is full");
  refuses: (commit: Commit) => boolean = () => false;

  constructor() {
    // deno-lint-ignore no-this-alias
    const fault = this;
    const original = this.#original;
    SqliteCommitStore.prototype.append = function (commit) {
      if (!fault.refuses(commit)) return original.call(this, commit);
      fault.failed++;
      return Promise.reject(fault.error());
    };
  }

  [Symbol.dispose](): void {
    SqliteCommitStore.prototype.append = this.#original;
  }
}

export const savesData = (commit: Commit) =>
  commit.ops.some((op) => "key" in op && op.key.toString().startsWith("data/"));

/** refuses every data commit of `modelId`, or of any behavior */
export function refuseData(fault: AppendFault, modelId = ""): void {
  fault.error = () => new CommitRejectedError("version-live", "taken");
  fault.refuses = (commit) =>
    savesData(commit) && commit.partition.toString().includes(modelId);
}

export function droppedWorkTest(
  name: string,
  fn: (
    repos: RowRepos,
    datastorePath: string,
    fault: AppendFault,
  ) => Promise<void>,
): void {
  Deno.test({
    name: `v3 dropped work: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      using fault = new AppendFault();
      await withV3RowRepos({}, async (repos, datastorePath) => {
        await closeV3Datastores();
        await withMockedEnv(
          { SWAMP_LOCK_TIMEOUT_MS: "20000" },
          () => fn(repos, datastorePath, fault),
        );
      });
    },
  });
}

export async function latestCount(
  process: Process,
  modelId: string,
  id: string,
): Promise<number | null> {
  const before = process.caughtUp();
  process.send({ kind: "catchUp" });
  await waitFor(() => process.caughtUp() > before, "caught up", {
    timeoutMs: 60_000,
  });
  process.send({ kind: "read", id, modelId, data: "d" });
  const message = await process.seen(
    (m): m is Extract<LocalWriterMessage, { read: string }> =>
      "read" in m && m.read === id,
    `read ${id}`,
  );
  return message.content === null ? null : JSON.parse(message.content).count;
}

/** the behavior both checkouts write, its definition shared by the datastore */
export async function seeded(process: Process): Promise<string> {
  process.send({
    kind: "write",
    id: "seed",
    model: "m",
    data: "d",
    lock: true,
  });
  return (await process.written("seed")).modelId;
}

export async function assertSavesInOrder(
  datastorePath: string,
): Promise<number> {
  const store = SqliteCommitStore.open(join(datastorePath, "commits.db"));
  try {
    const counts = new Map<number, number>();
    let latest = 0;
    for (const { commit } of await store.changesSince(0, 100_000)) {
      for (const op of commit.ops) {
        if (op.kind !== "put" || !("inline" in op.content)) continue;
        const key = op.key.toString();
        const raw = key.match(/\/d\/(\d+)\/raw$/);
        if (raw !== null) {
          const version = Number(raw[1]);
          const { count } = JSON.parse(atob(op.content.inline));
          assertEquals(
            count,
            (counts.get(latest) ?? 0) + 1,
            `version ${version} was not built on version ${latest}`,
          );
          counts.set(version, count);
        } else if (key.endsWith("/d/latest")) {
          const next = Number(atob(op.content.inline));
          assert(
            next >= latest || op.intent.kind === "data.delete",
            `a ${op.intent.kind} moved latest from ${latest} to ${next}`,
          );
          latest = next;
        }
      }
    }
    return counts.get(latest) ?? 0;
  } finally {
    await store.close();
  }
}

/** the files of data `d` of a behavior, by the path after its id */
export async function dataFilesOf(
  repoDir: string,
  modelId: string,
): Promise<string[]> {
  const files = new Set<string>();
  for await (
    const entry of walk(join(repoDir, ".swamp"), { includeDirs: false })
  ) {
    const parts = entry.path.split(SEPARATOR);
    const at = parts.indexOf(modelId);
    if (at >= 0 && parts[at + 1] === "d") {
      files.add(parts.slice(at + 2).join("/"));
    }
  }
  return [...files].sort();
}
