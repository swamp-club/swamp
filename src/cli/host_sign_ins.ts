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
import type { HostConfig } from "../serve/host/host_config.ts";
import { startSignInRenewal } from "../serve/host/sign_in_renewal.ts";
import {
  ensureRootSignIn,
  ownRootMark,
  type RootSignInOptions,
} from "./local_root_sign_in.ts";

export interface HostSignIns {
  /** the caller holds the host's lock and the root's serve has not started */
  repair(rootFolder: string): Promise<void>;
  /** renews through the running root until the returned function is called */
  start(rootFolder: string | null): () => Promise<void>;
}

/** keeps the sign-in of a root swamp serve local up made; any other root's is never touched */
export function hostSignIns(options: {
  readonly config: Pick<HostConfig, "stateDir" | "address">;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly logger: Pick<Logger, "warn">;
  readonly tokens?: RootSignInOptions["tokens"];
}): HostSignIns {
  const { config: { stateDir, address }, logger } = options;
  const warn = (error: unknown) =>
    logger.warn(
      "The sign-in to this host's root was not renewed; swamp serve local status says when it ends: {error}",
      { error },
    );
  const ensure = async (
    rootFolder: string,
    target: RootSignInOptions["target"],
  ) => {
    const mark = await ownRootMark(stateDir, rootFolder);
    if (mark?.signIn === undefined) return;
    await ensureRootSignIn(mark.signIn.username, {
      stateDir,
      rootFolder,
      address,
      target,
      childEnv: options.childEnv,
      cwd: options.cwd,
      logger,
      tokens: options.tokens,
    });
  };
  return {
    async repair(rootFolder) {
      try {
        await ensure(rootFolder, { kind: "folder", folder: rootFolder });
      } catch (error) {
        warn(error);
      }
    },
    start(rootFolder) {
      if (rootFolder === null) return () => Promise.resolve();
      return startSignInRenewal({
        signIn: async () =>
          (await ownRootMark(stateDir, rootFolder))?.signIn ?? null,
        renew: () => ensure(rootFolder, { kind: "server", address }),
        now: () => new Date(),
        warn,
      });
    },
  };
}
