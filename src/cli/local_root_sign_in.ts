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

import type { Logger } from "@logtape/logtape";
import { UserError } from "../domain/errors.ts";
import type { LocalServeMark } from "../domain/serve/local_serve.ts";
import { FileLock } from "../infrastructure/persistence/file_lock.ts";
import { LocalServeMarkFileRepository } from "../infrastructure/persistence/local_serve_mark_file.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import { realPathOrSelf } from "../libswamp/workspace/workspace_store.ts";
import {
  ensureLocalSignIn,
  type LocalSignInOutcome,
  type RootTokens,
} from "../serve/host/local_sign_in.ts";
import {
  rootTokenCommands,
  type RootTokenTarget,
} from "../serve/root_token_commands.ts";
import { ROOT_WORKSPACE_NAME } from "../serve/host/root_workspace.ts";

const SIGN_IN_LOCK_KEY = ".local-sign-in.lock";
// a renewal is a few swamp commands, each bounded by its own timeout
const SIGN_IN_LOCK_WAIT_MS = 120_000;

export interface RootSignInOptions {
  readonly stateDir: string;
  /** the root's folder, by its real path */
  readonly rootFolder: string;
  readonly address: string;
  readonly target: RootTokenTarget;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly logger: Pick<Logger, "warn">;
  /** for tests: runs swamp access token when absent */
  readonly tokens?: (target: RootTokenTarget) => RootTokens;
}

/** the mark of a root that swamp serve local up made, or null for any other root */
export async function ownRootMark(
  stateDir: string,
  rootFolder: string,
): Promise<LocalServeMark | null> {
  const read = await new LocalServeMarkFileRepository(stateDir).find(
    ROOT_WORKSPACE_NAME,
  );
  if (read.kind === "unreadable") throw new UserError(read.reason);
  if (read.kind === "absent") return null;
  // up writes the mark before the folder exists, so by whatever path it then had
  return await realPathOrSelf(read.mark.folder) === rootFolder
    ? read.mark
    : null;
}

/** one at a time over every process: two at once would revoke each other's token */
export async function ensureRootSignIn(
  username: string,
  options: RootSignInOptions,
): Promise<LocalSignInOutcome> {
  const { stateDir, address, logger } = options;
  const lock = new FileLock(stateDir, {
    lockKey: SIGN_IN_LOCK_KEY,
    maxWaitMs: SIGN_IN_LOCK_WAIT_MS,
  });
  await lock.acquire();
  try {
    const credentials = new FileServerCredentialRepository({ fileOnly: true });
    const outcome = await ensureLocalSignIn(address, username, {
      tokens: options.tokens?.(options.target) ??
        rootTokenCommands(options.target, {
          env: options.childEnv,
          cwd: options.cwd,
        }),
      listProvesStored: options.target.kind === "server",
      stored: () => credentials.get(address),
      store: (credential) => credentials.save(credential),
      now: () => new Date(),
      newId: () => crypto.randomUUID().slice(0, 8),
      warnNotRevoked: (name, error) =>
        logger.warn(
          "The earlier sign-in {name} was not revoked, so it stays valid until it expires: {error}",
          { name, error },
        ),
    });
    if (outcome.kind !== "not-ours") {
      const { createdAt, expiresAt } = outcome;
      await new LocalServeMarkFileRepository(stateDir).save({
        name: ROOT_WORKSPACE_NAME,
        folder: options.rootFolder,
        installedService: false,
        signIn: { username, createdAt, expiresAt },
      });
    }
    return outcome;
  } finally {
    await lock.release();
  }
}

/** a running root answers only a sign-in it still accepts, and one that starts makes a new one */
export async function renewThroughRoot(
  username: string,
  options: Omit<RootSignInOptions, "target">,
): Promise<LocalSignInOutcome> {
  try {
    return await ensureRootSignIn(username, {
      ...options,
      target: { kind: "server", address: options.address },
    });
  } catch (error) {
    const failure = new UserError(
      `Your sign-in to the serve host at ${options.address} could not be checked or renewed: ${
        error instanceof Error ? error.message : String(error)
      }\nTo make a new one, run swamp serve host stop, then swamp serve local up. That also stops the host's other workspaces until it is up again.`,
      "local_sign_in_refused",
    );
    failure.cause = error;
    throw failure;
  }
}
