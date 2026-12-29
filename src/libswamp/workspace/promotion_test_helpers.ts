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
import { ItemDigest } from "../../domain/promotion/item_digest.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import { PromotionRecord } from "../../domain/promotion/promotion_record.ts";
import {
  type PromotionItemContent,
  promotionItemKey,
  type PromotionItemKind,
} from "../../domain/promotion/promotion_item.ts";
import type { PromotionRecordWriter } from "./promotion_pauses.ts";
import {
  promotionListing,
  PromotionRefusedError,
  type PromotionServer,
} from "./promotion_server.ts";

export const TYPE = "test/dns";

export function behavior(name: string, zone: string): PromotionItem {
  return PromotionItem.behavior(TYPE, {
    id: crypto.randomUUID(),
    name,
    version: 1,
    tags: {},
    globalArguments: { zone },
  });
}

export function workflow(
  name: string,
  options: { schedule?: string; behavior?: string; description?: string } = {},
): PromotionItem {
  const made = PromotionItem.workflow({
    id: crypto.randomUUID(),
    name,
    version: 1,
    ...(options.description === undefined
      ? {}
      : { description: options.description }),
    ...(options.schedule === undefined
      ? {}
      : { trigger: { schedule: options.schedule } }),
    jobs: [{
      name: "main",
      steps: [{
        name: "run",
        task: {
          type: "model_method",
          modelIdOrName: options.behavior ?? "dns",
          methodName: "run",
        },
      }],
    }],
  }, { behaviors: [], workflows: [] });
  if (!made.ok) throw new Error("the step names a behavior");
  return made.item;
}

export const extension = PromotionItem.extension;
export const vault = (name: string) =>
  PromotionItem.vault("local_encryption", name);

interface Stored {
  readonly id: string;
  readonly item: PromotionItem;
}

/** what a request does instead of, or after, being done */
export type Failure = "refused" | "lost_before" | "lost_after";

/** a serve's workspace in memory; a write is named by its method and item */
export class FakePromotionServer implements PromotionServer {
  readonly calls: string[] = [];
  readonly pulls: { name: string; version: string; force: boolean }[] = [];
  readonly paused = new Set<string>();
  readonly vaultKeys = new Map<string, string[]>();
  /** types of extensions a pull brought and no reload has loaded */
  unloaded = false;
  hotReload = false;
  /** by extension: what its pull installs beside it */
  readonly alsoPulled = new Map<string, [string, string][]>();
  fail: (call: string) => Failure | undefined = () => undefined;
  before: (call: string) => void = () => {};
  readonly #items = new Map<string, Stored>();

  constructor(items: readonly PromotionItem[] = []) {
    for (const item of items) this.put(item);
  }

  put(item: PromotionItem): string {
    const id = this.#items.get(item.key)?.id ?? crypto.randomUUID();
    this.#items.set(item.key, { id, item });
    return id;
  }

  drop(key: string): void {
    this.#items.delete(key);
  }

  get(key: string): PromotionItem | undefined {
    return this.#items.get(key)?.item;
  }

  idOf(key: string): string {
    return this.#items.get(key)!.id;
  }

  get writes(): string[] {
    return this.calls.filter((call) => !/^(list|read)/.test(call));
  }

  async #do<T>(call: string, act: () => T): Promise<T> {
    await Promise.resolve();
    this.before(call);
    this.calls.push(call);
    const failure = this.fail(call);
    if (failure === "refused") {
      throw new PromotionRefusedError(`no ${call}`, "unauthorized");
    }
    if (failure === "lost_before") throw new UserError("lost", "lost");
    const reply = act();
    if (failure === "lost_after") throw new UserError("lost", "lost");
    return reply;
  }

  #kind(kind: PromotionItemKind): Stored[] {
    return [...this.#items.values()].filter(({ item }) => item.kind === kind);
  }

  #refs(kind: PromotionItemKind) {
    return promotionListing(
      this.#kind(kind).map(({ id, item }) => ({
        id,
        name: item.name,
        type: TYPE,
      })),
    );
  }

  listBehaviors = () => this.#do("listBehaviors", () => this.#refs("behavior"));
  listWorkflows = () => this.#do("listWorkflows", () => this.#refs("workflow"));
  listVaults = () =>
    this.#do("listVaults", () =>
      promotionListing(
        this.#kind("vault").map(({ item }) => ({
          name: item.name,
          type: item.content.type as string,
        })),
      ));
  listExtensions = () =>
    this.#do("listExtensions", () =>
      promotionListing(
        this.#kind("extension").map(({ item }) => ({
          name: item.name,
          version: item.content.version as string,
        })),
      ));
  #read(kind: PromotionItemKind, id: string) {
    const found = this.#kind(kind).find((stored) => stored.id === id);
    if (!found) throw new PromotionRefusedError("none", "not_found");
    return { ok: true as const, id, item: found.item, computed: [] };
  }
  readBehavior: PromotionServer["readBehavior"] = ({ id, name }) =>
    this.#do(`readBehavior ${name}`, () => this.#read("behavior", id));
  readWorkflow: PromotionServer["readWorkflow"] = ({ id, name }) =>
    this.#do(`readWorkflow ${name}`, () => this.#read("workflow", id));
  readSchedule: PromotionServer["readSchedule"] = ({ id, name }) =>
    this.#do(`readSchedule ${name}`, () => {
      const { content } = this.#read("workflow", id).item;
      const trigger = content.trigger as { schedule?: string } | undefined;
      return { ok: true, schedule: trigger?.schedule };
    });

  #create(item: PromotionItem): void {
    if (this.#items.has(item.key)) {
      throw new PromotionRefusedError("taken", "already_exists");
    }
    this.put(item);
  }
  createBehavior = (type: string, name: string) =>
    this.#do(`create behavior:${name}`, () => {
      if (this.unloaded) {
        throw new PromotionRefusedError("Unknown behavior type", "unknown");
      }
      this.#create(PromotionItem.behavior(type, {
        id: crypto.randomUUID(),
        name,
        version: 1,
        tags: {},
        globalArguments: {},
      }));
    });
  createWorkflow = (name: string) =>
    this.#do(`create workflow:${name}`, () => {
      this.#create(workflow(name, { description: "made by a create" }));
    });
  createVault = (type: string, name: string) =>
    this.#do(
      `create vault:${name}`,
      () => this.#create(PromotionItem.vault(type, name)),
    );
  editBehavior: PromotionServer["editBehavior"] = (ref, content) =>
    this.#do(
      `edit behavior:${ref.name}`,
      () => this.#edit(PromotionItem.behavior(TYPE, content)),
    );
  editWorkflow: PromotionServer["editWorkflow"] = (ref, content) =>
    this.#do(`edit workflow:${ref.name}`, () => {
      const made = PromotionItem.workflow(content, {
        behaviors: [],
        workflows: [],
      });
      if (!made.ok) throw new Error("a step id was sent");
      this.#edit(made.item);
    });
  #edit(item: PromotionItem): void {
    if (!this.#items.has(item.key)) throw new Error(`${item.key} is not there`);
    this.put(item);
  }

  listVaultKeys = (name: string) =>
    this.#do(`listVaultKeys ${name}`, () => this.vaultKeys.get(name) ?? []);
  pullExtension: PromotionServer["pullExtension"] = (
    { name, version, force = false },
  ) =>
    this.#do(`pull ${name}`, () => {
      const key = promotionItemKey("extension", name);
      if (this.#items.has(key) && !force) {
        throw new PromotionRefusedError("files exist", "extension_pull_failed");
      }
      this.pulls.push({ name, version, force });
      this.put(extension(name, version));
      for (const [also, at] of this.alsoPulled.get(name) ?? []) {
        if (!this.#items.has(promotionItemKey("extension", also))) {
          this.put(extension(also, at));
        }
      }
      this.unloaded = !this.hotReload;
      return { reloaded: this.hotReload, errors: [] };
    });
  reload = () =>
    this.#do("reload", () => {
      this.unloaded = false;
      return { reloaded: true, errors: [] as string[] };
    });
  listSchedules = () =>
    this.#do("listSchedules", () =>
      [...this.paused].map((workflowId) => ({
        workflowId,
        workflowName: "",
        schedule: null,
        paused: true,
      })));
  pauseSchedule: PromotionServer["pauseSchedule"] = ({ id, name }) =>
    this.#do(`pause ${name}`, () => {
      this.paused.add(id);
    });
  close = () => {
    this.calls.push("list: closed");
    return Promise.resolve();
  };
}

export function startedRecord(
  sent: readonly PromotionItem[] = [],
): PromotionRecord {
  const record = PromotionRecord.start({
    workspace: "edge",
    serverAddress: "https://serve.example",
    repoId: "repo-1",
    serverName: "edge",
  });
  for (const item of sent) record.setSent(item, ItemDigest.of(item));
  return record;
}

/** writes nothing while it fails */
export function recordWriter(
  record: PromotionRecord,
  fails: () => boolean = () => false,
): PromotionRecordWriter {
  return {
    update: async (change) => {
      await Promise.resolve();
      if (fails()) throw new UserError("disk full", "disk_full");
      change(record);
    },
  };
}

export function sentContent(
  server: FakePromotionServer,
  key: string,
): PromotionItemContent | undefined {
  return server.get(key)?.content;
}
