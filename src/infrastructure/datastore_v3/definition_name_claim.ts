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

import { parse as parseYaml } from "@std/yaml";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { SWAMP_SUBDIRS } from "../persistence/paths.ts";
import { definitionNameLockKey, PartitionLocks } from "./partition_locks.ts";
import type { SqliteCommitStore } from "./sqlite_commit_store.ts";
import type { SqliteReadModel } from "./sqlite_read_model.ts";

const UUID_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.yaml$/i;

export interface DefinitionNames {
  /**
   * applies what other checkouts committed that can bear on the name; run ahead
   * of the commit section too, so the check inside it has little left to read
   */
  catchUp(name: string, signal: AbortSignal): Promise<void>;
  /** whether a live auto-definition outside `partition` holds the name */
  isTaken(
    name: string,
    partition: PartitionKey,
    signal: AbortSignal,
  ): Promise<boolean>;
  /**
   * one at a time per name across this process's handles on the datastore,
   * which share its writer lease; other processes are kept out by that lease
   */
  exclusively<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

/** what a partition's commits in (from, seq] name; "any" when unknown */
interface Scanned {
  readonly from: number;
  readonly seq: number;
  readonly names: ReadonlySet<string> | "any";
}

const nameLocks = new PartitionLocks();
const SCAN_PAGE = 100;

export function definitionNamesOf(
  datastorePath: string,
  namespace: string,
  commitStore: Pick<SqliteCommitStore, "definitionHeads" | "readPartition">,
  readModel: Pick<
    SqliteReadModel,
    | "appliedDefinitionSeqs"
    | "catchUpPartition"
    | "presentFilesUnder"
    | "recordBytes"
  >,
): DefinitionNames {
  const scanned = new Map<string, Scanned>();

  const scan = async (
    partition: string,
    applied: number,
    head: number,
  ): Promise<Scanned> => {
    const before = scanned.get(partition);
    const known = before !== undefined && before.from <= applied
      ? before
      : { from: applied, seq: applied, names: new Set<string>() };
    if (known.seq >= head || known.names === "any") return known;
    const names = new Set(known.names);
    let seq = known.seq;
    try {
      while (seq < head) {
        const page = await commitStore.readPartition(
          namespace,
          PartitionKey.parse(partition),
          seq + 1,
          SCAN_PAGE,
        );
        // a head with no commit to read is not one to judge from the log
        if (page.length === 0) {
          return { from: known.from, seq: head, names: "any" };
        }
        for (const { commit } of page) {
          seq = commit.seq;
          const named = namesIn(commit, applied);
          if (named === "any") {
            return { from: known.from, seq: head, names: "any" };
          }
          for (const name of named) names.add(name);
        }
      }
    } catch (error) {
      if (!(error instanceof CommitsCompactedError)) throw error;
      return { from: known.from, seq: head, names: "any" };
    }
    return { from: known.from, seq, names };
  };

  // the others are left for the next command's catch-up: each one applied costs
  // a write, and this process may have other work in flight
  const catchUp = async (name: string, signal: AbortSignal) => {
    const applied = await readModel.appliedDefinitionSeqs(namespace);
    for (const { partition, seq } of commitStore.definitionHeads(namespace)) {
      const have = applied.get(partition) ?? 0;
      if (have >= seq) {
        scanned.delete(partition);
        continue;
      }
      signal.throwIfAborted();
      const found = await scan(partition, have, seq);
      scanned.set(partition, found);
      if (found.names !== "any" && !found.names.has(name)) continue;
      await readModel.catchUpPartition(
        namespace,
        PartitionKey.parse(partition),
        signal,
      );
      scanned.delete(partition);
    }
  };

  return {
    catchUp,
    exclusively: (name, fn) =>
      nameLocks.hold(
        [`${datastorePath}\u0000${definitionNameLockKey(namespace, name)}`],
        fn,
      ),
    async isTaken(name, partition, signal) {
      await catchUp(name, signal);
      const own = partition.toString();
      for (
        const { key, owner } of await readModel.presentFilesUnder(
          namespace,
          SWAMP_SUBDIRS.autoDefinitions,
        )
      ) {
        if (owner === own) continue;
        const file = fileOf(key);
        if (file === `${name}.yaml`) return true;
        // stored under its id: only the content says the name
        if (!UUID_FILE.test(file)) continue;
        const stored = await readModel.recordBytes(
          namespace,
          PartitionKey.parse(owner),
          key,
        );
        if (stored !== undefined && declaredName(stored.bytes) === name) {
          return true;
        }
      }
      return false;
    },
  };
}

function fileOf(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

/** a file stored under its id names its definition only in its content */
function namesIn(
  commit: Pick<Commit, "ops">,
  applied: number,
): readonly string[] | "any" {
  const names: string[] = [];
  for (const op of commit.ops) {
    if (op.kind !== "put" && op.kind !== "tombstone") continue;
    const file = fileOf(op.key.toString());
    if (!UUID_FILE.test(file)) {
      names.push(file.replace(/\.yaml$/, ""));
      continue;
    }
    // what the copy holds of it may be the name asked for, so it is applied
    if (op.kind === "tombstone" || applied > 0) return "any";
    const name = "inline" in op.content
      ? declaredName(bytesOf(op.content.inline))
      : undefined;
    if (name === undefined) return "any";
    names.push(name);
  }
  return names;
}

function bytesOf(inline: string): Uint8Array {
  return Uint8Array.from(atob(inline), (c) => c.charCodeAt(0));
}

function declaredName(bytes: Uint8Array): string | undefined {
  try {
    const parsed = parseYaml(new TextDecoder().decode(bytes));
    const name = (parsed as { name?: unknown } | null)?.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/** the name a commit's auto-definition file declares, if it writes one */
export function autoDefinitionNameIn(
  commit: Pick<Commit, "ops">,
): string | undefined {
  for (const op of commit.ops) {
    if (op.kind !== "put" || op.intent.kind !== "auto-definition.save") {
      continue;
    }
    if ("inline" in op.content) {
      return declaredName(bytesOf(op.content.inline));
    }
    const file = fileOf(op.key.toString());
    return UUID_FILE.test(file) ? undefined : file.replace(/\.yaml$/, "");
  }
  return undefined;
}
