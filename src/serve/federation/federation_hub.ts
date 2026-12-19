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

import { z } from "zod";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  type Fingerprint,
  type FingerprintRuntime,
  FingerprintRuntimeSchema,
} from "../../domain/serve/fingerprint.ts";
import {
  type InstanceId,
  normalizedUuid,
} from "../../domain/serve/instance_id.ts";
import {
  DEFAULT_JOIN_TOKEN_DURATION_MS,
  JoinToken,
  JoinTokenError,
  joinTokenNameOf,
  type JoinTokenView,
} from "../../domain/serve/join_token.ts";
import { MemberCredential } from "../../domain/serve/member_credential.ts";
import type { ShareDigest, ShareName } from "../../domain/serve/share_name.ts";
import { MemberName, MemberNameError } from "../../domain/serve/member_name.ts";
import type { MemberSighting } from "../../domain/serve/member_live_view.ts";
import type { ServeShareRecord } from "../../domain/serve/serve_share.ts";
import { MemberRoster } from "../../domain/serve/member_roster.ts";
import {
  INSTANCE_TTL_MS,
  type MemberRole,
  type ServeMember,
  type ServeMemberRecord,
} from "../../domain/serve/serve_member.ts";
import type { FederationConfig } from "../serve_config.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { mapBounded } from "../../infrastructure/persistence/scan_permits.ts";
import { TransitionTail } from "../transition_tail.ts";

const logger = getSwampLogger(["serve", "federation"]);

const TOKENS_PREFIX = "federation/tokens/";
const CREDENTIALS_PREFIX = "federation/credentials/";
const SEEN_PREFIX = "federation/seen/";
// a remote control plane answers each read in a round trip; no new store API is needed
const SEEN_READ_CONCURRENCY = 8;

/** a version 2 hub config; nothing federation exists otherwise */
export function federationHubEnabled(
  federation: FederationConfig | undefined,
): boolean {
  return federation?.role === "hub";
}

/** a version 2 member config; nothing of a member exists otherwise */
export function federationMemberEnabled(
  federation: FederationConfig | undefined,
): boolean {
  return federation?.hub !== undefined;
}

export interface MemberRecords {
  list(): Promise<ServeMember[]>;
  get(name: string): Promise<ServeMember | null>;
}

export type MemberMethodCall =
  | {
    readonly method: "join";
    readonly inputs: {
      readonly memberId: string;
      readonly role: MemberRole;
      readonly fingerprint: Record<string, unknown>;
      readonly joinedAt: string;
    };
  }
  | {
    readonly method: "record";
    readonly inputs: { readonly record: ServeMemberRecord };
  }
  | {
    readonly method: "remove";
    readonly inputs: { readonly removedAt: string };
  };

/** runs a swamp/serve-member method on the definition named after the member */
export type MemberMethodRunner = (
  name: string,
  call: MemberMethodCall,
) => Promise<void>;

/** a stored share as its data tags describe it; no document is read */
export interface StoredShare {
  readonly modelId: string;
  /** the definition's name; absent for data whose definition is gone */
  readonly memberName?: string;
  readonly dataName: string;
  readonly share: string;
  readonly instanceId: string;
  readonly memberId: string;
  readonly digest: string;
  readonly withdrawn: boolean;
  /** when the hub wrote the latest version */
  readonly receivedAt: string;
}

/** one version of a stored share, with every version the hub keeps of it */
export interface StoredShareRead {
  readonly record: ServeShareRecord;
  readonly version: number;
  /** oldest first */
  readonly versions: number[];
  /** when the hub wrote this version */
  readonly updatedAt?: string;
}

export type ShareMethodCall =
  | {
    readonly method: "store";
    readonly inputs: {
      readonly memberId: string;
      readonly instanceId: string;
      readonly share: string;
      readonly digest: string;
      readonly receivedAt: string;
      readonly document: unknown;
    };
  }
  | {
    readonly method: "withdraw";
    readonly inputs: { readonly instanceId: string; readonly share: string };
  };

/** swamp/serve-share records, one definition per member, named after it */
export interface ShareRecords {
  /** every stored share, or only those under that member's definition */
  list(memberName?: string): Promise<StoredShare[]>;
  /** the latest version unless one is named; null when there is no such share or version */
  read(
    memberName: string,
    dataName: string,
    version?: number,
  ): Promise<StoredShareRead | null>;
  run(memberName: string, call: ShareMethodCall): Promise<void>;
  /** deletes each share's data, every version */
  delete(shares: readonly StoredShare[]): Promise<void>;
}

export interface HubShareOptions {
  readonly records: ShareRecords;
  /** the share names extensions installed on the hub declare, with each one's byte cap */
  readonly accepted: () => Promise<ReadonlyMap<string, number>>;
}

export interface FederationHubOptions {
  readonly store: ControlPlaneStore;
  readonly hubName: string;
  readonly members: MemberRecords;
  readonly runMemberMethod: MemberMethodRunner;
  /** absent on a hub that keeps no shares, as the local CLI's hubs for tokens and reads */
  readonly shares?: HubShareOptions;
  readonly now?: () => number;
}

export type FederationHubErrorCode =
  | "invalid_name"
  | "hub_name"
  | "invalid_duration"
  | "not_found"
  | "token_not_unused";

export class FederationHubError extends Error {
  constructor(readonly code: FederationHubErrorCode, message: string) {
    super(message);
    this.name = "FederationHubError";
  }
}

export type JoinOutcome =
  | {
    readonly kind: "joined";
    readonly memberId: string;
    readonly memberName: string;
    readonly credential: string;
    /** a lost reply asked for again: the same member, with a new credential */
    readonly replayed: boolean;
  }
  | { readonly kind: "invalid-token" }
  | { readonly kind: "name-taken"; readonly memberName: string };

export type CheckInOutcome =
  | {
    readonly kind: "checked-in";
    readonly changed: boolean;
    /** the shares the hub accepts whose stored digest differs or is missing */
    readonly wantShares: readonly string[];
  }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "instance-limit" };

export type ShareRefusal = "unauthorized" | "unknown-instance" | "not-accepted";

export type ShareAuthorization =
  | { readonly kind: ShareRefusal }
  | {
    readonly kind: "authorized";
    readonly memberName: string;
    readonly maxBytes: number;
  };

export type ShareStoreOutcome =
  | { readonly kind: ShareRefusal }
  | {
    readonly kind: "stored";
    readonly memberName: string;
    readonly changed: boolean;
  };

export interface SweepReport {
  readonly membersWritten: number;
  readonly seenKeysDeleted: number;
  /** set only on a hub built with shares */
  readonly sharesDeleted?: number;
}

// control-plane records several swamp versions read ignore fields they do not know
const CredentialRecordSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  memberName: z.string(),
});

// runtime is optional so a seen record holding only its time still parses
const SeenRecordSchema = z.object({
  at: z.number().int(),
  runtime: FingerprintRuntimeSchema.optional(),
});

type SeenRecord = z.infer<typeof SeenRecordSchema>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function decode(bytes: Uint8Array): unknown {
  return JSON.parse(decoder.decode(bytes));
}

function tokenKey(name: MemberName): string {
  return `${TOKENS_PREFIX}${name.value}`;
}

function memberIdSegment(memberId: string): string {
  const id = normalizedUuid(memberId);
  if (id === undefined || id !== memberId) {
    throw new Error("A member id in a control-plane key must be a UUID");
  }
  return id;
}

function credentialKey(memberId: string): string {
  return `${CREDENTIALS_PREFIX}${memberIdSegment(memberId)}`;
}

/** without an instance, the prefix of every seen key of that member */
function seenKey(memberId: string, instanceId?: InstanceId): string {
  return `${SEEN_PREFIX}${memberIdSegment(memberId)}/${
    instanceId?.value ?? ""
  }`;
}

function parseSeenKey(
  key: string,
): { memberId: string; instanceId: string } | undefined {
  if (!key.startsWith(SEEN_PREFIX)) return undefined;
  const parts = key.slice(SEEN_PREFIX.length).split("/");
  if (parts.length !== 2) return undefined;
  const memberId = normalizedUuid(parts[0]);
  const instanceId = normalizedUuid(parts[1]);
  if (memberId !== parts[0] || instanceId !== parts[1]) return undefined;
  return { memberId: memberId!, instanceId: instanceId! };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function memberName(input: unknown): MemberName {
  try {
    return MemberName.create(input);
  } catch (error) {
    if (error instanceof MemberNameError) {
      throw new FederationHubError("invalid_name", error.message);
    }
    throw error;
  }
}

/**
 * the hub's side of federation; it keeps no credential index in memory, so a
 * node that becomes leader, or a write from the local CLI, needs no refresh
 */
export class FederationHub {
  readonly #store: ControlPlaneStore;
  readonly #members: MemberRecords;
  readonly #run: MemberMethodRunner;
  readonly #shares: HubShareOptions | undefined;
  readonly #now: () => number;
  readonly #tail = new TransitionTail("federation");
  readonly #sweepFailures = new Map<string, string>();
  readonly hubName: string;

  constructor(options: FederationHubOptions) {
    this.#store = options.store;
    this.#members = options.members;
    this.#run = options.runMemberMethod;
    this.#shares = options.shares;
    this.#now = options.now ?? Date.now;
    this.hubName = MemberName.create(options.hubName).value;
  }

  settled(): Promise<void> {
    return this.#tail.settled();
  }

  now(): number {
    return this.#now();
  }

  async createToken(
    name: string,
    durationMs: number = DEFAULT_JOIN_TOKEN_DURATION_MS,
  ): Promise<{ readonly token: JoinTokenView; readonly plaintext: string }> {
    const validName = memberName(name);
    if (validName.value === this.hubName) {
      throw new FederationHubError(
        "hub_name",
        `'${validName.value}' is this hub's own name; a member needs another`,
      );
    }
    return await this.#tail.run("token_create", async () => {
      const now = this.#now();
      let result;
      try {
        result = JoinToken.mint(validName, durationMs, now);
      } catch (error) {
        if (error instanceof JoinTokenError) {
          throw new FederationHubError("invalid_duration", error.message);
        }
        throw error;
      }
      await this.#store.put(tokenKey(validName), encode(result.token.toJSON()));
      return {
        token: result.token.view(now),
        plaintext: result.plaintext,
      };
    });
  }

  async listTokens(): Promise<JoinTokenView[]> {
    const now = this.#now();
    const views: JoinTokenView[] = [];
    for (const key of await this.#store.list(TOKENS_PREFIX)) {
      const name = key.slice(TOKENS_PREFIX.length);
      if (MemberName.problem(name) !== undefined) continue;
      const token = await this.#readToken(MemberName.create(name));
      if (token !== null) views.push(token.view(now));
    }
    return views.sort((a, b) => a.memberName.localeCompare(b.memberName));
  }

  async revokeToken(name: string): Promise<JoinTokenView> {
    const validName = memberName(name);
    return await this.#tail.run("token_revoke", async () => {
      const token = await this.#readToken(validName);
      if (token === null) {
        throw new FederationHubError(
          "not_found",
          `No join token for '${validName.value}'; swamp serve member token list shows the tokens`,
        );
      }
      const now = this.#now();
      let next: JoinToken;
      try {
        next = token.revoke(now);
      } catch (error) {
        if (error instanceof JoinTokenError) {
          throw new FederationHubError("token_not_unused", error.message);
        }
        throw error;
      }
      await this.#store.put(tokenKey(validName), encode(next.toJSON()));
      return next.view(now);
    });
  }

  async listMembers(): Promise<ServeMember[]> {
    return (await this.#members.list()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  }

  async getMember(name: string): Promise<ServeMember | null> {
    return await this.#members.get(memberName(name).value);
  }

  /** marks the record removed, then drops the credential, so a crash between leaves a removed member */
  async removeMember(name: string): Promise<ServeMember> {
    const validName = memberName(name);
    return await this.#tail.run("member_remove", async () => {
      const existing = await this.#members.get(validName.value);
      if (existing === null || existing.role === "hub") {
        throw new FederationHubError(
          "not_found",
          `No member named '${validName.value}'; swamp serve member list shows the members`,
        );
      }
      const now = this.#now();
      const { member, changed } = existing.remove(now);
      if (changed) {
        await this.#run(validName.value, {
          method: "remove",
          inputs: { removedAt: new Date(now).toISOString() },
        });
      }
      await this.#store.delete(credentialKey(member.memberId));
      await this.#deleteShares(
        (shares) => shares.filter((s) => s.memberId === member.memberId),
        validName.value,
      );
      return member;
    });
  }

  // a failure here leaves the shares to the next sweep, which deletes any whose instance is gone
  async #deleteShares(
    pick: (shares: StoredShare[]) => StoredShare[],
    memberName?: string,
  ): Promise<number | undefined> {
    const shares = this.#shares;
    if (shares === undefined) return undefined;
    try {
      const doomed = pick(await shares.records.list(memberName));
      await shares.records.delete(doomed);
      return doomed.length;
    } catch (error) {
      logger.warn("Shares not deleted: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /**
   * the token is spent before anything else is written, so it is never
   * reusable; a replay re-credentials the member that token created and no other
   */
  join(
    presented: unknown,
    joinId: string,
    fingerprint: Fingerprint,
  ): Promise<JoinOutcome> {
    const name = joinTokenNameOf(presented);
    if (name === undefined) {
      return Promise.resolve({ kind: "invalid-token" });
    }
    return this.#tail.run("member_join", async () => {
      const now = this.#now();
      const use = JoinToken.use(
        await this.#readToken(name),
        presented,
        joinId,
        crypto.randomUUID(),
        now,
      );
      if (use.kind === "refused") return { kind: "invalid-token" };
      if (use.kind === "replay") {
        return await this.#replay(
          name,
          use.memberId,
          use.admitted,
          fingerprint,
          now,
        );
      }
      const memberId = use.token.memberId!;
      const roster = new MemberRoster(
        await this.#members.list(),
        this.hubName,
      );
      if (roster.isNameTaken(name)) {
        return { kind: "name-taken", memberName: name.value };
      }
      await this.#store.put(tokenKey(name), encode(use.token.toJSON()));
      return await this.#admit(name, memberId, fingerprint, now, false);
    });
  }

  // a hub that stopped before writing the member record finishes that join
  // here; once admitted, a missing record was deleted and stays gone
  async #replay(
    name: MemberName,
    memberId: string,
    admitted: boolean,
    fingerprint: Fingerprint,
    now: number,
  ): Promise<JoinOutcome> {
    const existing = await this.#members.get(name.value);
    if (existing === null) {
      if (admitted) return { kind: "invalid-token" };
      const roster = new MemberRoster(
        await this.#members.list(),
        this.hubName,
      );
      if (roster.isNameTaken(name)) return { kind: "invalid-token" };
      return await this.#admit(name, memberId, fingerprint, now, true);
    }
    if (
      existing.memberId !== memberId || existing.role !== "member" ||
      existing.isRemoved
    ) {
      return { kind: "invalid-token" };
    }
    const credential = await this.#issueCredential(name, memberId);
    // a join whose admittedAt write failed gets it now
    await this.#markAdmitted(name, now);
    return {
      kind: "joined",
      memberId,
      memberName: name.value,
      credential: credential.toWire(),
      replayed: true,
    };
  }

  async #admit(
    name: MemberName,
    memberId: string,
    fingerprint: Fingerprint,
    now: number,
    replayed: boolean,
  ): Promise<JoinOutcome> {
    const credential = await this.#issueCredential(name, memberId);
    await this.#run(name.value, {
      method: "join",
      inputs: {
        memberId,
        role: "member",
        fingerprint: fingerprint.toJSON() as unknown as Record<
          string,
          unknown
        >,
        joinedAt: new Date(now).toISOString(),
      },
    });
    await this.#markAdmitted(name, now);
    return {
      kind: "joined",
      memberId,
      memberName: name.value,
      credential: credential.toWire(),
      replayed,
    };
  }

  async #markAdmitted(name: MemberName, now: number): Promise<void> {
    const token = await this.#readToken(name);
    if (token === null || token.state !== "used") return;
    const admitted = token.admit(now);
    if (admitted !== token) {
      await this.#store.put(tokenKey(name), encode(admitted.toJSON()));
    }
  }

  // replaces any earlier credential, so only the newest one checks in
  async #issueCredential(
    name: MemberName,
    memberId: string,
  ): Promise<MemberCredential> {
    const credential = MemberCredential.issue(memberId);
    await this.#store.put(
      credentialKey(memberId),
      encode({ hash: credential.hash(), memberName: name.value }),
    );
    return credential;
  }

  /** shares, when given, is the instance's whole list: a stored share left out of it is withdrawn */
  async checkIn(
    credential: MemberCredential,
    instanceId: InstanceId,
    fingerprint: Fingerprint,
    shares?: ReadonlyMap<string, ShareDigest>,
  ): Promise<CheckInOutcome> {
    const stored = await this.#readCredential(credential.memberId);
    if (stored === null || !credential.verify(stored.hash)) {
      return { kind: "unauthorized" };
    }
    // read before the tail: a declaration read walks the disk and must not hold up other federation writes
    const accepted = shares === undefined
      ? undefined
      : await this.#acceptedFor(shares);
    return await this.#tail.run("member_check_in", async () => {
      const member = await this.#members.get(stored.memberName);
      if (
        member === null || member.memberId !== credential.memberId ||
        member.role !== "member"
      ) {
        return { kind: "unauthorized" };
      }
      const now = this.#now();
      const result = member.checkIn(instanceId, fingerprint, now);
      if (!result.ok) {
        return result.refusal === "removed"
          ? { kind: "unauthorized" }
          : { kind: "instance-limit" };
      }
      const seen: SeenRecord = { at: now, runtime: fingerprint.runtime() };
      await this.#store.put(seenKey(member.memberId, instanceId), encode(seen));
      if (result.changed) {
        await this.#run(member.name, {
          method: "record",
          inputs: { record: result.member.toJSON() },
        });
      }
      const wantShares = shares === undefined
        ? []
        : await this.#reconcileShares(
          result.member,
          instanceId,
          shares,
          accepted ?? new Map(),
        );
      return { kind: "checked-in", changed: result.changed, wantShares };
    });
  }

  // an empty map wants nothing, so only a share actually sent costs a declaration read
  async #acceptedFor(
    sent: ReadonlyMap<string, ShareDigest>,
  ): Promise<ReadonlyMap<string, number>> {
    const shares = this.#shares;
    if (shares === undefined || sent.size === 0) return new Map();
    try {
      return await shares.accepted();
    } catch (error) {
      logger.warn("Share declarations not read; no share is wanted: {error}", {
        error: errorText(error),
      });
      return new Map();
    }
  }

  // a share failure never fails the check-in: the member asks again on its next one
  async #reconcileShares(
    member: ServeMember,
    instanceId: InstanceId,
    sent: ReadonlyMap<string, ShareDigest>,
    accepted: ReadonlyMap<string, number>,
  ): Promise<string[]> {
    const shares = this.#shares;
    if (shares === undefined) return [];
    try {
      const stored = (await shares.records.list(member.name)).filter((s) =>
        s.memberId === member.memberId && s.instanceId === instanceId.value
      );
      const want: string[] = [];
      for (const [name, digest] of sent) {
        if (!accepted.has(name)) continue;
        const held = stored.find((s) => s.share === name);
        if (
          held === undefined || held.digest !== digest.value || held.withdrawn
        ) {
          want.push(name);
        }
      }
      for (const held of stored) {
        if (held.withdrawn || sent.has(held.share)) continue;
        await shares.records.run(member.name, {
          method: "withdraw",
          inputs: { instanceId: instanceId.value, share: held.share },
        });
      }
      return want.sort();
    } catch (error) {
      logger.warn("Shares of member {name} not reconciled: {error}", {
        name: member.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  get sharesEnabled(): boolean {
    return this.#shares !== undefined;
  }

  /** a hub built without shares keeps none to list */
  async listShares(memberName?: string): Promise<StoredShare[]> {
    if (this.#shares === undefined) return [];
    return await this.#shares.records.list(memberName);
  }

  async readShare(
    memberName: string,
    dataName: string,
    version?: number,
  ): Promise<StoredShareRead | null> {
    if (this.#shares === undefined) return null;
    return await this.#shares.records.read(memberName, dataName, version);
  }

  /** the byte cap of a share an extension installed on this hub declares; undefined for any other */
  async acceptedShareCap(share: ShareName): Promise<number | undefined> {
    if (this.#shares === undefined) return undefined;
    return (await this.#shares.accepted()).get(share.value);
  }

  /** read before an upload's body, so a refused caller never sends its document */
  async authorizeShare(
    credential: MemberCredential,
    instanceId: InstanceId,
    share: ShareName,
  ): Promise<ShareAuthorization> {
    const bound = await this.#bindInstance(credential, instanceId);
    if (bound.kind !== "bound") return bound;
    const maxBytes = await this.acceptedShareCap(share);
    if (maxBytes === undefined) return { kind: "not-accepted" };
    return { kind: "authorized", memberName: bound.member.name, maxBytes };
  }

  /** every check is repeated under the tail, so a member removed meanwhile writes nothing */
  async storeShare(
    credential: MemberCredential,
    instanceId: InstanceId,
    share: ShareName,
    digest: ShareDigest,
    document: unknown,
  ): Promise<ShareStoreOutcome> {
    const shares = this.#shares;
    if (shares === undefined) return { kind: "not-accepted" };
    if (!await this.#credentialHolds(credential)) {
      return { kind: "unauthorized" };
    }
    return await this.#tail.run("member_share", async () => {
      const bound = await this.#bindInstance(credential, instanceId);
      if (bound.kind !== "bound") return bound;
      if (await this.acceptedShareCap(share) === undefined) {
        return { kind: "not-accepted" };
      }
      const member = bound.member;
      const stored = (await shares.records.list(member.name)).find((s) =>
        s.memberId === member.memberId && s.instanceId === instanceId.value &&
        s.share === share.value
      );
      const changed = stored === undefined || stored.digest !== digest.value ||
        stored.withdrawn;
      if (changed) {
        await shares.records.run(member.name, {
          method: "store",
          inputs: {
            memberId: member.memberId,
            instanceId: instanceId.value,
            share: share.value,
            digest: digest.value,
            receivedAt: new Date(this.#now()).toISOString(),
            document,
          },
        });
      }
      return { kind: "stored", memberName: member.name, changed };
    });
  }

  /** reads only the credential record, so a node whose member records lag never refuses a real member */
  async verifyCredential(credential: MemberCredential): Promise<boolean> {
    return await this.#credentialHolds(credential);
  }

  async #credentialHolds(credential: MemberCredential): Promise<boolean> {
    const stored = await this.#readCredential(credential.memberId);
    return stored !== null && credential.verify(stored.hash);
  }

  // the security boundary of shares: a credential reaches only its own member's recorded instances
  async #bindInstance(
    credential: MemberCredential,
    instanceId: InstanceId,
  ): Promise<
    | { readonly kind: "bound"; readonly member: ServeMember }
    | { readonly kind: "unauthorized" | "unknown-instance" }
  > {
    const stored = await this.#readCredential(credential.memberId);
    if (stored === null || !credential.verify(stored.hash)) {
      return { kind: "unauthorized" };
    }
    const member = await this.#members.get(stored.memberName);
    if (
      member === null || member.memberId !== credential.memberId ||
      member.role !== "member" || member.isRemoved
    ) {
      return { kind: "unauthorized" };
    }
    if (!member.instanceIds().includes(instanceId.value)) {
      return { kind: "unknown-instance" };
    }
    return { kind: "bound", member };
  }

  /** the hub's own record, listing the leader's instance: written by the leader only, and only on change */
  upsertSelf(
    fingerprint: Fingerprint,
    instanceId?: InstanceId,
  ): Promise<{ changed: boolean }> {
    return this.#tail.run("hub_record", async () => {
      let existing = await this.#members.get(this.hubName);
      let created = false;
      if (existing === null || existing.isRemoved) {
        await this.#run(this.hubName, {
          method: "join",
          inputs: {
            memberId: crypto.randomUUID(),
            role: "hub",
            fingerprint: fingerprint.toJSON() as unknown as Record<
              string,
              unknown
            >,
            joinedAt: new Date(this.#now()).toISOString(),
          },
        });
        created = true;
        existing = await this.#members.get(this.hubName);
        if (existing === null || instanceId === undefined) {
          return { changed: true };
        }
      }
      if (existing.role !== "hub") {
        logger.warn(
          "A member holds the hub's name {name}; the hub's own record is not written",
          { name: this.hubName },
        );
        return { changed: false };
      }
      let { member, changed } = existing.withFingerprint(fingerprint);
      if (instanceId !== undefined) {
        const listed = member.withHubInstance(instanceId, this.#now());
        member = listed.member;
        changed ||= listed.changed;
      }
      if (changed) {
        await this.#run(this.hubName, {
          method: "record",
          inputs: { record: member.toJSON() },
        });
      }
      return { changed: changed || created };
    });
  }

  /** the leader's own check-in; false until the hub's own record exists */
  recordSelfSeen(
    instanceId: InstanceId,
    runtime: FingerprintRuntime,
  ): Promise<boolean> {
    return this.#tail.run("hub_seen", async () => {
      const self = await this.#members.get(this.hubName);
      if (self === null || self.isRemoved || self.role !== "hub") return false;
      const seen: SeenRecord = { at: this.#now(), runtime };
      const own = seenKey(self.memberId, instanceId);
      await this.#store.put(own, encode(seen));
      // one hub instance: a restart or a new leader takes over the hub's presence
      for (const key of await this.#store.list(seenKey(self.memberId))) {
        if (key !== own) await this.#store.delete(key);
      }
      return true;
    });
  }

  /** each member's last check-ins by memberId, or only that member's */
  async sightings(memberId?: string): Promise<Map<string, MemberSighting[]>> {
    const prefix = memberId === undefined
      ? SEEN_PREFIX
      : `${SEEN_PREFIX}${memberIdSegment(memberId)}/`;
    const byMember = new Map<string, MemberSighting[]>();
    for (const { key, seen } of await this.#readAllSeen(prefix)) {
      const parsed = parseSeenKey(key);
      if (parsed === undefined || seen === undefined) continue;
      const list = byMember.get(parsed.memberId) ?? [];
      list.push({
        instanceId: parsed.instanceId,
        at: seen.at,
        runtime: seen.runtime ?? null,
      });
      byMember.set(parsed.memberId, list);
    }
    return byMember;
  }

  /** derives every member's status from its check-ins and drops what is past INSTANCE_TTL_MS */
  sweep(): Promise<SweepReport> {
    return this.#tail.run("member_sweep", async () => {
      const now = this.#now();
      const seenByMember = new Map<string, Map<string, number>>();
      const keysByMember = new Map<string, Map<string, string>>();
      let seenKeysDeleted = 0;
      const drop = async (key: string) => {
        await this.#store.delete(key);
        seenKeysDeleted++;
      };
      for (
        const { key, seen: record } of await this.#readAllSeen(SEEN_PREFIX)
      ) {
        const parsed = parseSeenKey(key);
        if (parsed === undefined) continue;
        const at = record?.at;
        if (at === undefined || now - at >= INSTANCE_TTL_MS) {
          await drop(key);
          continue;
        }
        const seen = seenByMember.get(parsed.memberId) ?? new Map();
        seen.set(parsed.instanceId, at);
        seenByMember.set(parsed.memberId, seen);
        const keys = keysByMember.get(parsed.memberId) ?? new Map();
        keys.set(parsed.instanceId, key);
        keysByMember.set(parsed.memberId, keys);
      }
      let membersWritten = 0;
      const live = new Set<string>();
      const liveInstances = new Map<string, Set<string>>();
      const members = await this.#members.list();
      await this.#deleteOrphanedCredentials();
      for (const member of members) {
        // the hub's own keys stay until the TTL; its status is not derived
        if (!member.isRemoved && member.role === "hub") {
          live.add(member.memberId);
        }
        if (member.isRemoved || member.role !== "member") continue;
        live.add(member.memberId);
        const result = member.applySeen(
          seenByMember.get(member.memberId) ?? new Map(),
          now,
        );
        liveInstances.set(
          member.memberId,
          new Set(result.member.instanceIds()),
        );
        if (result.changed) {
          await this.#run(member.name, {
            method: "record",
            inputs: { record: result.member.toJSON() },
          });
          membersWritten++;
        }
        const keys = keysByMember.get(member.memberId);
        for (const instanceId of result.prunedInstanceIds) {
          const key = keys?.get(instanceId);
          if (key !== undefined) await drop(key);
        }
      }
      for (const [memberId, keys] of keysByMember) {
        if (live.has(memberId)) continue;
        for (const key of keys.values()) await drop(key);
      }
      // a share lives as long as its instance is in its member's record
      const sharesDeleted = await this.#deleteShares((shares) =>
        shares.filter((s) =>
          !(liveInstances.get(s.memberId)?.has(s.instanceId) ?? false)
        )
      );
      return {
        membersWritten,
        seenKeysDeleted,
        ...(sharesDeleted !== undefined ? { sharesDeleted } : {}),
      };
    });
  }

  // a removal interrupted before its credential delete leaves one that still verifies; ids are never reused.
  // Only a record read and found removed or replaced deletes: a record that cannot be read keeps its credential.
  async #deleteOrphanedCredentials(): Promise<void> {
    let keys: string[];
    try {
      keys = await this.#store.list(CREDENTIALS_PREFIX);
      this.#sweepFailures.delete(CREDENTIALS_PREFIX);
    } catch (error) {
      this.#warnSweepFailure(
        CREDENTIALS_PREFIX,
        error,
        () =>
          logger.warn("Member credentials not listed for clean-up: {error}", {
            error: errorText(error),
          }),
      );
      return;
    }
    for (const key of this.#sweepFailures.keys()) {
      if (key !== CREDENTIALS_PREFIX && !keys.includes(key)) {
        this.#sweepFailures.delete(key);
      }
    }
    for (const key of keys) {
      const memberId = key.slice(CREDENTIALS_PREFIX.length);
      if (normalizedUuid(memberId) !== memberId) continue;
      try {
        await this.#deleteIfOrphaned(key, memberId);
        this.#sweepFailures.delete(key);
      } catch (error) {
        this.#warnSweepFailure(key, error, () =>
          logger.warn(
            "Member credential {memberId} kept; it could not be checked: {error}",
            { memberId, error: errorText(error) },
          ));
      }
    }
  }

  async #deleteIfOrphaned(key: string, memberId: string): Promise<void> {
    const stored = await this.#readCredential(memberId);
    if (stored === null) return;
    const member = await this.#members.get(stored.memberName);
    if (member === null) return;
    if (member.isRemoved || member.memberId !== memberId) {
      await this.#store.delete(key);
    }
  }

  // the sweep runs every 30 s, so one failure is logged once until its error changes
  #warnSweepFailure(key: string, error: unknown, warn: () => void): void {
    const text = errorText(error);
    if (this.#sweepFailures.get(key) === text) return;
    this.#sweepFailures.set(key, text);
    warn();
  }

  async #readToken(name: MemberName): Promise<JoinToken | null> {
    const bytes = await this.#store.get(tokenKey(name));
    if (bytes === null) return null;
    try {
      return JoinToken.fromJSON(decode(bytes));
    } catch {
      logger.warn("Skipping an unreadable join token record for {name}", {
        name: name.value,
      });
      return null;
    }
  }

  async #readCredential(
    memberId: string,
  ): Promise<z.infer<typeof CredentialRecordSchema> | null> {
    const bytes = await this.#store.get(credentialKey(memberId));
    if (bytes === null) return null;
    try {
      return CredentialRecordSchema.parse(decode(bytes));
    } catch {
      return null;
    }
  }

  async #readAllSeen(
    prefix: string,
  ): Promise<{ key: string; seen: SeenRecord | undefined }[]> {
    const keys = (await this.#store.list(prefix)).filter((key) =>
      parseSeenKey(key) !== undefined
    );
    return await mapBounded(keys, SEEN_READ_CONCURRENCY, async (key) => ({
      key,
      seen: await this.#readSeen(key),
    }));
  }

  async #readSeen(key: string): Promise<SeenRecord | undefined> {
    const bytes = await this.#store.get(key);
    if (bytes === null) return undefined;
    try {
      return SeenRecordSchema.parse(decode(bytes));
    } catch {
      return undefined;
    }
  }
}
