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

import type { HostRecordView } from "./attached_start.ts";
import type { HostedWorkspace } from "./hosted_workspace.ts";
import { parseWorkspaceName } from "../workspace/workspace_name.ts";

/** what a repo's serve.yaml says of sign-in; a missing file and a missing mode both run as none */
export type ServeAuthFound =
  | { readonly kind: "no-file" }
  | { readonly kind: "no-mode" }
  | { readonly kind: "mode"; readonly mode: "none" | "token" | "oauth" }
  | { readonly kind: "unreadable"; readonly reason: string };

export type ServeAuthVerdict =
  | { readonly kind: "keep"; readonly mode: "token" | "oauth" }
  /** only where no file exists, so nothing the user wrote is changed */
  | { readonly kind: "write-token" }
  | {
    readonly kind: "refuse";
    readonly why: "none" | "unreadable";
    readonly detail: string | null;
  };

/** `ours` is false for a root that exists already: other workspaces depend on its sign-in */
export function serveAuthVerdict(
  found: ServeAuthFound,
  ours: boolean,
): ServeAuthVerdict {
  switch (found.kind) {
    case "no-file":
      return ours
        ? { kind: "write-token" }
        : { kind: "refuse", why: "none", detail: null };
    case "no-mode":
      return { kind: "refuse", why: "none", detail: null };
    case "mode":
      return found.mode === "none"
        ? { kind: "refuse", why: "none", detail: null }
        : { kind: "keep", mode: found.mode };
    case "unreadable":
      return { kind: "refuse", why: "unreadable", detail: found.reason };
  }
}

/** says that swamp serve local up started a workspace; kept in the host's state folder, never in the repo */
export interface LocalServeMark {
  readonly name: string;
  /** the repo's real path */
  readonly folder: string;
  /** up installed the login service, so down may remove it */
  readonly installedService: boolean;
}

export function localServeMark(mark: LocalServeMark): LocalServeMark {
  return {
    name: parseWorkspaceName(mark.name),
    folder: mark.folder,
    installedService: mark.installedService,
  };
}

export interface LocalServeLookupInput {
  /** the current repo's real path */
  readonly folder: string;
  /** null when the repo is not a registered workspace */
  readonly registeredName: string | null;
  readonly mark: LocalServeMark | null;
  readonly workspace: HostedWorkspace | null;
  readonly host: HostRecordView;
}

export type LocalServeLookup =
  /** the command runs as it does without a local serve */
  | { readonly kind: "none" }
  | { readonly kind: "route"; readonly address: string }
  /** wanted active, with no live host to send the command to */
  | { readonly kind: "host-down"; readonly name: string };

/** every condition holds or none does: a wrong match would run a command on another repo */
export function localServeLookup(
  input: LocalServeLookupInput,
): LocalServeLookup {
  const { folder, registeredName, mark, workspace, host } = input;
  if (
    mark === null || registeredName === null || workspace === null ||
    mark.name !== registeredName || workspace.name !== registeredName ||
    mark.folder !== folder || workspace.folder !== folder ||
    workspace.wanted !== "active"
  ) {
    return { kind: "none" };
  }
  if (
    host.kind !== "found" || host.liveness !== "live" ||
    host.record.state !== "listening"
  ) {
    return { kind: "host-down", name: registeredName };
  }
  return {
    kind: "route",
    address: workspaceAddress(host.record.address, registeredName),
  };
}

export function workspaceAddress(hostAddress: string, name: string): string {
  return `${hostAddress.replace(/\/+$/, "")}/w/${name}`;
}

/** early enough that a host off for a third of the lifetime still renews in time */
export function tokenNeedsRenewal(
  token: { readonly createdAt: string; readonly expiresAt: string },
  now: Date,
): boolean {
  const created = Date.parse(token.createdAt);
  const expires = Date.parse(token.expiresAt);
  // a time that cannot be read gives no proof that the token is still good
  if (Number.isNaN(created) || Number.isNaN(expires)) return true;
  return expires - now.getTime() < (expires - created) / 3;
}
