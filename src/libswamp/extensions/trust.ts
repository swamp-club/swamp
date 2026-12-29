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
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { AuthRepository } from "../../infrastructure/persistence/auth_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import type { ExtensionInstallPolicy } from "../../domain/extensions/extension_install_policy.ts";
import {
  EXTENSION_INSTALL_POLICY_MODES,
  type ExtensionInstallPolicyMode,
} from "../../domain/repo/repo_marker_schema.ts";
import { UserError } from "../../domain/errors.ts";
import type { SwampError } from "../errors.ts";

/**
 * only the first-party swamp collective is trusted by default; every other
 * collective, even one the user belongs to, must be trusted explicitly before
 * its extensions auto-resolve.
 */
export const DEFAULT_TRUSTED: string[] = ["swamp"];

/** no_extensions is not proof of absence: the registry hides private collectives */
export type CollectiveRegistryCheck = "found" | "no_extensions" | "unavailable";

export interface TrustModifyData {
  action: "added" | "removed";
  collective: string;
  trustedCollectives: string[];
  registryCheck?: CollectiveRegistryCheck;
}

export type TrustModifyEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: TrustModifyData }
  | { kind: "error"; error: SwampError };

/**
 * membership collectives from cached auth are trusted only when
 * trustMemberCollectives is true; otherwise only the explicit list resolves, so
 * a compromised member collective cannot silently auto-resolve into a repo.
 */
export function resolveTrustedCollectives(
  marker: RepoMarkerData | null,
  authCollectives?: string[],
): string[] {
  const explicit = marker?.trustedCollectives ?? DEFAULT_TRUSTED;

  if (
    marker?.trustMemberCollectives === true &&
    authCollectives &&
    authCollectives.length > 0
  ) {
    return [...new Set([...explicit, ...authCollectives])];
  }

  return explicit;
}

/** an unrecognised value refuses rather than reading as off */
export function installPolicyMode(
  marker: RepoMarkerData | null,
): ExtensionInstallPolicyMode {
  const value: unknown = marker?.extensionInstallPolicy;
  if (value === undefined || value === null) return "off";
  if (
    typeof value === "string" &&
    (EXTENSION_INSTALL_POLICY_MODES as readonly string[]).includes(value)
  ) {
    return value as ExtensionInstallPolicyMode;
  }
  throw new UserError(
    `extensionInstallPolicy in .swamp.yaml is ${
      JSON.stringify(value)
    }; it must be one of: ${EXTENSION_INSTALL_POLICY_MODES.join(", ")}.`,
  );
}

/** null when the repository has not opted in; every explicit install honours it */
export function installPolicyFromMarker(
  marker: RepoMarkerData | null,
  authCollectives?: string[],
): ExtensionInstallPolicy | null {
  if (installPolicyMode(marker) !== "trusted") return null;
  return {
    mode: "trusted",
    allowedCollectives: resolveTrustedCollectives(marker, authCollectives),
  };
}

/** read per install, so a changed setting applies to the next install without a restart */
export async function resolveExtensionInstallPolicy(
  repoDir: string,
): Promise<ExtensionInstallPolicy | null> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  if (installPolicyMode(marker) !== "trusted") return null;
  let authCollectives: string[] | undefined;
  try {
    authCollectives = (await new AuthRepository().load())?.collectives;
  } catch {
    // an unreadable auth file trusts fewer collectives, never more
  }
  return installPolicyFromMarker(marker, authCollectives);
}
