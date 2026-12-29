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
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { isNamedWithinType } from "../../domain/models/control_plane_types.ts";
import { SWAMP_SUBDIRS } from "../persistence/paths.ts";
import { definitionNameLockKey, PartitionLocks } from "./partition_locks.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import type {
  DefinitionOpRow,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";
import type { SqliteReadModel } from "./sqlite_read_model.ts";

const UUID_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.yaml$/i;

export interface DefinitionNames {
  /**
   * applies what other checkouts committed that can bear on the name; run ahead
   * of the commit section too, so the check inside it has little left to read
   */
  catchUp(name: string, signal: AbortSignal): Promise<void>;
  /**
   * whether a live auto-definition outside `partition` holds the name against a
   * create of the file `key`: one of any type, or of its own type where names
   * are kept within the type
   */
  isTaken(
    name: string,
    partition: PartitionKey,
    key: string,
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

const nameLocks = processRuntimeSlot(() => new PartitionLocks());

export function definitionNamesOf(
  datastorePath: string,
  namespace: string,
  commitStore: Pick<
    SqliteCommitStore,
    "baseDefinitionRecords" | "definitionHeads" | "definitionOpsAfter"
  >,
  readModel: Pick<
    SqliteReadModel,
    | "appliedDefinitionSeqs"
    | "catchUp"
    | "catchUpPartition"
    | "isComplete"
    | "presentFilesUnder"
    | "recordBytes"
  >,
): DefinitionNames {
  const scanned = new Map<string, Scanned>();

  // the others are left for the next command's catch-up: each one applied costs
  // a write, and this process may have other work in flight
  const catchUp = async (name: string, signal: AbortSignal) => {
    const applied = await readModel.appliedDefinitionSeqs(namespace);
    const behind = new Map<string, Scanned>();
    const unread = new Map<string, Scanned>();
    for (const { partition, seq } of commitStore.definitionHeads(namespace)) {
      const have = applied.get(partition) ?? 0;
      const before = scanned.get(partition);
      if (have >= seq) {
        scanned.delete(partition);
        continue;
      }
      const known = before !== undefined && before.from <= have
        ? before
        : { from: have, seq: have, names: new Set<string>() };
      behind.set(partition, known);
      if (known.seq < seq) unread.set(partition, known);
    }
    if (unread.size > 0) {
      const read = namesByPartition(
        commitStore.definitionOpsAfter(
          namespace,
          [...unread].map(([partition, { seq }]) => ({ partition, seq })),
        ),
        unread,
      );
      for (const [partition, known] of unread) {
        // no commit to read where the head says there is one: not judged here
        const found = read.get(partition) ??
          { from: known.from, seq: known.seq, names: "any" as const };
        behind.set(partition, found);
        scanned.set(partition, found);
      }
    }
    for (const [partition, { names }] of behind) {
      if (names !== "any" && !names.has(name)) continue;
      signal.throwIfAborted();
      await readModel.catchUpPartition(
        namespace,
        PartitionKey.parse(partition),
        signal,
      );
      scanned.delete(partition);
      // the base just loaded holds every other folded partition too
      if (!readModel.isComplete()) break;
    }
    // a partition folded by a compaction loads the whole base, which leaves the
    // index incomplete until the feed past it is applied; an incomplete index
    // cannot show a name is free, and serve answers no reads from one
    if (!readModel.isComplete()) await readModel.catchUp(signal);
  };

  return {
    catchUp,
    exclusively: (name, fn) =>
      nameLocks().hold(
        [`${datastorePath}\u0000${definitionNameLockKey(namespace, name)}`],
        fn,
      ),
    async isTaken(name, partition, key, signal) {
      await catchUp(name, signal);
      const own = partition.toString();
      const typeDir = directoryOf(key);
      const keptById: { readonly key: string; readonly owner: string }[] = [];
      const withinType = isNamedWithinType(
        typeDir.slice(SWAMP_SUBDIRS.autoDefinitions.length + 1),
      );
      for (
        const { key: held, owner } of await readModel.presentFilesUnder(
          namespace,
          SWAMP_SUBDIRS.autoDefinitions,
        )
      ) {
        if (owner === own) continue;
        if (withinType && directoryOf(held) !== typeDir) continue;
        const file = fileOf(held);
        if (file === `${name}.yaml`) return true;
        if (UUID_FILE.test(file)) keptById.push({ key: held, owner });
      }
      if (keptById.length === 0) return false;
      // stored under its id: only the content says the name. Opening each file
      // would hold the writer lease for as long as there are such definitions
      const contents = committedContents(commitStore, namespace, keptById);
      for (const { key: held, owner } of keptById) {
        const content = contents.get(owner)?.get(held);
        const bytes = content !== undefined ? bytesOf(content) : (
          await readModel.recordBytes(
            namespace,
            PartitionKey.parse(owner),
            held,
          )
        )?.bytes;
        if (bytes !== undefined && declaredName(bytes) === name) return true;
      }
      return false;
    },
  };
}

/**
 * the newest content committed for each file of these definitions, from one
 * read of the log and one of the base; none for a file whose newest content
 * is chunked, or whose partition has a commit that does not read as one or an
 * op that names no file
 */
function committedContents(
  commitStore: Pick<
    SqliteCommitStore,
    "baseDefinitionRecords" | "definitionOpsAfter"
  >,
  namespace: string,
  files: readonly { readonly owner: string }[],
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const contents = new Map(
    files.map(({ owner }) => [owner, new Map<string, string>()]),
  );
  const set = (partition: string, key: string, inline: string | null) => {
    if (inline === null) contents.get(partition)?.delete(key);
    else contents.get(partition)?.set(key, inline);
  };
  for (
    const { partition, key, inline } of commitStore.baseDefinitionRecords(
      namespace,
    )
  ) set(partition, key, inline);
  const unread = new Set<string>();
  for (
    const op of commitStore.definitionOpsAfter(
      namespace,
      [...contents.keys()].map((partition) => ({ partition, seq: 0 })),
    )
  ) {
    if (op.kind === null || op.key === null) unread.add(op.partition);
    else set(op.partition, op.key, op.inline);
  }
  for (const partition of unread) contents.delete(partition);
  return contents;
}

function directoryOf(key: string): string {
  return key.slice(0, key.lastIndexOf("/"));
}

function fileOf(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

/** the names each partition's commits past what is known of it declare */
function namesByPartition(
  ops: readonly DefinitionOpRow[],
  known: ReadonlyMap<string, Scanned>,
): ReadonlyMap<string, Scanned> {
  const found = new Map<
    string,
    { from: number; seq: number; names: Set<string> | "any" }
  >();
  for (const op of ops) {
    let at = found.get(op.partition);
    if (at === undefined) {
      const before = known.get(op.partition)!;
      at = {
        from: before.from,
        seq: before.seq,
        names: before.names === "any" ? "any" : new Set(before.names),
      };
      found.set(op.partition, at);
    }
    // a gap is history compacted away
    if (op.seq > at.seq + 1) at.names = "any";
    at.seq = op.seq;
    if (at.names === "any") continue;
    const name = nameOf(op, at.from);
    if (name === "any") at.names = "any";
    else if (name !== undefined) at.names.add(name);
  }
  return found;
}

/** a file stored under its id names its definition only in its content */
function nameOf(
  op: DefinitionOpRow,
  applied: number,
): string | "any" | undefined {
  // a body that does not read as a commit's
  if (op.kind === null) return "any";
  if (op.kind !== "put" && op.kind !== "tombstone") return undefined;
  if (op.key === null) return "any";
  const file = fileOf(op.key);
  if (!UUID_FILE.test(file)) return file.replace(/\.yaml$/, "");
  // what the copy holds of it may be the name asked for, so it is applied
  if (op.kind === "tombstone" || applied > 0 || op.inline === null) {
    return "any";
  }
  return declaredName(bytesOf(op.inline)) ?? "any";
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

/** the auto-definition file a commit writes, if any, and the name it declares */
export function autoDefinitionIn(
  commit: Pick<Commit, "ops">,
): { readonly name: string; readonly key: string } | undefined {
  for (const op of commit.ops) {
    if (op.kind !== "put" || op.intent.kind !== "auto-definition.save") {
      continue;
    }
    const key = op.key.toString();
    const file = fileOf(key);
    const name = "inline" in op.content
      ? declaredName(bytesOf(op.content.inline))
      : UUID_FILE.test(file)
      ? undefined
      : file.replace(/\.yaml$/, "");
    return name === undefined ? undefined : { name, key };
  }
  return undefined;
}
