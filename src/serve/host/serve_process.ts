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

import type { LogLevel } from "@logtape/logtape";
import type { ServeId } from "../../domain/serve/managed_serve.ts";
import type { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import type { ListenedServe } from "../listening_line.ts";
import { OAUTH_CLIENT_SECRET_FILE_FLAG } from "../oauth_client_secret_source.ts";
import type { HostOAuthClient } from "./host_config.ts";

export interface ServeChildSpec {
  readonly id: ServeId;
  readonly repoDir: string;
  /** the child's public address, passed as --address */
  readonly address: string;
  /** the host's public name, passed as --trusted-hosts */
  readonly trustedHost: string;
  /** the child's whole environment; nothing is inherited from the host */
  readonly env: Readonly<Record<string, string>>;
  /** overrides the supervisor's stop grace for a repo with a longer drain */
  readonly stopGraceMs?: number;
  /** passed as --oauth-client-id and --oauth-client-secret-file */
  readonly oauthClient?: HostOAuthClient | null;
  /** the root's alone: passed as --host-workspaces-dir and --host-address */
  readonly hostWorkspaces?: HostWorkspacesHandle;
  /** a workspace's alone, when the host has a root: passed as --root-address */
  readonly rootAddress?: string;
  /** the host's plain http listener, with rootAddress: passed as --root-listener */
  readonly rootListener?: string;
  /** called once per spawn; where the child's stderr lines and log records are also written */
  readonly openOutput?: () => ChildOutputSink;
}

/** a child's stderr line, or a log record it printed, as the host also logs it */
export interface ChildOutputLine {
  readonly source: "stderr" | "record";
  readonly level: LogLevel;
  readonly message: string;
}

export type ChildOutputSink = (line: ChildOutputLine) => void;

/** what makes a serve a host's root, able to answer workspace requests */
export interface HostWorkspacesHandle {
  /** the state folder */
  readonly dir: string;
  readonly address: string;
  /** the root of a host without root: in host.yaml: passed as --host-console */
  readonly console?: true;
}

export const HOST_WORKSPACES_DIR_FLAG = "--host-workspaces-dir";
export const HOST_ADDRESS_FLAG = "--host-address";
export const HOST_CONSOLE_FLAG = "--host-console";
export const ROOT_ADDRESS_FLAG = "--root-address";
export const ROOT_LISTENER_FLAG = "--root-listener";
export const HOSTED_WORKSPACE_FLAG = "--hosted-workspace";
export const JSON_LOG_LINES_FLAG = "--json-log-lines";

/** `code` is null when the child died by a signal or could not be spawned. */
export interface ServeChildExit {
  readonly code: number | null;
  readonly stderrTail: readonly string[];
}

export interface ServeChild {
  /** rejects when the child exits before its listening line */
  readonly listening: Promise<ListenedServe>;
  /** rejects when the child exits or is released before /ready answers 200 */
  readonly ready: Promise<void>;
  /** never rejects */
  readonly exited: Promise<ServeChildExit>;
  /** asks the child to drain and exit */
  terminate(): void;
  /** as SIGHUP reloads plain serve */
  reload(): void;
  kill(): void;
  /** closes stdin and waits for the child and every reader of its output */
  release(): Promise<void>;
}

export interface ServeChildEvents {
  /** each report of how its repo is set up, however often the child sends one */
  readonly onRepoFacts?: (facts: HostedRepoFacts) => void;
  /** the OAuth approval the child waits on; null once it no longer does */
  readonly onGrant?: (grant: PendingGrant | null) => void;
}

export interface ServeProcessPort {
  /** never throws: a child that cannot start exits at once with code null */
  spawn(spec: ServeChildSpec, events?: ServeChildEvents): ServeChild;
}

export function serveChildArgs(spec: ServeChildSpec): string[] {
  const client = spec.oauthClient
    ? [
      "--oauth-client-id",
      spec.oauthClient.id,
      OAUTH_CLIENT_SECRET_FILE_FLAG,
      spec.oauthClient.secretFile,
    ]
    : [];
  const workspaces = spec.hostWorkspaces
    ? [
      HOST_WORKSPACES_DIR_FLAG,
      spec.hostWorkspaces.dir,
      HOST_ADDRESS_FLAG,
      spec.hostWorkspaces.address,
      ...(spec.hostWorkspaces.console ? [HOST_CONSOLE_FLAG] : []),
    ]
    : [];
  const root = spec.rootAddress !== undefined
    ? [ROOT_ADDRESS_FLAG, spec.rootAddress]
    : [];
  const listener = spec.rootListener !== undefined
    ? [ROOT_LISTENER_FLAG, spec.rootListener]
    : [];
  const hosted = spec.id.kind === "workspace" ? [HOSTED_WORKSPACE_FLAG] : [];
  return [
    "serve",
    "--json",
    JSON_LOG_LINES_FLAG,
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--address",
    spec.address,
    "--trusted-hosts",
    spec.trustedHost,
    "--trust-proxy",
    "--exit-on-stdin-close",
    ...hosted,
    "--repo-dir",
    spec.repoDir,
    ...root,
    ...listener,
    ...client,
    ...workspaces,
  ];
}
