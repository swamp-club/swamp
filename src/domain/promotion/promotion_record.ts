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

import { normalizeServerUrl } from "../auth/server_url.ts";
import { UserError } from "../errors.ts";
import { parseWorkspaceName } from "../workspace/workspace_name.ts";
import { ItemDigest } from "./item_digest.ts";
import type { DigestsByKey } from "./promotion_diff.ts";
import {
  PROMOTION_ITEM_KINDS,
  promotionItemKey,
  type PromotionItemKind,
} from "./promotion_item.ts";

export interface PromotionRecordKey {
  readonly workspace: string;
  readonly serverAddress: string;
}

export interface SentItem {
  readonly kind: PromotionItemKind;
  readonly name: string;
}

export interface PendingPause {
  readonly workflow: string;
  readonly serverWorkflowId: string;
}

export interface PromotionRecordStart extends PromotionRecordKey {
  readonly repoId: string;
  /** the workspace's name on the server */
  readonly serverName: string;
  /** started for a create the server has not yet confirmed */
  readonly createPending?: boolean;
}

export interface PromotionRecordData extends PromotionRecordStart {
  readonly sent: readonly (SentItem & { readonly digest: string })[];
  readonly pendingPauses: readonly PendingPause[];
}

export type PromotionRecordRead =
  | { readonly kind: "absent" }
  /** made for another repo that had the workspace's name */
  | { readonly kind: "other_repo" }
  | { readonly kind: "found"; readonly record: PromotionRecord };

function requireText(what: string, value: string): string {
  if (value.trim() === "") {
    throw new UserError(`The ${what} of a promotion record cannot be empty.`);
  }
  return value;
}

/** the key every lookup uses, so ws and http forms, host case and a trailing slash name one record */
export function promotionRecordKey(
  workspace: string,
  serverAddress: string,
): PromotionRecordKey {
  let address: string;
  try {
    address = normalizeServerUrl(serverAddress);
  } catch {
    // the address may hold a credential, so it is not repeated
    throw new UserError(
      "A promotion's server address must be http://, https://, ws:// or wss:// followed by a host.",
    );
  }
  return { workspace: parseWorkspaceName(workspace), serverAddress: address };
}

export class PromotionRecord {
  private readonly sentItems = new Map<
    string,
    SentItem & { readonly digest: ItemDigest }
  >();
  private readonly pauses = new Map<string, PendingPause>();
  #createPending: boolean;

  private constructor(
    readonly workspace: string,
    readonly serverAddress: string,
    readonly repoId: string,
    readonly serverName: string,
    createPending: boolean,
  ) {
    this.#createPending = createPending;
  }

  static start(fields: PromotionRecordStart): PromotionRecord {
    const key = promotionRecordKey(fields.workspace, fields.serverAddress);
    return new PromotionRecord(
      key.workspace,
      key.serverAddress,
      requireText("repoId", fields.repoId),
      parseWorkspaceName(fields.serverName),
      fields.createPending === true,
    );
  }

  static fromData(data: PromotionRecordData): PromotionRecord {
    const record = PromotionRecord.start(data);
    for (const { kind, name, digest } of data.sent) {
      record.setSent({ kind, name }, ItemDigest.parse(digest));
    }
    for (const pause of data.pendingPauses) record.addPendingPause(pause);
    if (
      record.sentItems.size !== data.sent.length ||
      record.pauses.size !== data.pendingPauses.length
    ) {
      throw new UserError(
        "A promotion record lists an item or a pending pause twice.",
      );
    }
    return record;
  }

  /** a workspace of this name on the server may be another's until its create is confirmed */
  get createPending(): boolean {
    return this.#createPending;
  }

  confirmCreate(): void {
    this.#createPending = false;
  }

  isKeyedBy(key: PromotionRecordKey): boolean {
    return this.workspace === key.workspace &&
      this.serverAddress === key.serverAddress;
  }

  readFor(repoId: string): PromotionRecordRead {
    return this.repoId === repoId
      ? { kind: "found", record: this }
      : { kind: "other_repo" };
  }

  requireRepo(repoId: string): void {
    if (this.repoId === repoId) return;
    throw new UserError(
      `The promotion record of workspace "${this.workspace}" on ${this.serverAddress} was made for another repository of that name, so it is not used.`,
      "promotion_record_other_repo",
    );
  }

  get sent(): DigestsByKey {
    return new Map(
      [...this.sentItems].map(([key, { digest }]) => [key, digest]),
    );
  }

  setSent({ kind, name }: SentItem, digest: ItemDigest): void {
    if (!PROMOTION_ITEM_KINDS.includes(kind)) {
      throw new UserError(`A promotion record has no item kind "${kind}".`);
    }
    requireText(`${kind} name`, name);
    this.sentItems.set(promotionItemKey(kind, name), { kind, name, digest });
  }

  dropSent({ kind, name }: SentItem): boolean {
    return this.sentItems.delete(promotionItemKey(kind, name));
  }

  get pendingPauses(): PendingPause[] {
    return [...this.pauses.values()];
  }

  /** replaces the workflow's earlier pause: a name is held by one server workflow */
  addPendingPause({ workflow, serverWorkflowId }: PendingPause): void {
    requireText("paused workflow", workflow);
    requireText("paused workflow's id", serverWorkflowId);
    this.pauses.set(workflow, { workflow, serverWorkflowId });
  }

  /** a pause recorded since under another id is kept, since its schedule may be running */
  settlePendingPause({ workflow, serverWorkflowId }: PendingPause): boolean {
    if (this.pauses.get(workflow)?.serverWorkflowId !== serverWorkflowId) {
      return false;
    }
    return this.pauses.delete(workflow);
  }

  /** another server workspace's schedules cannot be settled over this record's connection */
  carryPendingPauses(replaced: PromotionRecord): PendingPause[] {
    if (replaced.serverName !== this.serverName) return [];
    const carried = replaced.pendingPauses.filter(({ workflow }) =>
      !this.pauses.has(workflow)
    );
    for (const pause of carried) this.addPendingPause(pause);
    return carried;
  }

  /** still as the start left it: same server name, repo and pending create, nothing sent, and the same pending pauses */
  isUntouchedStart(started: PromotionRecord): boolean {
    if (
      this.serverName !== started.serverName ||
      this.repoId !== started.repoId ||
      this.#createPending !== started.#createPending ||
      this.sentItems.size > 0 || this.pauses.size !== started.pauses.size
    ) return false;
    return [...started.pauses.values()].every((
      { workflow, serverWorkflowId },
    ) => this.pauses.get(workflow)?.serverWorkflowId === serverWorkflowId);
  }

  /** by hand, whatever the id; settling a pause uses settlePendingPause */
  dropPendingPause(workflow: string): boolean {
    return this.pauses.delete(workflow);
  }

  toData(): PromotionRecordData {
    return {
      workspace: this.workspace,
      serverAddress: this.serverAddress,
      repoId: this.repoId,
      serverName: this.serverName,
      sent: [...this.sentItems.values()].map(({ kind, name, digest }) => ({
        kind,
        name,
        digest: digest.value,
      })),
      pendingPauses: this.pendingPauses,
      ...(this.#createPending ? { createPending: true } : {}),
    };
  }
}

/** every method throws promotions_unreadable, leaving the stored records as they are, when their contents are not valid */
export interface PromotionRecordRepository {
  find(key: PromotionRecordKey, repoId: string): Promise<PromotionRecordRead>;
  /** throws, writing nothing, for a missing record or one of another repo */
  update<T>(
    key: PromotionRecordKey,
    repoId: string,
    change: (record: PromotionRecord) => T,
  ): Promise<T>;
  /** replaces the record of the same workspace and server, carrying its pending pauses in the same write, and returns it */
  start(record: PromotionRecord): Promise<PromotionRecord | null>;
  /** puts back what a start replaced, or removes the record, while the stored one is still that start untouched */
  abandon(
    started: PromotionRecord,
    replaced: PromotionRecord | null,
  ): Promise<boolean>;
}
