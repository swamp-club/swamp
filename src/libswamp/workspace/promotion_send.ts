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

import { UserError } from "../../domain/errors.ts";
import { CalVer } from "../../domain/models/calver.ts";
import { ItemDigest } from "../../domain/promotion/item_digest.ts";
import type { DigestsByKey } from "../../domain/promotion/promotion_diff.ts";
import {
  PromotionItem,
  type PromotionItemKind,
} from "../../domain/promotion/promotion_item.ts";
import type {
  PlannedItem,
  PromotionAction,
  PromotionPlan,
} from "../../domain/promotion/promotion_plan.ts";
import type { PromotionRecordWriter } from "./promotion_pauses.ts";
import {
  type PromotionItemRead,
  type PromotionItemRef,
  type PromotionListing,
  PromotionRefusedError,
  type PromotionReload,
  type PromotionServer,
} from "./promotion_server.ts";

export type PromotionStep =
  | "list"
  | "read"
  | "pull"
  | "reload"
  | "create"
  | "edit"
  | "pause"
  | "record";

export interface PromotionStop {
  /** null when no one item was being sent */
  readonly key: string | null;
  readonly step: PromotionStep;
  readonly code: string | null;
  readonly message: string;
  /** the request was a write, and an error does not say that it was not done */
  readonly mayHaveLanded: boolean;
}

export interface SentItem {
  readonly key: string;
  readonly kind: PromotionItemKind;
  readonly name: string;
  readonly action: Exclude<PromotionAction, "none">;
  /** the pull of another extension had already installed it */
  readonly alreadyPulled: boolean;
  readonly schedulePaused: boolean;
}

export interface PromotionSendResult {
  /** in the order they landed */
  readonly sent: readonly SentItem[];
  /** extensions a pull left at a newer version than the workspace's */
  readonly newerThere: readonly string[];
  /** why a reload that an earlier promote owed was not done; null when it was, or none was */
  readonly reloadRefused: string | null;
  /** null when everything was sent */
  readonly stopped: PromotionStop | null;
}

export type PromotionSendServer = Omit<
  PromotionServer,
  "close" | "listVaultKeys" | "readSchedule" | "listSchedules"
>;

export interface PromotionSendInput {
  readonly server: PromotionSendServer;
  readonly record: PromotionRecordWriter;
  readonly plan: PromotionPlan;
  readonly items: readonly PromotionItem[];
  readonly channels: ReadonlyMap<string, string>;
  /** as recorded when the promote began; undefined when its record began with it */
  readonly sentBefore: DigestsByKey | undefined;
  readonly pauseReason: string;
  /** the command an admin runs when a reload is refused */
  readonly reloadCommand: string;
}

class Stopped extends Error {
  constructor(readonly stop: PromotionStop) {
    super(stop.message);
  }
}

/** sends in the plan's order and stops at the first failure; never retries a write */
export async function sendPromotion(
  input: PromotionSendInput,
): Promise<PromotionSendResult> {
  const send = new Send(input);
  let stopped: PromotionStop | null = null;
  try {
    await send.run();
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    stopped = error.stop;
  }
  return {
    sent: send.sent,
    newerThere: send.newerThere,
    reloadRefused: send.reloadRefused,
    stopped,
  };
}

class Send {
  readonly sent: SentItem[] = [];
  readonly newerThere: string[] = [];
  reloadRefused: string | null = null;
  readonly #items: ReadonlyMap<string, PromotionItem>;

  constructor(private readonly input: PromotionSendInput) {
    this.#items = new Map(input.items.map((item) => [item.key, item]));
  }

  async run(): Promise<void> {
    const { plan } = this.input;
    const owed = plan.items.filter((item) => this.#reloadMayBeOwed(item));
    const inSync = plan.items.filter((item) =>
      item.state === "in_sync" && !owed.includes(item)
    );
    if (inSync.length > 0) await this.#recordInSync(inSync);

    const sending = plan.items.filter(({ action }) => action !== "none");
    const pulls = sending.filter(({ kind }) => kind === "extension");
    const others = sending.filter(({ kind }) => kind !== "extension");

    const pulled = await this.#pull(pulls);
    if (pulled.needsReload) {
      await this.#reload();
    } else if (owed.length > 0 && others.length > 0 && !pulled.reloaded) {
      await this.#reloadOwed();
    }
    for (const item of pulled.landed) await this.#recordSent(item);

    for (const item of others) await this.#sendOne(item);
    // left unrecorded until their types were loaded or not needed
    const loaded = pulled.needsReload || pulled.reloaded || others.length > 0;
    if (owed.length > 0 && loaded) await this.#recordInSync(owed);
  }

  /** an earlier promote pulls, then reloads, then records: one in sync and not recorded may not be loaded */
  #reloadMayBeOwed({ kind, key, state, localDigest }: PlannedItem): boolean {
    return kind === "extension" && state === "in_sync" &&
      localDigest !== undefined && this.input.sentBefore !== undefined &&
      this.input.sentBefore.get(key)?.equals(localDigest) !== true;
  }

  async #sendOne(item: PlannedItem): Promise<void> {
    switch (item.kind) {
      case "vault":
        return await this.#createVault(item);
      case "behavior":
      case "workflow":
        return await this.#sendDefinition(item, item.kind);
    }
  }

  async #pull(
    pulls: readonly PlannedItem[],
  ): Promise<
    {
      landed: PlannedItem[];
      needsReload: boolean;
      reloaded: boolean;
    }
  > {
    const landed: PlannedItem[] = [];
    let needsReload = false;
    let reloaded = false;
    let pulledAny = false;
    const { server } = this.input;
    for (const item of pulls) {
      const there = await this.#extensionVersion(item);
      const here = this.#local(item).content.version as string;
      if (there === here) {
        landed.push(item);
        this.#note(item, { alreadyPulled: true });
        continue;
      }
      // until a pull of this promote, what is there is what was planned on
      if (!pulledAny && !this.#isPlanned(item, there)) throw changed(item);
      if (there !== undefined && !isNewer(here, there)) {
        this.newerThere.push(item.key);
        continue;
      }
      const channel = this.input.channels.get(item.name);
      const reload = await this.#write(
        item,
        "pull",
        () =>
          server.pullExtension({
            name: item.name,
            version: here,
            ...(channel === undefined ? {} : { channel }),
            // a pull refuses files that exist, so an upgrade has to replace them
            ...(there === undefined ? {} : { force: true }),
          }),
      );
      pulledAny = true;
      needsReload = !reload.reloaded;
      reloaded = reload.reloaded;
      landed.push(item);
      this.#note(item);
    }
    if (pulledAny) {
      const listed = await this.#versions(null);
      for (const item of landed) {
        if (listed.get(item.name) !== this.#local(item).content.version) {
          throw changed(
            item,
            "It was pulled, and the server now has another version of it. Run this again to see it.",
          );
        }
      }
    }
    return { landed, needsReload, reloaded };
  }

  async #versions(key: string | null): Promise<Map<string, string>> {
    const { items, duplicated } = await this.#read(
      key,
      "list",
      () => this.input.server.listExtensions(),
    );
    return new Map(
      items.filter(({ name }) => !duplicated.has(name))
        .map(({ name, version }) => [name, version]),
    );
  }

  async #extensionVersion(item: PlannedItem): Promise<string | undefined> {
    return (await this.#versions(item.key)).get(item.name);
  }

  #isPlanned(item: PlannedItem, there: string | undefined): boolean {
    if (there === undefined) return item.serverDigest === undefined;
    return item.serverDigest?.equals(
      ItemDigest.of(PromotionItem.extension(item.name, there)),
    ) === true;
  }

  async #reload(): Promise<void> {
    const stopped = (
      message: string,
      code: string | null,
      mayHaveLanded: boolean,
    ) =>
      new Stopped({
        key: null,
        step: "reload",
        code,
        mayHaveLanded,
        message:
          `The extensions were pulled, and the server has not loaded their types. ${message} Once an admin has run '${this.input.reloadCommand}', run this again.`,
      });
    let reply: PromotionReload;
    try {
      reply = await this.input.server.reload();
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      throw stopped(error.message, error.code ?? null, true);
    }
    if (!reply.reloaded) throw stopped(reply.errors.join(" "), null, false);
  }

  async #reloadOwed(): Promise<void> {
    let reply: PromotionReload;
    try {
      reply = await this.input.server.reload();
    } catch (error) {
      if (error instanceof PromotionRefusedError) {
        this.reloadRefused = error.message;
        return;
      }
      throw toStop(error, null, "reload", true);
    }
    if (!reply.reloaded) this.reloadRefused = reply.errors.join(" ");
  }

  async #createVault(item: PlannedItem): Promise<void> {
    const { content } = this.#local(item);
    await this.#write(
      item,
      "create",
      () => this.input.server.createVault(content.type as string, item.name),
    );
    this.#note(item);
    await this.#recordSent(item);
  }

  async #sendDefinition(
    item: PlannedItem,
    kind: "behavior" | "workflow",
  ): Promise<void> {
    const { server } = this.input;
    const { content } = this.#local(item);
    const creates = item.action === "create_and_edit";
    if (creates) {
      await this.#write(
        item,
        "create",
        () =>
          kind === "behavior"
            ? server.createBehavior(content.type as string, item.name)
            : server.createWorkflow(item.name),
      );
    }
    const { ref, digest } = kind === "behavior"
      ? await this.#readBehavior(item)
      : await this.#readWorkflow(item);
    if (creates) {
      await this.#record(item, (record) => record.setSent(item, digest));
    } else if (item.serverDigest?.equals(digest) !== true) {
      throw changed(item);
    }
    const pause = { workflow: item.name, serverWorkflowId: ref.id };
    if (item.addsSchedule) {
      await this.#record(item, (record) => record.addPendingPause(pause));
    }
    await this.#write(
      item,
      "edit",
      () =>
        kind === "behavior"
          ? server.editBehavior(ref, content)
          : server.editWorkflow(ref, content),
    );
    const landed = this.#note(item);
    await this.#recordSent(item);
    if (!item.addsSchedule) return;
    await this.#write(
      item,
      "pause",
      () => server.pauseSchedule(ref, this.input.pauseReason),
      "It was sent, and its schedule may be running, since it could not be paused. Run this again to pause it.",
    );
    this.sent[landed] = { ...this.sent[landed], schedulePaused: true };
    await this.#record(item, (record) => record.settlePendingPause(pause));
  }

  async #readBehavior(
    item: PlannedItem,
  ): Promise<{ ref: PromotionItemRef; digest: ItemDigest }> {
    const { server } = this.input;
    const listing = await this.#read(
      item.key,
      "list",
      () => server.listBehaviors(),
    );
    const ref = this.#refOf(item, listing);
    return this.#digestOf(
      item,
      ref,
      await this.#read(item.key, "read", () => server.readBehavior(ref)),
    );
  }

  async #readWorkflow(
    item: PlannedItem,
  ): Promise<{ ref: PromotionItemRef; digest: ItemDigest }> {
    const { server } = this.input;
    // listed again, since this promote may have made what a step names
    const behaviors = await this.#read(
      item.key,
      "list",
      () => server.listBehaviors(),
    );
    const workflows = await this.#read(
      item.key,
      "list",
      () => server.listWorkflows(),
    );
    const ref = this.#refOf(item, workflows);
    return this.#digestOf(
      item,
      ref,
      await this.#read(
        item.key,
        "read",
        () =>
          server.readWorkflow(ref, {
            behaviors: behaviors.items,
            workflows: workflows.items,
          }),
      ),
    );
  }

  #refOf<T extends PromotionItemRef>(
    item: PlannedItem,
    { items, duplicated }: PromotionListing<T>,
  ): T {
    const ref = items.find(({ name }) => name === item.name);
    if (ref === undefined || duplicated.has(item.name)) throw changed(item);
    return ref;
  }

  #digestOf(
    item: PlannedItem,
    ref: PromotionItemRef,
    read: PromotionItemRead,
  ): { ref: PromotionItemRef; digest: ItemDigest } {
    if (!read.ok) {
      throw new Stopped({
        key: item.key,
        step: "read",
        code: read.reason,
        message:
          "The server did not give its definition as one that can be compared, so it was not edited.",
        mayHaveLanded: false,
      });
    }
    return { ref, digest: ItemDigest.of(read.item) };
  }

  #local(item: PlannedItem): PromotionItem {
    const local = this.#items.get(item.key);
    if (local === undefined) {
      throw new Error(`The plan sends ${item.key}, which was not collected`);
    }
    return local;
  }

  #note(
    { key, kind, name, action }: PlannedItem,
    { alreadyPulled = false } = {},
  ): number {
    if (action === "none") {
      throw new Error(`The plan does not send ${key}`);
    }
    this.sent.push({
      key,
      kind,
      name,
      action,
      alreadyPulled,
      schedulePaused: false,
    });
    return this.sent.length - 1;
  }

  async #recordSent(item: PlannedItem): Promise<void> {
    await this.#record(
      item,
      (record) => record.setSent(item, item.localDigest!),
    );
  }

  async #recordInSync(items: readonly PlannedItem[]): Promise<void> {
    await this.#record(undefined, (record) => {
      for (const item of items) {
        if (item.localDigest === undefined) record.dropSent(item);
        else record.setSent(item, item.localDigest);
      }
    });
  }

  async #record(
    item: PlannedItem | undefined,
    change: Parameters<PromotionRecordWriter["update"]>[0],
  ): Promise<void> {
    try {
      await this.input.record.update(change);
    } catch (error) {
      // what was sent must still be reported, whatever kept the record from it
      throw new Stopped({
        key: item?.key ?? null,
        step: "record",
        code: error instanceof UserError ? error.code ?? null : null,
        message: `The promotion record could not be written. ${
          error instanceof Error ? error.message : String(error)
        }`,
        mayHaveLanded: false,
      });
    }
  }

  async #read<T>(
    key: string | null,
    step: PromotionStep,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      throw toStop(error, key, step, false);
    }
  }

  async #write<T>(
    item: PlannedItem,
    step: PromotionStep,
    write: () => Promise<T>,
    before = "",
  ): Promise<T> {
    try {
      return await write();
    } catch (error) {
      throw toStop(error, item.key, step, true, before);
    }
  }
}

function toStop(
  error: unknown,
  key: string | null,
  step: PromotionStep,
  mayHaveLanded: boolean,
  before = "",
): unknown {
  if (!(error instanceof UserError)) return error;
  return new Stopped({
    key,
    step,
    code: error.code ?? null,
    message: before === "" ? error.message : `${before} ${error.message}`,
    mayHaveLanded,
  });
}

function changed(
  { key }: PlannedItem,
  message =
    "It changed on the server after the plan was drawn, so it was not sent. Run this again to see the change.",
): Stopped {
  return new Stopped({
    key,
    step: "read",
    code: "server_item_changed",
    message,
    mayHaveLanded: false,
  });
}

function isNewer(here: string, there: string): boolean {
  return CalVer.isValid(here) && CalVer.isValid(there) &&
    CalVer.compare(CalVer.create(here), CalVer.create(there)) > 0;
}
