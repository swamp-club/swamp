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

import { SignInCodeStore } from "../domain/access/sign_in_code.ts";
import { UserError } from "../domain/errors.ts";
import {
  createHostedWorkspaceDeps,
  type HostedWorkspaceDeps,
  type HostedWorkspacePlacement,
  type HostedWorkspaceRootAccess,
} from "../libswamp/hosted_workspace/deps.ts";
import {
  HOST_ADDRESS_FLAG,
  HOST_CONSOLE_FLAG,
  HOST_WORKSPACES_DIR_FLAG,
} from "./host/serve_process.ts";
import { hostedWorkspaceAddress } from "./host/workspace_path.ts";
import { hostConfiguredParent } from "./host/workspace_registration.ts";
import { withWorkspaceCreateLock } from "../libswamp/workspace/deps.ts";
import type { HostedRegistryDeps } from "../libswamp/workspace/hosted_registration.ts";
import { childHostedWorkspaceProvisioner } from "./workspace_provision_process.ts";
import {
  probeHostProcess,
  processStartedAt,
} from "../infrastructure/persistence/host_record_file.ts";
import { readHostStatusRecord } from "./host/host_status.ts";
import { hostGetData } from "./host/host_summary.ts";
import { createWorkspaceLogReader } from "./host/workspace_log_reader.ts";
import type { HostGetData } from "./protocol.ts";

/** what a host's root answers workspace requests with */
export interface HostRootWorkspaces {
  readonly services: HostedWorkspaceDeps;
  /** read per request: a reload changes the lists and the name cache */
  readonly rootAccess: () => HostedWorkspaceRootAccess;
  /** in this process alone: only it holds the folder, and the root's address routes here */
  readonly signInCodes: SignInCodeStore;
  /** a gated host's root, whose page is the host console */
  readonly console: boolean;
  /** a console root's only: an ungated root answers no host request */
  readonly hostRecord?: () => Promise<HostGetData>;
}

// a hand-started root may carry these; they would point the provisioner at another repo
const PROVISION_DROPPED_NAMES: ReadonlySet<string> = new Set([
  "SWAMP_REPO_DIR",
  "SWAMP_DATASTORE",
]);

/**
 * undefined for a serve the host did not start as its root; `env` is the root's
 * own, and `workspaceStore` is called only for a root
 */
export function hostRootWorkspaces(
  flags: {
    readonly dir?: string;
    readonly address?: string;
    readonly console?: boolean;
    /** the root's own repo, never listed as one of its workspaces */
    readonly repoDir?: string;
  },
  env: Readonly<Record<string, string>>,
  rootAccess: () => HostedWorkspaceRootAccess,
  workspaceStore: () => HostedRegistryDeps,
  /** called only for a root */
  placement: () => HostedWorkspacePlacement,
): HostRootWorkspaces | undefined {
  const { dir, address } = flags;
  if (dir === undefined && address === undefined) {
    if (flags.console) {
      throw new UserError(
        `${HOST_CONSOLE_FLAG} is given with ${HOST_WORKSPACES_DIR_FLAG} and ${HOST_ADDRESS_FLAG}, by the host to its root.`,
      );
    }
    return undefined;
  }
  if (!dir || !address) {
    throw new UserError(
      `${HOST_WORKSPACES_DIR_FLAG} and ${HOST_ADDRESS_FLAG} are given together, by the host to its root.`,
    );
  }
  return {
    services: createHostedWorkspaceDeps({
      workspacesDir: dir,
      placement: placement(),
      provisioner: childHostedWorkspaceProvisioner(provisionEnv(env)),
      addressOf: (name) => hostedWorkspaceAddress(address, name),
      workspaceStore: workspaceStore(),
      rootRepo: flags.repoDir ?? null,
      attachedStart: flags.console === true,
      ...(flags.console === true
        ? { logs: createWorkspaceLogReader(dir) }
        : {}),
    }),
    rootAccess,
    signInCodes: new SignInCodeStore(),
    console: flags.console === true,
    ...(flags.console === true
      ? {
        hostRecord: async () =>
          hostGetData(
            await readHostStatusRecord(dir, probeHostProcess),
            Date.now(),
            processStartedAt,
          ),
      }
      : {}),
  };
}

/** where a root creates, as swamp workspace create would */
export function hostWorkspacePlacement(dirs: {
  readonly dataDir: string;
  readonly configDir: string;
}): HostedWorkspacePlacement {
  return {
    configuredParent: hostConfiguredParent(dirs.configDir),
    withCreateLock: (name, fn) =>
      withWorkspaceCreateLock(dirs.dataDir, name, fn),
  };
}

export function provisionEnv(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  // Windows spells names in any case
  return Object.fromEntries(
    Object.entries(env).filter(([name]) =>
      !PROVISION_DROPPED_NAMES.has(name.toUpperCase())
    ),
  );
}
