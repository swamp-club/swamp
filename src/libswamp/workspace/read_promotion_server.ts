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

import {
  PromotionItem,
  promotionItemKey,
  type PromotionItemKind,
} from "../../domain/promotion/promotion_item.ts";
import type {
  StepReference,
  UnresolvedStepReference,
} from "../../domain/promotion/step_references.ts";
import {
  type IncomparableReason,
  type PromotionItemRead,
  type PromotionListing,
  PromotionRefusedError,
  type PromotionServer,
} from "./promotion_server.ts";

export interface UnreadableServerItem {
  readonly reason: IncomparableReason | "duplicated" | "refused";
  /** the serve's code, when it refused the read */
  readonly code?: string;
  readonly unresolved: readonly UnresolvedStepReference[];
}

export interface PromotionServerItems {
  readonly items: readonly PromotionItem[];
  /** by item key: on the server and not comparable */
  readonly unreadable: ReadonlyMap<string, UnreadableServerItem>;
  /** by item key */
  readonly computed: ReadonlyMap<string, readonly StepReference[]>;
}

export type PromotionServerReader = Pick<
  PromotionServer,
  | "listBehaviors"
  | "listWorkflows"
  | "listVaults"
  | "listExtensions"
  | "readBehavior"
  | "readWorkflow"
>;

type ItemOutcome =
  | {
    readonly item: PromotionItem;
    readonly computed: readonly StepReference[];
  }
  | { readonly item: undefined; readonly unreadable: UnreadableServerItem };

/** an item is missing only when its listing succeeds without it, so a listing that fails throws */
export async function readPromotionServer(
  server: PromotionServerReader,
  wanted: ReadonlySet<string>,
): Promise<PromotionServerItems> {
  const items: PromotionItem[] = [];
  const unreadable = new Map<string, UnreadableServerItem>();
  const computed = new Map<string, readonly StepReference[]>();

  async function readAll<T extends { readonly name: string }>(
    kind: PromotionItemKind,
    listing: PromotionListing<T>,
    read: (ref: T) => ItemOutcome | Promise<ItemOutcome>,
  ): Promise<void> {
    for (const ref of listing.items) {
      const key = promotionItemKey(kind, ref.name);
      if (!wanted.has(key)) continue;
      if (listing.duplicated.has(ref.name)) {
        unreadable.set(key, { reason: "duplicated", unresolved: [] });
        continue;
      }
      const outcome = await read(ref);
      if (outcome.item === undefined) {
        unreadable.set(key, outcome.unreadable);
        continue;
      }
      items.push(outcome.item);
      if (outcome.computed.length > 0) computed.set(key, outcome.computed);
    }
  }

  const extensions = await listing("extension", () => server.listExtensions());
  const vaults = await listing("vault", () => server.listVaults());
  const behaviors = await listing("behavior", () => server.listBehaviors());
  const workflows = await listing("workflow", () => server.listWorkflows());
  const targets = { behaviors: behaviors.items, workflows: workflows.items };

  await readAll(
    "extension",
    extensions,
    ({ name, version }) => listed(() => PromotionItem.extension(name, version)),
  );
  await readAll(
    "vault",
    vaults,
    ({ name, type }) => listed(() => PromotionItem.vault(type, name)),
  );
  await readAll(
    "behavior",
    behaviors,
    (ref) => requested(() => server.readBehavior(ref)),
  );
  await readAll(
    "workflow",
    workflows,
    (ref) => requested(() => server.readWorkflow(ref, targets)),
  );
  return { items, unreadable, computed };
}

// extensions are listed by those who may read behaviors
const LISTING_GRANTS: Readonly<Record<PromotionItemKind, string>> = {
  extension: "behavior:*",
  vault: "vault:*",
  behavior: "behavior:*",
  workflow: "workflow:*",
};

async function listing<T>(
  kind: PromotionItemKind,
  list: () => Promise<T>,
): Promise<T> {
  try {
    return await list();
  } catch (error) {
    if (!(error instanceof PromotionRefusedError)) throw error;
    throw new PromotionRefusedError(
      `The server did not list its ${kind}s, so nothing was compared. ${
        error.code === "unauthorized"
          ? `You need read on ${LISTING_GRANTS[kind]} in that workspace. `
          : ""
      }${error.message}`,
      error.code,
    );
  }
}

function listed(read: () => PromotionItem): ItemOutcome {
  try {
    return { item: read(), computed: [] };
  } catch {
    return {
      item: undefined,
      unreadable: { reason: "unparseable", unresolved: [] },
    };
  }
}

async function requested(
  read: () => Promise<PromotionItemRead>,
): Promise<ItemOutcome> {
  try {
    const outcome = await read();
    if (outcome.ok) return { item: outcome.item, computed: outcome.computed };
    const { reason, unresolved } = outcome;
    return { item: undefined, unreadable: { reason, unresolved } };
  } catch (error) {
    // only an answer of the serve is about the item; a lost connection is not
    if (!(error instanceof PromotionRefusedError)) throw error;
    return {
      item: undefined,
      unreadable: {
        reason: "refused",
        ...(error.code === undefined ? {} : { code: error.code }),
        unresolved: [],
      },
    };
  }
}
