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

import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { z } from "zod";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { PROMOTION_ITEM_KINDS } from "../../domain/promotion/promotion_item.ts";
import {
  PromotionRecord,
  type PromotionRecordKey,
  promotionRecordKey,
  type PromotionRecordRead,
  type PromotionRecordRepository,
} from "../../domain/promotion/promotion_record.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { FileLock, type FileLockOptions } from "./file_lock.ts";
import { getSwampConfigDir } from "./paths.ts";

// a file of schema 1 is read without createPending
const SCHEMA_VERSION = 2;
// written while no record is pending, so an older Swamp can still read the file
const PLAIN_SCHEMA_VERSION = 1;
const FILE_NAME = "promotions.json";

// strict: a key this version does not know would be lost on the next write, so adding one needs a new schema version
const PromotionsFileSchema = z.strictObject({
  schemaVersion: z.union([
    z.literal(PLAIN_SCHEMA_VERSION),
    z.literal(SCHEMA_VERSION),
  ]),
  records: z.array(z.strictObject({
    workspace: z.string(),
    serverAddress: z.string(),
    repoId: z.string(),
    serverName: z.string(),
    sent: z.array(z.strictObject({
      kind: z.enum(PROMOTION_ITEM_KINDS),
      name: z.string(),
      digest: z.string(),
    })),
    pendingPauses: z.array(z.strictObject({
      workflow: z.string(),
      serverWorkflowId: z.string(),
    })),
    createPending: z.literal(true).optional(),
  })),
}).refine(
  ({ schemaVersion, records }) =>
    schemaVersion === SCHEMA_VERSION ||
    records.every(({ createPending }) => createPending === undefined),
);

export type PromotionRecordLockWait = Pick<
  FileLockOptions,
  "maxWaitMs" | "retryIntervalMs" | "maxBackoffMs"
>;

export class PromotionRecordFileRepository
  implements PromotionRecordRepository {
  constructor(
    private readonly configDir: string = getSwampConfigDir(),
    private readonly lockWait: PromotionRecordLockWait = {},
  ) {}

  async find(
    key: PromotionRecordKey,
    repoId: string,
  ): Promise<PromotionRecordRead> {
    const wanted = promotionRecordKey(key.workspace, key.serverAddress);
    const record = (await this.#load()).find((r) => r.isKeyedBy(wanted));
    return record?.readFor(repoId) ?? { kind: "absent" };
  }

  async update<T>(
    key: PromotionRecordKey,
    repoId: string,
    change: (record: PromotionRecord) => T,
  ): Promise<T> {
    const wanted = promotionRecordKey(key.workspace, key.serverAddress);
    return await this.#rewriting((records) => {
      const record = records.find((r) => r.isKeyedBy(wanted));
      if (!record) {
        throw new UserError(
          `Workspace "${wanted.workspace}" has no promotion record for ${wanted.serverAddress}.`,
          "promotion_record_missing",
        );
      }
      record.requireRepo(repoId);
      return { records, result: change(record) };
    });
  }

  async start(record: PromotionRecord): Promise<PromotionRecord | null> {
    return await this.#rewriting((records) => {
      const replaced = records.find((r) => r.isKeyedBy(record)) ?? null;
      if (replaced !== null) record.carryPendingPauses(replaced);
      return {
        records: [...records.filter((r) => !r.isKeyedBy(record)), record],
        result: replaced,
      };
    });
  }

  async abandon(
    started: PromotionRecord,
    replaced: PromotionRecord | null,
  ): Promise<boolean> {
    return await this.#rewriting((records) => {
      const stored = records.find((r) => r.isKeyedBy(started));
      if (stored === undefined || !stored.isUntouchedStart(started)) {
        return { records, result: false };
      }
      const others = records.filter((r) => !r.isKeyedBy(started));
      return {
        records: replaced === null ? others : [...others, replaced],
        result: true,
      };
    });
  }

  get #path(): string {
    return join(this.configDir, FILE_NAME);
  }

  async #load(): Promise<PromotionRecord[]> {
    const path = this.#path;
    const unreadable = (why: string) =>
      markErrorPaths(
        new UserError(
          `Swamp can't read its promotion records at ${path}: ${why}. Fix the file or move it aside; Swamp won't change it until then.`,
          "promotions_unreadable",
        ),
        [path],
      );
    let raw: string;
    try {
      raw = await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw unreadable("it can't be opened");
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw unreadable("it isn't valid JSON");
    }
    const version = (json as { schemaVersion?: unknown } | null)
      ?.schemaVersion;
    if (typeof version === "number" && version > SCHEMA_VERSION) {
      throw unreadable(
        `it was written by a newer version of Swamp (schema ${version})`,
      );
    }
    const parsed = PromotionsFileSchema.safeParse(json);
    if (!parsed.success) throw unreadable("its contents aren't as expected");
    const records: PromotionRecord[] = [];
    for (const data of parsed.data.records) {
      let record: PromotionRecord;
      try {
        record = PromotionRecord.fromData(data);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        throw unreadable("its contents aren't as expected");
      }
      if (records.some((r) => r.isKeyedBy(record))) {
        throw unreadable("it lists a workspace and server twice");
      }
      records.push(record);
    }
    return records;
  }

  async #rewriting<T>(
    change: (
      records: PromotionRecord[],
    ) => { records: PromotionRecord[]; result: T },
  ): Promise<T> {
    await ensureDir(this.configDir);
    const lock = new FileLock(this.configDir, {
      lockKey: `${FILE_NAME}.lock`,
      ...this.lockWait,
    });
    await lock.acquire();
    try {
      const { records, result } = change(await this.#load());
      await atomicWriteTextFile(
        this.#path,
        JSON.stringify(
          {
            schemaVersion: records.some(({ createPending }) => createPending)
              ? SCHEMA_VERSION
              : PLAIN_SCHEMA_VERSION,
            records: records.map((record) => record.toData()),
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
      return result;
    } finally {
      await lock.release();
    }
  }
}
