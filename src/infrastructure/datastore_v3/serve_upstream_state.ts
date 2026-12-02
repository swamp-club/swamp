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

/**
 * a file of its own beside the copy, so a solo checkout never opens it. A serve
 * head can exceed the copy's, as serve filters commits a caller cannot read; a
 * commit is built on the higher. Token only fingerprinted
 */

import { dirname } from "@std/path";
import { ensureDirSync } from "@std/fs";
import { DatabaseSync } from "node:sqlite";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { useWalJournal } from "./sqlite_wal.ts";
import type { ServeInitiatorMode } from "../../domain/datastore_v3/serve_upstream.ts";

export const SERVE_UPSTREAM_STATE_SCHEMA_NEWER_CODE =
  "datastore_v3_serve_state_schema_newer";

export const SERVE_COPY_REPLACED_CODE = "datastore_v3_serve_copy_replaced";

/**
 * a command recording its catch-up into a copy another command reset: what it
 * read went into the replaced copy, so recording it would leave the new copy
 * missing commits
 */
export class ServeCopyReplacedError extends UserError {
  constructor(readonly statePath: string) {
    super(
      `Another command rebuilt this checkout's copy of the datastore at ` +
        `serve while this command was reading it, after your access to it ` +
        `changed or its serve token did. Nothing this command read was ` +
        `kept. Run the command again.`,
      SERVE_COPY_REPLACED_CODE,
    );
    this.name = "ServeCopyReplacedError";
  }
}

const RESETTING_COPY = "";

export const SERVE_UPSTREAM_STATE_FILE = "serve_upstream.db";

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE feed (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     cursor INTEGER NOT NULL
   );
   CREATE TABLE serve_heads (
     namespace TEXT NOT NULL,
     partition TEXT NOT NULL,
     seq INTEGER NOT NULL,
     PRIMARY KEY (namespace, partition)
   );
   CREATE TABLE caller (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     fingerprint TEXT NOT NULL,
     resetting INTEGER NOT NULL DEFAULT 0
   );`,
  // the feed anchor (last commit of the last page applied), which serve must
  // still hold for the cursor to mean anything; a random copy id, so a
  // restarted copy is another view; and the log id serve served it
  `ALTER TABLE feed ADD COLUMN anchor_namespace TEXT;
   ALTER TABLE feed ADD COLUMN anchor_partition TEXT;
   ALTER TABLE feed ADD COLUMN anchor_seq INTEGER;
   ALTER TABLE feed ADD COLUMN anchor_txn_id TEXT;
   CREATE TABLE copy (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     copy_id TEXT NOT NULL,
     log_id TEXT
   );
   INSERT INTO copy (id, copy_id) VALUES (1, lower(hex(randomblob(16))));`,
  // compaction point of the loaded base, 0 if none: a partition compacted past
  // the copy's head reads on from its compacted seq only when this base covers
  // serve's point
  `ALTER TABLE copy ADD COLUMN base_point INTEGER NOT NULL DEFAULT 0;`,
  // the access fingerprint first seen after the copy was made or reset, the
  // last one sent, and when the copy was last reset because they differed
  // (epoch ms)
  `ALTER TABLE copy ADD COLUMN access_built TEXT;
   ALTER TABLE copy ADD COLUMN access_seen TEXT;
   ALTER TABLE copy ADD COLUMN access_reset_at INTEGER;`,
  // the last contact with serve and its clock against this one then, which
  // offline work judges a lease's expiry and corrects times by
  `CREATE TABLE contact (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     at TEXT NOT NULL,
     clock_offset_ms INTEGER
   );`,
  // whether serve checks run initiators, and this token's principal, which an
  // offline run names; no row: serve not heard from since the upgrade
  `CREATE TABLE IF NOT EXISTS initiator (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     mode TEXT NOT NULL,
     principal TEXT
   );`,
  // commits serve acknowledged to this checkout, which a repair never drops
  `CREATE TABLE IF NOT EXISTS acknowledged (
     namespace TEXT NOT NULL,
     partition TEXT NOT NULL,
     txn_id TEXT NOT NULL,
     landed_at INTEGER NOT NULL,
     PRIMARY KEY (namespace, partition, txn_id)
   );
   CREATE INDEX IF NOT EXISTS acknowledged_landed_at
     ON acknowledged (landed_at);
   CREATE TABLE IF NOT EXISTS repair (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     namespace TEXT NOT NULL,
     partition TEXT NOT NULL,
     from_seq INTEGER NOT NULL,
     serve_head INTEGER NOT NULL,
     since INTEGER NOT NULL,
     dropped INTEGER NOT NULL DEFAULT 0
   );
   ALTER TABLE copy ADD COLUMN repairs INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE copy ADD COLUMN acks_from INTEGER;
   UPDATE copy SET acks_from = CAST(unixepoch('subsec') * 1000 AS INTEGER)
     WHERE EXISTS (SELECT 1 FROM feed);`,
  // what a repair's dropped commits touched, so the read model repairs only
  // that; NULL, as an older swamp's note leaves it, rebuilds it whole
  `ALTER TABLE repair ADD COLUMN min_cursor INTEGER;
   ALTER TABLE repair ADD COLUMN scope TEXT;`,
];

/**
 * how long an acknowledgement is kept: a copy reads serve's feed on every
 * command, so a commit serve lost is met long before
 */
export const ACKNOWLEDGED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** a repair of one partition that dropped what serve's lineage lacks */
export interface ServeCopyRepair {
  readonly namespace: string;
  readonly partition: string;
  readonly fromSeq: number;
  readonly serveHead: number;
  /** files the read model wrote from this time (epoch ms) may be the dropped commits' */
  readonly since: number;
  /** the commits are dropped and the feed reset; the read model is not yet rebuilt */
  readonly dropped?: boolean;
  /** what the dropped commits touched; absent, the read model is rebuilt whole */
  readonly scope?: ServeRepairScope;
}

export interface ServeRepairScope {
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly minCursor: number;
}

export interface ServeFeedAnchor {
  readonly namespace: string;
  readonly partition: string;
  readonly seq: number;
  readonly txnId: string;
}

export interface ServeJoinPosition {
  readonly feedCursor: number;
  readonly anchor?: ServeFeedAnchor;
  readonly basePoint: number;
  readonly heads: readonly {
    readonly namespace: string;
    readonly partition: string;
    readonly seq: number;
  }[];
  readonly logId?: string;
}

export interface ServeCopyCaller {
  readonly fingerprint: string;
  readonly resetting: boolean;
}

export interface ServeCopyAccess {
  readonly built?: string;
  readonly seen?: string;
  readonly resetAt?: number;
}

/**
 * after a reset for access, another change only warns during this cooldown:
 * serve replicas whose access data disagree send two fingerprints in turn,
 * which must not reset the copy on every command
 */
export const ACCESS_RESET_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * a reset time in the future (the clock moved back) does not hold a reset off;
 * a serve too old to send a fingerprint counts as current
 */
export function accessResetDue(
  access: ServeCopyAccess,
  now: number,
): "current" | "reset" | "cooling" {
  if (
    access.built === undefined || access.seen === undefined ||
    access.built === access.seen
  ) {
    return "current";
  }
  const since = access.resetAt === undefined ? undefined : now - access.resetAt;
  return since !== undefined && since >= 0 &&
      since < ACCESS_RESET_COOLDOWN_MS
    ? "cooling"
    : "reset";
}

export const SERVE_UPSTREAM_STATE_SCHEMA_VERSION = MIGRATIONS.length;

export class ServeUpstreamState {
  readonly path: string;
  readonly #db: DatabaseSync;
  /**
   * the copy's id when opened: a reset by another handle changes it and this
   * handle's catch-up writes are then refused; opened during a reset there is
   * none, so every write is refused
   */
  #copyId: string;
  #closed = false;
  #acknowledgedPruned = false;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.#db = db;
    // A handle opened while another resets the copy may already hold files
    // that reset removes, or create ones it then removes: it records
    // nothing.
    this.#copyId = this.caller()?.resetting === true
      ? RESETTING_COPY
      : this.#currentCopyId();
  }

  #currentCopyId(): string {
    return (this.#db.prepare("SELECT copy_id FROM copy WHERE id = 1").get() as {
      copy_id: string;
    }).copy_id;
  }

  #assertSameCopy(): void {
    if (this.#currentCopyId() !== this.#copyId) {
      throw markErrorPaths(new ServeCopyReplacedError(this.path), [this.path]);
    }
  }

  static open(path: string): ServeUpstreamState {
    return new ServeUpstreamState(path, openStateDatabase(path));
  }

  feedCursor(): number {
    this.#assertOpen();
    const row = this.#db.prepare("SELECT cursor FROM feed WHERE id = 1")
      .get() as { cursor: number } | undefined;
    return row?.cursor ?? 0;
  }

  hasReadFeed(): boolean {
    this.#assertOpen();
    return this.#db.prepare("SELECT 1 FROM feed WHERE id = 1").get() !==
      undefined;
  }

  /**
   * never moves the cursor or anchor back, so two processes catching up one
   * checkout both land; with `basePoint`, a base loaded by another process
   * since moves nothing and answers false
   */
  advanceFeedCursor(
    cursor: number,
    anchor?: ServeFeedAnchor,
    basePoint?: number,
    repairs?: number,
  ): boolean {
    this.#assertOpen();
    assertSeqLike(cursor, "feed cursor");
    if (anchor !== undefined) assertSeqLike(anchor.seq, "anchor seq");
    let advanced = true;
    this.#transaction(() => {
      this.#assertSameCopy();
      // A page applied to a copy another process has since replaced with a
      // base, or repaired, is read from before the repair: the cursor stays.
      if (
        (basePoint !== undefined && this.basePoint() !== basePoint) ||
        (repairs !== undefined && this.repairs() !== repairs)
      ) {
        advanced = false;
        return;
      }
      this.#advance(cursor, anchor);
    });
    return advanced;
  }

  #advance(cursor: number, anchor: ServeFeedAnchor | undefined): void {
    this.#db.prepare(
      `INSERT INTO feed (id, cursor, anchor_namespace, anchor_partition,
         anchor_seq, anchor_txn_id) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         anchor_namespace = CASE
           WHEN excluded.cursor >= cursor AND excluded.anchor_seq IS NOT NULL
           THEN excluded.anchor_namespace ELSE anchor_namespace END,
         anchor_partition = CASE
           WHEN excluded.cursor >= cursor AND excluded.anchor_seq IS NOT NULL
           THEN excluded.anchor_partition ELSE anchor_partition END,
         anchor_seq = CASE
           WHEN excluded.cursor >= cursor AND excluded.anchor_seq IS NOT NULL
           THEN excluded.anchor_seq ELSE anchor_seq END,
         anchor_txn_id = CASE
           WHEN excluded.cursor >= cursor AND excluded.anchor_seq IS NOT NULL
           THEN excluded.anchor_txn_id ELSE anchor_txn_id END,
         cursor = MAX(cursor, excluded.cursor)`,
    ).run(
      cursor,
      anchor?.namespace ?? null,
      anchor?.partition ?? null,
      anchor?.seq ?? null,
      anchor?.txnId ?? null,
    );
  }

  feedAnchor(): ServeFeedAnchor | undefined {
    this.#assertOpen();
    const row = this.#db.prepare(
      `SELECT anchor_namespace, anchor_partition, anchor_seq, anchor_txn_id
       FROM feed WHERE id = 1`,
    ).get() as {
      anchor_namespace: string | null;
      anchor_partition: string | null;
      anchor_seq: number | null;
      anchor_txn_id: string | null;
    } | undefined;
    if (
      row === undefined || row.anchor_namespace === null ||
      row.anchor_partition === null || row.anchor_seq === null ||
      row.anchor_txn_id === null
    ) {
      return undefined;
    }
    return {
      namespace: row.anchor_namespace,
      partition: row.anchor_partition,
      seq: row.anchor_seq,
      txnId: row.anchor_txn_id,
    };
  }

  /**
   * one transaction: the feed reads on from exactly the point, the anchor is
   * forgotten (a compacted commit cannot be asked for), and each partition's
   * compacted seq is recorded as a head serve reported
   */
  recordBaseLoaded(
    point: number,
    heads: readonly {
      readonly namespace: string;
      readonly partition: string;
      readonly seq: number;
    }[],
  ): void {
    this.#assertOpen();
    assertSeqLike(point, "compaction point");
    for (const head of heads) assertSeqLike(head.seq, "serve head");
    this.#transaction(() => {
      this.#assertSameCopy();
      this.#db.prepare(
        `INSERT OR REPLACE INTO feed (id, cursor, anchor_namespace,
           anchor_partition, anchor_seq, anchor_txn_id)
         VALUES (1, ?, NULL, NULL, NULL, NULL)`,
      ).run(point);
      this.#db.prepare("UPDATE copy SET base_point = ? WHERE id = 1").run(
        point,
      );
      const upsert = this.#db.prepare(
        `INSERT INTO serve_heads (namespace, partition, seq) VALUES (?, ?, ?)
         ON CONFLICT (namespace, partition)
         DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      );
      for (const head of heads) {
        upsert.run(head.namespace, head.partition, head.seq);
      }
    });
  }

  /** where a join template's copy stands, for a member to install */
  joinPosition(): ServeJoinPosition {
    this.#assertOpen();
    const heads = (this.#db.prepare(
      "SELECT namespace, partition, seq FROM serve_heads ORDER BY namespace, partition",
    ).all() as { namespace: string; partition: string; seq: number }[]).map((
      row,
    ) => ({
      namespace: row.namespace,
      partition: row.partition,
      seq: row.seq,
    }));
    const anchor = this.feedAnchor();
    const logId = this.serveLogId();
    return {
      feedCursor: this.feedCursor(),
      ...(anchor === undefined ? {} : { anchor }),
      basePoint: this.basePoint(),
      heads,
      ...(logId === undefined ? {} : { logId }),
    };
  }

  /**
   * why a join snapshot at `position` cannot go into this copy, checked before
   * its commits replace anything: another log, or a copy replaced meanwhile
   */
  joinRefusal(position: ServeJoinPosition): string | undefined {
    this.#assertOpen();
    if (this.#currentCopyId() !== this.#copyId) {
      return "the copy was replaced while it joined";
    }
    const held = this.serveLogId();
    if (
      held !== undefined && position.logId !== undefined &&
      held !== position.logId
    ) {
      return `the join snapshot follows log ${position.logId}, the copy follows log ${held}`;
    }
    return undefined;
  }

  /**
   * one transaction: the copy now holds a join template's content, built under
   * `fingerprint`, the access serve judged this caller by; a copy following
   * another log is refused
   */
  recordJoinInstalled(position: ServeJoinPosition, fingerprint: string): void {
    this.#assertOpen();
    assertSeqLike(position.feedCursor, "feed cursor");
    assertSeqLike(position.basePoint, "compaction point");
    for (const head of position.heads) assertSeqLike(head.seq, "serve head");
    this.#transaction(() => {
      this.#assertSameCopy();
      const held = this.serveLogId();
      if (
        held !== undefined && position.logId !== undefined &&
        held !== position.logId
      ) {
        throw new Error(
          `A join snapshot of log ${position.logId} cannot go into a copy of log ${held}`,
        );
      }
      const anchor = position.anchor;
      this.#db.prepare(
        `INSERT OR REPLACE INTO feed (id, cursor, anchor_namespace,
           anchor_partition, anchor_seq, anchor_txn_id)
         VALUES (1, ?, ?, ?, ?, ?)`,
      ).run(
        position.feedCursor,
        anchor?.namespace ?? null,
        anchor?.partition ?? null,
        anchor?.seq ?? null,
        anchor?.txnId ?? null,
      );
      this.#db.prepare(
        `UPDATE copy SET base_point = ?, access_built = ?, access_seen = ?,
           log_id = COALESCE(log_id, ?) WHERE id = 1`,
      ).run(
        position.basePoint,
        fingerprint,
        fingerprint,
        position.logId ?? null,
      );
      this.#db.exec("DELETE FROM serve_heads");
      const insert = this.#db.prepare(
        "INSERT INTO serve_heads (namespace, partition, seq) VALUES (?, ?, ?)",
      );
      for (const head of position.heads) {
        insert.run(head.namespace, head.partition, head.seq);
      }
    });
  }

  repairs(): number {
    this.#assertOpen();
    return (this.#db.prepare("SELECT repairs FROM copy WHERE id = 1")
      .get() as { repairs: number } | undefined)?.repairs ?? 0;
  }

  /**
   * records a commit serve acknowledged to this checkout; ones older than the
   * retention are forgotten
   */
  recordAcknowledged(
    namespace: string,
    partition: string,
    txnId: string,
    at: number = Date.now(),
  ): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#db.prepare(
        `INSERT INTO acknowledged (namespace, partition, txn_id, landed_at)
         VALUES (?, ?, ?, ?) ON CONFLICT (namespace, partition, txn_id)
         DO UPDATE SET landed_at = MAX(landed_at, excluded.landed_at)`,
      ).run(namespace, partition, txnId, at);
      // once per open: a commit path never pays the prune
      if (!this.#acknowledgedPruned) {
        this.#acknowledgedPruned = true;
        this.#db.prepare("DELETE FROM acknowledged WHERE landed_at < ?").run(
          at - ACKNOWLEDGED_RETENTION_MS,
        );
      }
    });
  }

  acknowledged(namespace: string, partition: string): Set<string> {
    this.#assertOpen();
    const rows = this.#db.prepare(
      "SELECT txn_id FROM acknowledged WHERE namespace = ? AND partition = ?",
    ).all(namespace, partition) as { txn_id: string }[];
    return new Set(rows.map((row) => row.txn_id));
  }

  /**
   * since when this copy has kept acknowledgements; undefined when it always
   * has
   */
  acknowledgedFrom(): number | undefined {
    this.#assertOpen();
    return (this.#db.prepare("SELECT acks_from FROM copy WHERE id = 1")
      .get() as { acks_from: number | null } | undefined)?.acks_from ??
      undefined;
  }

  pendingRepair(): ServeCopyRepair | undefined {
    this.#assertOpen();
    const row = this.#db.prepare(
      `SELECT namespace, partition, from_seq, serve_head, since, dropped,
         min_cursor, scope
       FROM repair WHERE id = 1`,
    ).get() as {
      namespace: string;
      partition: string;
      from_seq: number;
      serve_head: number;
      since: number;
      dropped: number;
      min_cursor: number | null;
      scope: string | null;
    } | undefined;
    if (row === undefined) return undefined;
    const scope = repairScopeOf(row.min_cursor, row.scope);
    return {
      namespace: row.namespace,
      partition: row.partition,
      fromSeq: row.from_seq,
      serveHead: row.serve_head,
      since: row.since,
      ...(row.dropped !== 0 ? { dropped: true } : {}),
      ...(scope === undefined ? {} : { scope }),
    };
  }

  /**
   * noted before the copy drops anything, so a cut-short repair is finished by
   * the next catch-up; a catch-up that read before it no longer moves the
   * cursor
   */
  beginRepair(repair: ServeCopyRepair): void {
    this.#assertOpen();
    assertSeqLike(repair.fromSeq, "repair seq");
    assertSeqLike(repair.serveHead, "serve head");
    this.#transaction(() => {
      this.#assertSameCopy();
      this.#db.prepare(
        `INSERT OR REPLACE INTO repair (id, namespace, partition, from_seq,
           serve_head, since, dropped, min_cursor, scope)
         VALUES (1, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        repair.namespace,
        repair.partition,
        repair.fromSeq,
        repair.serveHead,
        repair.since,
        repair.scope?.minCursor ?? null,
        repair.scope === undefined ? null : JSON.stringify({
          keys: repair.scope.keys,
          names: repair.scope.names,
        }),
      );
      this.#db.exec("UPDATE copy SET repairs = repairs + 1 WHERE id = 1");
    });
  }

  /** one transaction */
  resetFeedForRepair(): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#assertSameCopy();
      const repair = this.pendingRepair();
      if (repair === undefined || repair.dropped === true) return;
      this.#db.exec(
        `UPDATE feed SET cursor = (SELECT base_point FROM copy WHERE id = 1),
           anchor_namespace = NULL, anchor_partition = NULL,
           anchor_seq = NULL, anchor_txn_id = NULL WHERE id = 1;
         UPDATE copy SET repairs = repairs + 1 WHERE id = 1;
         UPDATE repair SET dropped = 1 WHERE id = 1;`,
      );
      this.#db.prepare(
        `INSERT INTO serve_heads (namespace, partition, seq) VALUES (?, ?, ?)
         ON CONFLICT (namespace, partition) DO UPDATE SET seq = excluded.seq`,
      ).run(repair.namespace, repair.partition, repair.serveHead);
    });
  }

  finishRepair(): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#db.exec("DELETE FROM repair WHERE id = 1");
    });
  }

  basePoint(): number {
    this.#assertOpen();
    return (this.#db.prepare("SELECT base_point FROM copy WHERE id = 1")
      .get() as { base_point: number } | undefined)?.base_point ?? 0;
  }

  serveHead(namespace: string, partition: string): number {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT seq FROM serve_heads WHERE namespace = ? AND partition = ?",
    ).get(namespace, partition) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  recordServeHead(namespace: string, partition: string, seq: number): void {
    this.#assertOpen();
    assertSeqLike(seq, "serve head");
    this.#transaction(() => {
      this.#assertSameCopy();
      this.#db.prepare(
        `INSERT INTO serve_heads (namespace, partition, seq) VALUES (?, ?, ?)
         ON CONFLICT (namespace, partition)
         DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      ).run(namespace, partition, seq);
    });
  }

  lastContact():
    | { readonly at: string; readonly clockOffsetMs?: number }
    | undefined {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT at, clock_offset_ms FROM contact WHERE id = 1",
    ).get() as { at: string; clock_offset_ms: number | null } | undefined;
    if (row === undefined) return undefined;
    return {
      at: row.at,
      ...(row.clock_offset_ms !== null
        ? { clockOffsetMs: row.clock_offset_ms }
        : {}),
    };
  }

  recordContact(at: Date, clockOffsetMs: number | undefined): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#db.prepare(
        `INSERT INTO contact (id, at, clock_offset_ms) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET at = excluded.at,
           clock_offset_ms = COALESCE(excluded.clock_offset_ms, clock_offset_ms)`,
      ).run(
        at.toISOString(),
        clockOffsetMs === undefined ? null : Math.round(clockOffsetMs),
      );
    });
  }

  initiator(): ServeInitiatorMode | undefined {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT mode, principal FROM initiator WHERE id = 1",
    ).get() as { mode: string; principal: string | null } | undefined;
    if (row === undefined) return undefined;
    return row.mode === "checked" && row.principal !== null
      ? { kind: "checked", principal: row.principal }
      : { kind: "not-checked" };
  }

  /** written only when it changes, so a command's catch-up costs no write */
  recordInitiator(mode: ServeInitiatorMode): void {
    this.#assertOpen();
    const principal = mode.kind === "checked" ? mode.principal : null;
    const known = this.initiator();
    if (
      known?.kind === mode.kind &&
      (known.kind === "checked" ? known.principal : null) === principal
    ) {
      return;
    }
    this.#transaction(() => {
      this.#db.prepare(
        `INSERT INTO initiator (id, mode, principal) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET mode = excluded.mode,
           principal = excluded.principal`,
      ).run(mode.kind, principal);
    });
  }

  copyId(): string {
    this.#assertOpen();
    return (this.#db.prepare("SELECT copy_id FROM copy WHERE id = 1").get() as {
      copy_id: string;
    }).copy_id;
  }

  serveLogId(): string | undefined {
    this.#assertOpen();
    const row = this.#db.prepare("SELECT log_id FROM copy WHERE id = 1")
      .get() as { log_id: string | null } | undefined;
    return row?.log_id ?? undefined;
  }

  /**
   * Records `logId` as the log the copy follows unless one is recorded
   * already, and returns the one recorded: two processes recording at once
   * agree on the first.
   */
  recordServeLogId(logId: string): string {
    this.#assertOpen();
    this.#transaction(() => {
      this.#assertSameCopy();
      this.#db.prepare(
        "UPDATE copy SET log_id = ? WHERE id = 1 AND log_id IS NULL",
      ).run(logId);
    });
    return this.serveLogId()!;
  }

  caller(): ServeCopyCaller | undefined {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT fingerprint, resetting FROM caller WHERE id = 1",
    ).get() as { fingerprint: string; resetting: number } | undefined;
    return row === undefined
      ? undefined
      : { fingerprint: row.fingerprint, resetting: row.resetting !== 0 };
  }

  /**
   * Records `fingerprint` as the copy's caller unless one is recorded
   * already, and returns the one recorded: two processes stamping a new
   * copy at once agree on the first.
   */
  stampCaller(fingerprint: string): ServeCopyCaller {
    this.#assertOpen();
    this.#db.prepare(
      "INSERT OR IGNORE INTO caller (id, fingerprint, resetting) VALUES (1, ?, 0)",
    ).run(fingerprint);
    return this.caller()!;
  }

  /**
   * the copy keeps its records for a new token of the same principal; a reset
   * under way is left to finish
   */
  restampCaller(fingerprint: string): void {
    this.#assertOpen();
    this.#db.prepare(
      "UPDATE caller SET fingerprint = ? WHERE id = 1 AND resetting = 0",
    ).run(fingerprint);
  }

  /** the principal serve last said this checkout's token acts as */
  checkedPrincipal(): string | undefined {
    const mode = this.initiator();
    return mode?.kind === "checked" ? mode.principal : undefined;
  }

  access(): ServeCopyAccess {
    this.#assertOpen();
    const row = this.#db.prepare(
      "SELECT access_built, access_seen, access_reset_at FROM copy WHERE id = 1",
    ).get() as {
      access_built: string | null;
      access_seen: string | null;
      access_reset_at: number | null;
    } | undefined;
    return {
      ...(row?.access_built != null ? { built: row.access_built } : {}),
      ...(row?.access_seen != null ? { seen: row.access_seen } : {}),
      ...(row?.access_reset_at != null ? { resetAt: row.access_reset_at } : {}),
    };
  }

  /**
   * the first fingerprint a copy sees is the one it was built under; a
   * different one sticks until reset, so a later reply under the built access,
   * as disagreeing replicas send, does not make it current
   */
  recordAccessSeen(fingerprint: string): ServeCopyAccess {
    this.#assertOpen();
    this.#transaction(() => {
      this.#assertSameCopy();
      // A copy that read the feed before any access was recorded (one made
      // by an older swamp, or through a serve too old to send it) was built
      // under access nobody knows: it is recorded as none, so the access
      // serve sends differs and the copy is rebuilt once.
      this.#db.prepare(
        `UPDATE copy SET
           access_seen = CASE
             WHEN access_seen IS NULL OR access_seen = access_built THEN ?
             ELSE access_seen END,
           access_built = COALESCE(
             access_built,
             CASE WHEN EXISTS (SELECT 1 FROM feed) THEN '' ELSE ? END
           ) WHERE id = 1`,
      ).run(fingerprint, fingerprint);
    });
    return this.access();
  }

  /**
   * forgets state describing the old view of serve and gives the copy a new id
   * so the projection is rebuilt; marks the reset unfinished so a cut-short
   * reset runs again. The fingerprint stays the old caller's
   */
  beginCallerReset(): void {
    this.#assertOpen();
    this.#transaction(() => {
      this.#db.exec(
        "DELETE FROM feed; DELETE FROM serve_heads; DELETE FROM repair; " +
          "UPDATE copy SET log_id = NULL, base_point = 0, " +
          "copy_id = lower(hex(randomblob(16))), " +
          "access_built = NULL, access_seen = NULL;",
      );
      this.#db.prepare(
        `INSERT INTO caller (id, fingerprint, resetting) VALUES (1, '', 1)
         ON CONFLICT (id) DO UPDATE SET resetting = 1`,
      ).run();
    });
    this.#copyId = this.#currentCopyId();
  }

  finishCallerReset(fingerprint: string, accessResetAt?: number): void {
    this.#assertOpen();
    this.#transaction(() => {
      // another token may stand for another principal; an access reset keeps
      // the token, and a cut-short reset still holds the old fingerprint here
      const stored = this.#db.prepare(
        "SELECT fingerprint FROM caller WHERE id = 1",
      ).get() as { fingerprint: string } | undefined;
      if (stored?.fingerprint !== fingerprint) {
        this.#db.exec("DELETE FROM initiator");
      }
      this.#db.prepare(
        `INSERT INTO caller (id, fingerprint, resetting) VALUES (1, ?, 0)
         ON CONFLICT (id) DO UPDATE SET fingerprint = excluded.fingerprint,
           resetting = 0`,
      ).run(fingerprint);
      if (accessResetAt !== undefined) {
        this.#db.prepare("UPDATE copy SET access_reset_at = ? WHERE id = 1")
          .run(accessResetAt);
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #transaction(body: () => void): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      body();
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Nothing open to roll back.
      }
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw markErrorPaths(
        new Error(`The team mode state file at ${this.path} is closed`),
        [this.path],
      );
    }
  }
}

function assertSeqLike(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`A ${what} must be a non-negative integer: ${value}`);
  }
}

function openStateDatabase(path: string): DatabaseSync {
  ensureDirSync(dirname(path));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    useWalJournal(db);
    db.exec("PRAGMA synchronous=FULL");
    migrate(db, path);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: DatabaseSync, path: string): void {
  const read = () =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
  const check = (version: number) => {
    if (version > SERVE_UPSTREAM_STATE_SCHEMA_VERSION) {
      throw markErrorPaths(
        new UserError(
          `The team mode state file at ${path} is at schema version ${version}, ` +
            `newer than this swamp's ${SERVE_UPSTREAM_STATE_SCHEMA_VERSION}: ` +
            `upgrade swamp.`,
          SERVE_UPSTREAM_STATE_SCHEMA_NEWER_CODE,
        ),
        [path],
      );
    }
  };
  check(read());
  if (read() === SERVE_UPSTREAM_STATE_SCHEMA_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = read();
    check(version);
    for (
      let next = version;
      next < SERVE_UPSTREAM_STATE_SCHEMA_VERSION;
      next++
    ) {
      db.exec(MIGRATIONS[next]);
    }
    db.exec(`PRAGMA user_version=${SERVE_UPSTREAM_STATE_SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Nothing open to roll back.
    }
    throw error;
  }
}

// a scope that does not read back whole is none: the repair rebuilds in full
function repairScopeOf(
  minCursor: number | null,
  text: string | null,
): ServeRepairScope | undefined {
  if (minCursor === null || text === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { keys, names } = (parsed ?? {}) as {
    keys?: unknown;
    names?: unknown;
  };
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  if (!strings(keys) || !strings(names)) return undefined;
  return { keys, names, minCursor };
}
