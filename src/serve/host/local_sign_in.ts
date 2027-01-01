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

import type { ServerCredential } from "../../domain/auth/server_credential.ts";
import {
  type LocalSignInDates,
  tokenNeedsRenewal,
} from "../../domain/serve/local_serve.ts";

const TOKEN_NAME_PREFIX = "local-";

export interface RootToken {
  readonly name: string;
  readonly principalId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: string;
}

/** the root's tokens, reached in its folder before it starts or through it once it runs */
export interface RootTokens {
  list(): Promise<readonly RootToken[]>;
  mint(name: string, principalId: string): Promise<void>;
  /** the whole credential, <name>.<secret> */
  reveal(name: string): Promise<string>;
  revoke(name: string): Promise<void>;
}

export interface LocalSignInDeps {
  readonly tokens: RootTokens;
  /** the root answered with the stored token, so its secret is known to be right */
  readonly listProvesStored: boolean;
  /** only the entry of the host's own address is read or written */
  readonly stored: () => Promise<ServerCredential | null>;
  readonly store: (credential: ServerCredential) => Promise<void>;
  readonly now: () => Date;
  readonly newId: () => string;
  /** an old token that stays valid until it expires; the new one is already stored */
  readonly warnNotRevoked: (name: string, error: unknown) => void;
}

export type LocalSignInOutcome =
  | ({ readonly kind: "current" | "renewed" } & LocalSignInDates)
  /** the stored sign-in is not one this made, so it is the user's to renew */
  | { readonly kind: "not-ours" };

export function isLocalTokenName(name: string): boolean {
  return name.startsWith(TOKEN_NAME_PREFIX);
}

/**
 * mint, store, revoke, in that order: a crash after any step leaves a stored
 * token the root accepts, where a rotate would end it before the new one is kept
 */
export async function ensureLocalSignIn(
  address: string,
  username: string,
  deps: LocalSignInDeps,
): Promise<LocalSignInOutcome> {
  const principalId = `user:${username}`;
  const stored = await deps.stored();
  if (stored !== null && !isLocalTokenName(stored.tokenName)) {
    return { kind: "not-ours" };
  }
  const active = (await deps.tokens.list()).filter((token) =>
    isLocalTokenName(token.name) && token.principalId === principalId &&
    token.state === "active"
  );
  const current = active.find((token) => token.name === stored?.tokenName);
  if (
    current !== undefined && !tokenNeedsRenewal(current, deps.now()) &&
    (deps.listProvesStored ||
      await deps.tokens.reveal(current.name) === stored?.token)
  ) {
    await revokeOthers(active, current.name, deps);
    return { kind: "current", ...datesOf(current) };
  }

  const name = `${TOKEN_NAME_PREFIX}${deps.newId()}`;
  await deps.tokens.mint(name, principalId);
  const token = await deps.tokens.reveal(name);
  const minted = (await deps.tokens.list()).find((t) => t.name === name);
  if (minted === undefined) {
    throw new Error(`The root does not list the token ${name} it just minted.`);
  }
  await deps.store({
    serverUrl: address,
    tokenName: name,
    token,
    principalId,
    obtainedAt: deps.now().toISOString(),
  });
  await revokeOthers(active, name, deps);
  return { kind: "renewed", ...datesOf(minted) };
}

function datesOf({ createdAt, expiresAt }: RootToken): LocalSignInDates {
  return { createdAt, expiresAt };
}

/** also ends what a crash between store and revoke, or between mint and store, left */
async function revokeOthers(
  active: readonly RootToken[],
  keep: string,
  deps: LocalSignInDeps,
): Promise<void> {
  for (const token of active) {
    if (token.name === keep) continue;
    try {
      await deps.tokens.revoke(token.name);
    } catch (error) {
      deps.warnNotRevoked(token.name, error);
    }
  }
}
