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

import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { getLogger } from "@logtape/logtape";
import { generateDataId } from "../../domain/data/data_id.ts";
import type {
  DataHandle,
  MethodContext,
  ResourceWriteOverrides,
} from "../../domain/models/model.ts";
import { serveShareModel } from "../../domain/models/serve/serve_share_model.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../../domain/models/serve/serve_share_names.ts";
import { ServeShareRecordSchema } from "../../domain/serve/serve_share.ts";
import {
  SERVE_MEMBER_DATA_NAME,
  SERVE_MEMBER_MODEL_TYPE,
  serveMemberModel,
} from "../../domain/models/serve/serve_member_model.ts";
import { ServeMember } from "../../domain/serve/serve_member.ts";
import {
  FederationHub,
  type FederationHubOptions,
  type MemberMethodCall,
  type MemberMethodRunner,
  type MemberRecords,
  type ShareMethodCall,
  type ShareRecords,
  type StoredShare,
  type StoredShareRead,
} from "./federation_hub.ts";

export class MemoryControlPlaneStore implements ControlPlaneStore {
  readonly entries = new Map<string, Uint8Array>();
  readonly puts: string[] = [];

  put(key: string, data: Uint8Array): Promise<void> {
    this.entries.set(key, data);
    this.puts.push(key);
    return Promise.resolve();
  }

  get(key: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.entries.get(key) ?? null);
  }

  delete(key: string): Promise<void> {
    this.entries.delete(key);
    return Promise.resolve();
  }

  /** a list of exactly this prefix rejects with its error */
  readonly failingLists = new Map<string, Error>();

  list(prefix: string): Promise<string[]> {
    const failure = this.failingLists.get(prefix);
    if (failure !== undefined) return Promise.reject(failure);
    return Promise.resolve(
      [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort(),
    );
  }

  json(key: string): unknown {
    const bytes = this.entries.get(key);
    return bytes === undefined
      ? undefined
      : JSON.parse(new TextDecoder().decode(bytes));
  }
}

interface MemberHarness {
  context: MethodContext;
  store: Map<string, Record<string, unknown>>;
  versions: Map<string, number>;
}

function memberHarness(name: string): MemberHarness {
  const store = new Map<string, Record<string, unknown>>();
  const versions = new Map<string, number>();
  const writeResource = (
    specName: string,
    dataName: string,
    data: Record<string, unknown>,
  ): Promise<DataHandle> => {
    store.set(dataName, structuredClone(data));
    const version = (versions.get(dataName) ?? 0) + 1;
    versions.set(dataName, version);
    return Promise.resolve({
      name: dataName,
      specName,
      kind: "resource",
      dataId: generateDataId(),
      version,
      size: JSON.stringify(data).length,
      tags: {},
      metadata: {} as DataHandle["metadata"],
    });
  };
  const context = {
    signal: new AbortController().signal,
    repoDir: "/tmp",
    modelType: SERVE_MEMBER_MODEL_TYPE,
    modelId: crypto.randomUUID(),
    globalArgs: {},
    definition: { id: "test-id", name, version: 1, tags: {} },
    methodName: "test",
    logger: getLogger(["test"]),
    writeResource,
    readResource: (dataName: string) =>
      Promise.resolve(
        store.has(dataName) ? structuredClone(store.get(dataName)!) : null,
      ),
  } as unknown as MethodContext;
  return { context, store, versions };
}

/** member records kept by running the real model methods over an in-memory context */
export class InMemoryMembers implements MemberRecords {
  readonly #contexts = new Map<string, MemberHarness>();
  readonly calls: Array<{ name: string; call: MemberMethodCall }> = [];

  readonly run: MemberMethodRunner = async (name, call) => {
    this.calls.push({ name, call });
    let harness = this.#contexts.get(name);
    if (harness === undefined) {
      harness = memberHarness(name);
      this.#contexts.set(name, harness);
    }
    await serveMemberModel.methods[call.method].execute(
      call.inputs as unknown as Record<string, unknown>,
      harness.context,
    );
  };

  list(): Promise<ServeMember[]> {
    return Promise.resolve(
      [...this.#contexts.keys()].flatMap((name) => {
        const member = this.#read(name);
        return member === null ? [] : [member];
      }),
    );
  }

  get(name: string): Promise<ServeMember | null> {
    const failure = this.failing.get(name);
    if (failure !== undefined) return Promise.reject(failure);
    return Promise.resolve(this.#read(name));
  }

  /** names whose get rejects with their error, as a store read that throws does; list is unaffected */
  readonly failing = new Map<string, Error>();

  version(name: string): number {
    return this.#contexts.get(name)?.versions.get(SERVE_MEMBER_DATA_NAME) ?? 0;
  }

  /** writes a record as another hub would, bypassing the model */
  setRaw(name: string, record: Record<string, unknown>): void {
    let harness = this.#contexts.get(name);
    if (harness === undefined) {
      harness = memberHarness(name);
      this.#contexts.set(name, harness);
    }
    harness.store.set(SERVE_MEMBER_DATA_NAME, structuredClone(record));
  }

  /** deletes the record's data, as an operator's data delete would */
  deleteRaw(name: string): void {
    this.#contexts.get(name)?.store.delete(SERVE_MEMBER_DATA_NAME);
  }

  raw(name: string): Record<string, unknown> | undefined {
    return this.#contexts.get(name)?.store.get(SERVE_MEMBER_DATA_NAME);
  }

  /** names whose record reads as unreadable, as repoMemberRecords leaves one out */
  readonly unreadable = new Set<string>();

  #read(name: string): ServeMember | null {
    if (this.unreadable.has(name)) return null;
    const raw = this.raw(name);
    return raw === undefined ? null : ServeMember.fromJSON(raw);
  }
}

export interface TestHub {
  readonly hub: FederationHub;
  readonly store: MemoryControlPlaneStore;
  readonly members: InMemoryMembers;
  readonly clock: { now: number };
}

export const TEST_NOW = Date.parse("2026-11-26T12:00:00.000Z");

export function createTestHub(
  overrides: Partial<FederationHubOptions> = {},
): TestHub {
  const store = new MemoryControlPlaneStore();
  const members = new InMemoryMembers();
  const clock = { now: TEST_NOW };
  const hub = new FederationHub({
    store,
    hubName: "hub",
    members,
    runMemberMethod: members.run,
    now: () => clock.now,
    ...overrides,
  });
  return { hub, store, members, clock };
}

interface ShareVersion {
  readonly record: Record<string, unknown>;
  readonly tags: Record<string, string>;
  readonly createdAt: string;
}

/** share records kept by running the real model methods over an in-memory context */
export class InMemoryShares implements ShareRecords {
  // member name -> data name -> versions
  readonly #items = new Map<string, Map<string, ShareVersion[]>>();
  readonly calls: Array<{ name: string; call: ShareMethodCall }> = [];
  readonly deleted: StoredShare[] = [];

  run(name: string, call: ShareMethodCall): Promise<void> {
    this.calls.push({ name, call });
    const items = this.#items.get(name) ?? new Map<string, ShareVersion[]>();
    this.#items.set(name, items);
    const context = {
      signal: new AbortController().signal,
      repoDir: "/tmp",
      modelType: SERVE_SHARE_MODEL_TYPE,
      modelId: `model-${name}`,
      globalArgs: {},
      definition: { id: `model-${name}`, name, version: 1, tags: {} },
      methodName: call.method,
      logger: getLogger(["test"]),
      writeResource: (
        specName: string,
        dataName: string,
        data: Record<string, unknown>,
        overrides?: ResourceWriteOverrides,
      ): Promise<DataHandle> => {
        const list = items.get(dataName) ?? [];
        list.push({
          record: structuredClone(data),
          tags: { ...overrides?.tags },
          createdAt: new Date(TEST_NOW + list.length * 1000).toISOString(),
        });
        items.set(dataName, list);
        return Promise.resolve({
          name: dataName,
          specName,
          kind: "resource",
          dataId: generateDataId(),
          version: list.length,
          size: 1,
          tags: { ...overrides?.tags },
          metadata: {} as DataHandle["metadata"],
        });
      },
      readResource: (dataName: string) => {
        const latest = items.get(dataName)?.at(-1);
        return Promise.resolve(
          latest === undefined ? null : structuredClone(latest.record),
        );
      },
    } as unknown as MethodContext;
    return serveShareModel.methods[call.method].execute(
      call.inputs as unknown as Record<string, unknown>,
      context,
    ).then(() => {});
  }

  list(memberName?: string): Promise<StoredShare[]> {
    const out: StoredShare[] = [];
    for (const [name, items] of this.#items) {
      if (memberName !== undefined && name !== memberName) continue;
      for (const [dataName, versions] of items) {
        const latest = versions.at(-1);
        if (latest === undefined) continue;
        out.push({
          modelId: `model-${name}`,
          memberName: name,
          dataName,
          share: latest.tags.share,
          instanceId: latest.tags.instanceId,
          memberId: latest.tags.memberId,
          digest: latest.tags.digest,
          withdrawn: latest.tags.withdrawn === "true",
          receivedAt: latest.createdAt,
        });
      }
    }
    return Promise.resolve(out);
  }

  read(
    memberName: string,
    dataName: string,
    version?: number,
  ): Promise<StoredShareRead | null> {
    const versions = this.#items.get(memberName)?.get(dataName) ?? [];
    const numbers = versions.map((_v, index) => index + 1);
    const chosen = version ?? numbers.at(-1);
    const found = chosen === undefined ? undefined : versions[chosen - 1];
    if (found === undefined) return Promise.resolve(null);
    return Promise.resolve({
      record: ServeShareRecordSchema.parse(structuredClone(found.record)),
      version: chosen!,
      versions: numbers,
      updatedAt: found.createdAt,
    });
  }

  delete(shares: readonly StoredShare[]): Promise<void> {
    for (const share of shares) {
      this.deleted.push(share);
      const name = share.modelId.slice("model-".length);
      this.#items.get(name)?.delete(share.dataName);
    }
    return Promise.resolve();
  }

  /** each version of one member's share for one instance, oldest first */
  versions(
    memberName: string,
    share: string,
    instanceId: string,
  ): ReturnType<typeof ServeShareRecordSchema.parse>[] {
    for (const versions of this.#items.get(memberName)?.values() ?? []) {
      const latest = versions.at(-1);
      if (
        latest?.tags.share === share && latest.tags.instanceId === instanceId
      ) {
        return versions.map((v) => ServeShareRecordSchema.parse(v.record));
      }
    }
    return [];
  }
}

export const TEST_SHARE = "@swamp/instance-sbom/sbom";
export const TEST_SHARE_MAX_BYTES = 1024;

export interface TestShareHub extends TestHub {
  readonly shares: InMemoryShares;
  readonly accepted: Map<string, number>;
}

export function createTestShareHub(
  overrides: Partial<FederationHubOptions> = {},
): TestShareHub {
  const shares = new InMemoryShares();
  const accepted = new Map([[TEST_SHARE, TEST_SHARE_MAX_BYTES]]);
  const test = createTestHub({
    shares: { records: shares, accepted: () => Promise.resolve(accepted) },
    ...overrides,
  });
  return { ...test, shares, accepted };
}
