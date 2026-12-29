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
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import {
  ChunkIntegrityError,
  ChunkMissingError,
} from "../../domain/datastore_v3/chunk_store.ts";
import {
  definitionClaims,
  type DefinitionFile,
  type DefinitionFileChange,
  definitionsLeft,
  holdsNameAgainst,
  type TieredDefinition,
} from "../../domain/datastore_v3/definition_claims.ts";
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import type { Op } from "../../domain/datastore_v3/op.ts";
import {
  PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import { definitionNameLockKey, PartitionLocks } from "./partition_locks.ts";
import type {
  DefinitionOpRow,
  LogMark,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";
import { CommitStoreCorruptError } from "../../domain/datastore_v3/commit_store.ts";
import { getSwampLogger } from "../logging/logger.ts";
import type { OutboxEntry } from "../../domain/datastore_v3/commit_outbox.ts";
import type { SqliteReadModel } from "./sqlite_read_model.ts";

const UUID_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.yaml$/i;

const logger = getSwampLogger(["datastore", "v3", "names"]);

export type ContentReader = (
  blob: BlobRef,
  signal: AbortSignal,
) => Promise<Uint8Array>;

/**
 * a name a commit claims and another definition holds; whoever answers a caller
 * who may not read the holder leaves its id out
 */
export interface TakenName {
  readonly name: string;
  readonly holderId: string;
}

/**
 * a definition whose content neither the log nor this checkout's copy has, or,
 * with no `key`, a partition with a damaged commit this checkout never applied
 */
export interface UnknownName {
  readonly partition: string;
  readonly id?: string;
  readonly key?: string;
}

export interface DefinitionNames {
  /** every name the ops give a definition; none for a commit of anything else */
  namesIn(
    partition: PartitionKey,
    ops: readonly Op[],
    signal: AbortSignal,
    read?: ContentReader,
  ): Promise<readonly string[]>;
  /**
   * the name the commit claims that another live definition holds, in either
   * tier, judged at the head as the log stands now. The holder is brought into
   * this checkout's copy, so the caller's next lookup finds it
   */
  taken(
    partition: PartitionKey,
    ops: readonly Op[],
    signal: AbortSignal,
    read?: ContentReader,
  ): Promise<TakenName | undefined>;
  /** what would refuse an authored file that declares this, not yet committed */
  heldAgainst(
    file: Omit<DefinitionFile, "key">,
    signal: AbortSignal,
  ): Promise<TakenName | undefined>;
  /** every live definition in both tiers, for a report */
  all(signal: AbortSignal): Promise<{
    readonly definitions: readonly TieredDefinition[];
    readonly unknown: readonly UnknownName[];
  }>;
  /** brings what holds the name into this checkout's copy */
  catchUp(name: string, signal: AbortSignal): Promise<void>;
  /** the partitions were rebuilt in place, so nothing read of them stands */
  forget(): void;
  /**
   * one at a time per name across this process's handles on the datastore,
   * which share its writer lease; other processes are kept out by that lease
   */
  exclusively<T>(names: readonly string[], fn: () => Promise<T>): Promise<T>;
}

/** a file as the log holds it: its content names it only when it must be read */
interface HeldFile {
  readonly key: string;
  readonly partition: string;
  /** undefined while only its content says it */
  name?: string;
  readonly blob?: BlobRef;
}

interface KeptPartition {
  readonly seq: number;
  readonly files: ReadonlyMap<string, HeldFile>;
  /** the last commit the log cannot show: `files` is not to be believed */
  readonly damagedAt?: number;
}

interface Kept {
  readonly mark: LogMark;
  readonly partitions: Map<string, KeptPartition>;
}

const nameLocks = processRuntimeSlot(() => new PartitionLocks());

export function definitionNamesOf(options: {
  readonly datastorePath: string;
  readonly namespace: string;
  readonly commitStore: Pick<
    SqliteCommitStore,
    | "authoredDefinitionPartitions"
    | "baseDefinitionRecords"
    | "definitionHeads"
    | "definitionOpsAfter"
    | "definitionPartitionsAfter"
    | "logMark"
  >;
  readonly readModel: Pick<
    SqliteReadModel,
    | "appliedSeq"
    | "catchUp"
    | "catchUpPartition"
    | "isComplete"
    | "liveKeysUnder"
    | "recordBytes"
  >;
  readonly readContent: ContentReader;
  /** a team member's copy, whose partitions are replaced one at a time */
  readonly isCopy: boolean;
}): DefinitionNames {
  const { datastorePath, namespace, commitStore, readModel } = options;
  let kept: Kept | undefined;
  const warned = new Set<string>();

  const readPartitions = (
    heads: readonly {
      readonly partition: string;
      readonly seq: number;
      readonly compacted: number;
    }[],
    known: ReadonlyMap<string, KeptPartition>,
  ): Map<string, KeptPartition> => {
    const files = new Map<string, Map<string, HeldFile>>();
    const damaged = new Map<string, number>();
    const after: { partition: string; seq: number }[] = [];
    const whole: string[] = [];
    for (const { partition, seq, compacted } of heads) {
      const before = known.get(partition);
      if (before !== undefined && before.seq >= compacted && before.seq < seq) {
        files.set(partition, new Map(before.files));
        after.push({ partition, seq: before.seq });
        if (before.damagedAt !== undefined) {
          damaged.set(partition, before.damagedAt);
        }
      } else {
        files.set(partition, new Map());
        whole.push(partition);
        after.push({ partition, seq: compacted });
      }
    }
    if (whole.length > 0) {
      for (
        const row of commitStore.baseDefinitionRecords(namespace, whole)
      ) files.get(row.partition)!.set(row.key, heldFile(row));
    }
    for (const op of commitStore.definitionOpsAfter(namespace, after)) {
      if (hidesAFile(op)) damaged.set(op.partition, op.seq);
      if (op.key === null) continue;
      if (op.kind === "put") {
        files.get(op.partition)!.set(op.key, heldFile({ ...op, key: op.key }));
      } else if (op.kind === "tombstone") {
        files.get(op.partition)!.delete(op.key);
      }
    }
    return new Map(
      heads.map(({ partition, seq }) => [partition, {
        seq,
        files: files.get(partition)!,
        damagedAt: damaged.get(partition),
      }]),
    );
  };

  /** every auto-definition's files as the log stands now */
  const refresh = (): Map<string, KeptPartition> => {
    const mark = commitStore.logMark();
    const before = kept?.mark.generation === mark.generation ? kept : undefined;
    if (
      before !== undefined && !options.isCopy &&
      mark.point <= before.mark.cursor && mark.cursor >= before.mark.cursor
    ) {
      if (mark.cursor > before.mark.cursor) {
        const changed = commitStore.definitionPartitionsAfter(
          namespace,
          before.mark.cursor,
        );
        if (changed.length > 0) {
          for (
            const [partition, now] of readPartitions(
              commitStore.definitionHeads(namespace, changed),
              before.partitions,
            )
          ) before.partitions.set(partition, now);
        }
      }
      kept = { mark, partitions: before.partitions };
      return kept.partitions;
    }
    const known = before?.partitions ?? new Map<string, KeptPartition>();
    const heads = commitStore.definitionHeads(namespace);
    const read = readPartitions(
      heads.filter(({ partition, seq }) => known.get(partition)?.seq !== seq),
      known,
    );
    const partitions = new Map<string, KeptPartition>();
    for (const { partition } of heads) {
      partitions.set(partition, read.get(partition) ?? known.get(partition)!);
    }
    kept = { mark, partitions };
    return partitions;
  };

  const contentOf = async (
    blob: BlobRef,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> => {
    try {
      return await options.readContent(blob, signal);
    } catch (error) {
      // damage: no read will ever show what it declared
      if (
        error instanceof ChunkMissingError ||
        error instanceof ChunkIntegrityError
      ) return undefined;
      throw error;
    }
  };

  /** the copy's own file, when its bytes are the ones recorded */
  const copyOf = async (partition: PartitionKey, key: string) =>
    (await readModel.recordBytes(namespace, partition, key))?.bytes;

  /** a file no copy of which can be read here: it blocks only itself */
  const warnUnread = (partition: string, key?: string) => {
    const file = `${partition} ${key ?? ""}`;
    if (warned.has(file)) return;
    warned.add(file);
    if (key === undefined) {
      logger
        .warn`A commit to ${partition} is damaged, and this checkout never applied it, so a name it gave a behavior is not known and is not kept from other behaviors. Restore the datastore from a backup; 'swamp doctor datastores' lists every such behavior`;
      return;
    }
    logger
      .warn`The stored content of ${key} is missing or damaged, and this checkout has no copy of it, so the name it holds is not known and is not kept from other behaviors. Restore the datastore's content from a backup; 'swamp doctor datastores' lists every such behavior`;
  };

  /**
   * the definition files a partition holds at the head. What the log cannot
   * show, a commit's body or a file's content, this checkout's copy shows
   */
  const filesOf = async (
    partition: PartitionKey,
    signal: AbortSignal,
    unread: (partition: string, key?: string) => void = warnUnread,
  ): Promise<readonly DefinitionFile[]> => {
    const own = partition.toString();
    const heads = commitStore.definitionHeads(namespace, [own]);
    if (heads.length === 0) return [];
    const [{ compacted }] = heads;
    const rows = new Map<
      string,
      { readonly inline: string | null; readonly blob: string | null }
    >();
    for (const row of commitStore.baseDefinitionRecords(namespace, [own])) {
      rows.set(row.key, row);
    }
    let ops = commitStore.definitionOpsAfter(namespace, [{
      partition: own,
      seq: compacted,
    }]);
    const damagedAt = ops.findLast(hidesAFile)?.seq;
    const copied = new Set<string>();
    if (damagedAt !== undefined) {
      const applied = await readModel.appliedSeq(namespace, partition);
      for (
        const key of await readModel.liveKeysUnder(namespace, partition, "")
      ) copied.add(key);
      // applied before it was damaged, so the copy knows what it said; when it
      // was not, a name is held by either
      if (applied >= damagedAt) {
        rows.clear();
        ops = ops.filter(({ seq }) => seq > applied);
      } else unread(own);
    }
    for (const op of ops) {
      if (op.key === null) continue;
      if (op.kind === "put") {
        rows.set(op.key, op);
        copied.delete(op.key);
      } else if (op.kind === "tombstone") {
        rows.delete(op.key);
        copied.delete(op.key);
      }
    }
    for (const key of copied) {
      if (!rows.has(key)) rows.set(key, { inline: null, blob: null });
    }
    const files: DefinitionFile[] = [];
    for (const [key, row] of rows) {
      const facts = factsOf(partition, key);
      if (facts === undefined) continue;
      const bytes = row.inline !== null
        ? bytesOf(row.inline)
        : (row.blob !== null
          ? await contentOf(BlobRef.fromJSON(JSON.parse(row.blob)), signal)
          : undefined) ?? await copyOf(partition, key);
      if (bytes === undefined) {
        if (facts.name !== undefined) {
          files.push({ key, id: "", ...facts, name: facts.name });
        } else unread(own, key);
        continue;
      }
      const declared = declaredIn(bytes, facts);
      if (declared !== undefined) files.push({ key, ...declared });
    }
    return files;
  };

  const changesIn = async (
    partition: PartitionKey,
    ops: readonly Op[],
    signal: AbortSignal,
    read: ContentReader = options.readContent,
  ): Promise<readonly DefinitionFileChange[]> => {
    if (!holdsDefinitions(partition)) return [];
    const changes: DefinitionFileChange[] = [];
    for (const op of ops) {
      if (op.kind === "tombstone") {
        changes.push({ removed: op.key.toString() });
      }
      if (op.kind !== "put") continue;
      const key = op.key.toString();
      const facts = factsOf(partition, key);
      if (facts === undefined) continue;
      const declared = declaredIn(
        "inline" in op.content
          ? bytesOf(op.content.inline)
          : await read(op.content.blob, signal),
        facts,
      );
      changes.push(
        declared === undefined ? { removed: key } : {
          put: { key, ...declared },
          replacesKnown: typeof op.expect === "object",
        },
      );
    }
    return changes;
  };

  /** the first other definition that holds the claimed name, and its partition */
  const holderOf = async (
    claim: DefinitionFile,
    partition: PartitionKey,
    left: readonly DefinitionFile[],
    signal: AbortSignal,
  ): Promise<{ partition: string; id: string } | undefined> => {
    const own = partition.toString();
    const beside = left.find((held) => holdsNameAgainst(claim, held));
    if (beside !== undefined) return { partition: own, id: beside.id };
    const named = configPartitionOf(claim.name);
    if (named !== undefined && named.toString() !== own) {
      const held = (await filesOf(named, signal)).find((held) =>
        holdsNameAgainst(claim, held)
      );
      if (held !== undefined) {
        return { partition: named.toString(), id: held.id };
      }
    }
    for (const [other, { files, damagedAt }] of refresh()) {
      if (other === own) continue;
      const key = PartitionKey.parse(other);
      const id = key.identity;
      if (id.kind !== "definition") continue;
      if (damagedAt !== undefined) {
        const held = (await filesOf(key, signal)).some((held) =>
          holdsNameAgainst(claim, held)
        );
        if (held) return { partition: other, id: id.id };
        continue;
      }
      for (const file of files.values()) {
        let name = file.name;
        if (name === undefined && file.blob !== undefined) {
          const bytes = await contentOf(file.blob, signal);
          // only what the log said is kept: the copy's file may change
          if (bytes !== undefined) name = file.name = nameIn(bytes) ?? "";
          else {
            const copy = await copyOf(key, file.key);
            if (copy === undefined) warnUnread(other, file.key);
            else name = nameIn(copy);
          }
        }
        if (
          name === claim.name &&
          holdsNameAgainst(claim, {
            id: id.id,
            type: autoTypeOf(file.key),
            name: claim.name,
          })
        ) return { partition: other, id: id.id };
      }
    }
    return undefined;
  };

  const bring = async (partition: string, signal: AbortSignal) => {
    try {
      await readModel.catchUpPartition(
        namespace,
        PartitionKey.parse(partition),
        signal,
      );
      // a partition folded by a compaction loads the whole base, which leaves
      // the index incomplete until the feed past it is applied
      if (!readModel.isComplete()) await readModel.catchUp(signal);
    } catch (error) {
      // the refusal stands without it: the copy goes no further than the damage
      if (!(error instanceof CommitStoreCorruptError)) throw error;
      logger
        .debug`Could not bring ${partition}, which holds a name, into this checkout: ${error}`;
    }
  };

  return {
    async namesIn(partition, ops, signal, read) {
      const changes = await changesIn(partition, ops, signal, read);
      return [
        ...new Set(
          changes.flatMap((change) => "put" in change ? [change.put.name] : []),
        ),
      ];
    },
    async taken(partition, ops, signal, read) {
      const changes = await changesIn(partition, ops, signal, read);
      if (!changes.some((change) => "put" in change)) return undefined;
      const live = await filesOf(partition, signal);
      const claims = definitionClaims(live, changes);
      if (claims.length === 0) return undefined;
      const left = definitionsLeft(live, changes);
      for (const claim of claims) {
        const holder = await holderOf(claim, partition, left, signal);
        if (holder === undefined) continue;
        await bring(holder.partition, signal);
        return { name: claim.name, holderId: holder.id };
      }
      return undefined;
    },
    async heldAgainst(file, signal) {
      const own = configPartitionOf(file.name);
      if (own === undefined) return undefined;
      const holder = await holderOf({ ...file, key: "" }, own, [], signal);
      return holder && { name: file.name, holderId: holder.id };
    },
    async all(signal) {
      const found: TieredDefinition[] = [];
      const unknown: UnknownName[] = [];
      const read = async (
        partition: string,
        tier: TieredDefinition["tier"],
      ) => {
        const key = PartitionKey.parse(partition);
        const files = await filesOf(key, signal, (_partition, file) => {
          const { identity } = key;
          unknown.push({
            partition,
            ...(identity.kind === "definition" ? { id: identity.id } : {}),
            ...(file === undefined ? {} : { key: file }),
          });
        });
        for (const file of files) found.push({ ...file, tier });
      };
      for (const { partition } of commitStore.definitionHeads(namespace)) {
        await read(partition, "auto");
      }
      for (
        const partition of commitStore.authoredDefinitionPartitions(namespace)
      ) await read(partition, "authored");
      return { definitions: found, unknown };
    },
    async catchUp(name, signal) {
      const named = configPartitionOf(name)?.toString();
      if (
        named !== undefined &&
        commitStore.definitionHeads(namespace, [named]).length > 0
      ) await bring(named, signal);
      for (const [partition, { files, damagedAt }] of [...refresh()]) {
        const declares = damagedAt !== undefined ||
          [...files.values()].some((file) =>
            file.name === undefined || file.name === name
          );
        if (declares) await bring(partition, signal);
      }
    },
    forget() {
      kept = undefined;
    },
    exclusively: (names, fn) =>
      names.length === 0 ? fn() : nameLocks().hold(
        names.map((name) =>
          `${datastorePath}\u0000${definitionNameLockKey(namespace, name)}`
        ),
        fn,
      ),
  };
}

/** a body that reads as no commit, or an op that does not say which file */
function hidesAFile({ kind, key }: DefinitionOpRow): boolean {
  return kind === null ||
    (key === null && (kind === "put" || kind === "tombstone"));
}

/**
 * the id of the behavior a commit creates, in either tier. Moving a behavior a
 * run created into an authored file creates nothing: `exists` says so. Null when
 * its stored content cannot be read, so which behavior it creates is not known
 */
export async function behaviorCreatedBy(
  { base, commit }: Pick<OutboxEntry, "base" | "commit">,
  read: ((blob: BlobRef) => Promise<Uint8Array | undefined>) | undefined,
  exists: (partition: PartitionKey) => Promise<boolean>,
): Promise<string | null | undefined> {
  const { identity } = commit.partition;
  if (identity.kind === "definition") {
    return base.seq === 0 ? identity.id : undefined;
  }
  if (identity.kind !== "config" || identity.definitionKind !== "model") {
    return undefined;
  }
  for (const op of commit.ops) {
    if (op.kind !== "put" || op.intent.kind !== "definition.create") continue;
    let bytes: Uint8Array | undefined;
    if ("inline" in op.content) bytes = bytesOf(op.content.inline);
    else {
      try {
        bytes = await read?.(op.content.blob);
      } catch (error) {
        logger
          .debug`Could not read which behavior ${commit.partition.toString()} creates: ${error}`;
      }
      if (bytes === undefined) return null;
    }
    const id = textOf(parsedIn(bytes)?.id);
    if (id === undefined) continue;
    if (!await exists(partitionOf({ kind: "definition", id }))) return id;
  }
  return undefined;
}

function holdsDefinitions({ identity }: PartitionKey): boolean {
  return identity.kind === "definition" ||
    (identity.kind === "config" && identity.definitionKind === "model");
}

/** the names pending changes give their definitions, as far as their keys say */
export function namesInChanges(
  changes: readonly TypedChange[],
): readonly string[] {
  return [
    ...new Set(changes.flatMap((change) => {
      if (!("put" in change)) return [];
      const { identity } = change.partition;
      if (identity.kind === "config" && identity.definitionKind === "model") {
        return [identity.name];
      }
      if (identity.kind !== "definition") return [];
      const { key, content } = change.put;
      const name = nameOfFile(key.toString()) ??
        (content instanceof Uint8Array ? nameIn(content) : undefined);
      return name === undefined ? [] : [name];
    })),
  ];
}

/** none for a name no partition can carry, which no authored file has either */
function configPartitionOf(name: string): PartitionKey | undefined {
  try {
    return partitionOf({ kind: "config", definitionKind: "model", name });
  } catch {
    return undefined;
  }
}

interface FileFacts {
  readonly id?: string;
  readonly type: string;
  readonly name?: string;
}

/** what the partition and the key alone say of a definition's file */
function factsOf(
  { identity }: PartitionKey,
  key: string,
): FileFacts | undefined {
  if (!key.endsWith(".yaml")) return undefined;
  if (identity.kind === "definition") {
    return { id: identity.id, type: autoTypeOf(key), name: nameOfFile(key) };
  }
  if (identity.kind === "config" && identity.definitionKind === "model") {
    // config/models/<type>/<file>
    return { type: key.split("/").slice(2, -1).join("/"), name: identity.name };
  }
  return undefined;
}

function declaredIn(
  bytes: Uint8Array,
  facts: FileFacts,
): { id: string; type: string; name: string } | undefined {
  const parsed = parsedIn(bytes);
  const name = textOf(parsed?.name);
  const id = facts.id ?? textOf(parsed?.id);
  if (name === undefined || id === undefined) return undefined;
  return { id, type: textOf(parsed?.type) ?? facts.type, name };
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parsedIn(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const parsed = parseYaml(new TextDecoder().decode(bytes));
    return typeof parsed === "object" && parsed !== null
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function nameIn(bytes: Uint8Array): string | undefined {
  return textOf(parsedIn(bytes)?.name);
}

/** auto-definitions/<type>/<file> */
function autoTypeOf(key: string): string {
  return key.split("/").slice(1, -1).join("/");
}

function nameOfFile(key: string): string | undefined {
  const file = key.slice(key.lastIndexOf("/") + 1);
  return UUID_FILE.test(file) ? undefined : file.replace(/\.yaml$/, "");
}

function heldFile(row: {
  readonly partition: string;
  readonly key: string;
  readonly inline: string | null;
  readonly blob: string | null;
}): HeldFile {
  const { partition, key } = row;
  const name = nameOfFile(key) ??
    (row.inline !== null ? nameIn(bytesOf(row.inline)) ?? "" : undefined);
  return {
    key,
    partition,
    ...(name === undefined ? {} : { name }),
    ...(name === undefined && row.blob !== null
      ? { blob: BlobRef.fromJSON(JSON.parse(row.blob)) }
      : {}),
  };
}

function bytesOf(inline: string): Uint8Array {
  return Uint8Array.from(atob(inline), (c) => c.charCodeAt(0));
}
