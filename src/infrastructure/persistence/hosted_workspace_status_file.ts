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

import { join } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import type { AuthMode } from "../../domain/access/serve_auth_config.ts";
import type { ObservedServeState } from "../../domain/serve/managed_serve.ts";
import { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import {
  HOSTED_WORKSPACE_WANTED,
  type HostedWorkspaceWanted,
} from "../../domain/serve/hosted_workspace.ts";
import {
  HOSTED_WORKSPACE_REFUSALS,
  type HostedWorkspaceRefusal,
} from "../../domain/serve/workspace_refusal.ts";
import {
  grantExpired,
  parsePendingGrant,
  type PendingGrant,
} from "../../domain/serve/pending_grant.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import {
  messageOf,
  readCapped,
  removeIfPresent,
  statusFileName,
} from "./hosted_workspace_file_repository.ts";

// a reason holds at most the last 20 stderr lines of 8 KiB each
export const MAX_STATUS_FILE_BYTES = 256 * 1024;

const OBSERVED_SERVE_STATES = [
  "stopped",
  "starting",
  "ready",
  "backoff",
  "failed",
] as const satisfies readonly ObservedServeState[];

const isoTime = z.union([z.string().min(1), z.date()]).transform((value) =>
  value instanceof Date ? value.toISOString() : value
);

const StatusFileSchema = z.object({
  state: z.enum(OBSERVED_SERVE_STATES),
  wanted: z.enum(HOSTED_WORKSPACE_WANTED),
  restarts: z.number().int().nonnegative(),
  reason: z.string().nullable(),
  updatedAt: isoTime,
}).strict();

export interface HostedWorkspaceStatus {
  readonly state: ObservedServeState;
  readonly wanted: HostedWorkspaceWanted;
  readonly restarts: number;
  /** a wanted-file problem, an admission refusal, or the last exit in backoff or failed; else null */
  readonly reason: string | null;
  readonly updatedAt: string;
}

export async function writeHostedWorkspaceStatus(
  workspacesDir: string,
  name: string,
  status: HostedWorkspaceStatus,
): Promise<void> {
  const { state, wanted, restarts, reason, updatedAt } = status;
  await atomicWriteTextFile(
    join(workspacesDir, statusFileName(name)),
    stringifyYaml({ state, wanted, restarts, reason, updatedAt }),
  );
}

export async function removeHostedWorkspaceStatus(
  workspacesDir: string,
  name: string,
): Promise<void> {
  await removeIfPresent(join(workspacesDir, statusFileName(name)));
  for (
    const beside of [
      retryFileName(name),
      factsFileName(name),
      repoFileName(name),
      approvalFileName(name),
    ]
  ) {
    try {
      await removeIfPresent(join(workspacesDir, beside));
    } catch {
      // each names the status or folder it is for, so one left behind must not stop a removal
    }
  }
}

// its own file, since a new key in the strict status file would make older readers refuse it
export const RETRY_FILE_SUFFIX = ".retry.yaml";

export const MAX_RETRY_FILE_BYTES = 1024;

const RetryFileSchema = z.object({
  retryAt: isoTime,
  updatedAt: isoTime,
}).strict();

/** when the host next starts a workspace in backoff, paired to the status write with the same updatedAt */
export interface HostedWorkspaceRetry {
  readonly retryAt: string;
  readonly updatedAt: string;
}

function retryFileName(name: string): string {
  return `${parseWorkspaceName(name)}${RETRY_FILE_SUFFIX}`;
}

export async function writeHostedWorkspaceRetry(
  workspacesDir: string,
  name: string,
  retry: HostedWorkspaceRetry,
): Promise<void> {
  const { retryAt, updatedAt } = retry;
  await atomicWriteTextFile(
    join(workspacesDir, retryFileName(name)),
    stringifyYaml({ retryAt, updatedAt }),
  );
}

// a retry file left by an earlier write carries another updatedAt, so it never applies to this status;
// any failure reads as null, since the time is a hint and an error would name a host path
export async function readHostedWorkspaceRetryAt(
  workspacesDir: string,
  name: string,
  status: HostedWorkspaceStatus,
): Promise<string | null> {
  if (status.state !== "backoff") return null;
  const path = join(workspacesDir, retryFileName(name));
  try {
    const parsed = RetryFileSchema.safeParse(
      await readBeside(path, MAX_RETRY_FILE_BYTES),
    );
    if (!parsed.success) return null;
    if (parsed.data.updatedAt !== status.updatedAt) return null;
    return Number.isNaN(Date.parse(parsed.data.retryAt))
      ? null
      : parsed.data.retryAt;
  } catch {
    return null;
  }
}

/** null for a link, a file over `cap` and anything else that is not a small regular file */
async function readBeside(path: string, cap: number): Promise<unknown> {
  if (!(await Deno.lstat(path)).isFile) return null;
  const text = await readCapped(path, cap);
  return text === null || text === "not a file" ? null : parseYaml(text);
}

export const FACTS_FILE_SUFFIX = ".facts.yaml";

export const MAX_FACTS_FILE_BYTES = 1024;

const AUTH_MODES = [
  "none",
  "token",
  "oauth",
] as const satisfies readonly AuthMode[];

// a string Date.parse accepts can still carry other text, so only its time is kept
const instant = isoTime
  .refine((value) => !Number.isNaN(Date.parse(value)), "must be a time")
  .transform((value) => new Date(value).toISOString());

// unlike the status file's, not strict: a fact added later must not make this reader refuse the rest
const FactsFileSchema = z.object({
  updatedAt: isoTime,
  authMode: z.enum(AUTH_MODES).nullable(),
  upSince: instant.nullable(),
  lastExit: z.object({
    code: z.number().int().nullable(),
    at: instant,
  }).nullable(),
  refusal: z.enum(HOSTED_WORKSPACE_REFUSALS).nullable(),
});

/** what the host knows of a serve beyond its status file; none of it names a host path */
export interface HostedWorkspaceFacts {
  /** what the serve last reported in this folder, running or not */
  readonly authMode: AuthMode | null;
  /** set only while it is ready */
  readonly upSince: string | null;
  /** code is null for a signal, or a serve that could not be started */
  readonly lastExit:
    | { readonly code: number | null; readonly at: string }
    | null;
  readonly refusal: HostedWorkspaceRefusal | null;
}

function factsFileName(name: string): string {
  return `${parseWorkspaceName(name)}${FACTS_FILE_SUFFIX}`;
}

export async function writeHostedWorkspaceFacts(
  workspacesDir: string,
  name: string,
  updatedAt: string,
  facts: HostedWorkspaceFacts,
): Promise<void> {
  const { authMode, upSince, lastExit, refusal } = facts;
  await atomicWriteTextFile(
    join(workspacesDir, factsFileName(name)),
    stringifyYaml({ updatedAt, authMode, upSince, lastExit, refusal }),
  );
}

/** as readHostedWorkspaceRetryAt: null unless it was written for this status, and for any failure */
export async function readHostedWorkspaceFacts(
  workspacesDir: string,
  name: string,
  status: HostedWorkspaceStatus,
): Promise<HostedWorkspaceFacts | null> {
  const path = join(workspacesDir, factsFileName(name));
  try {
    const parsed = FactsFileSchema.safeParse(
      await readBeside(path, MAX_FACTS_FILE_BYTES),
    );
    if (!parsed.success) return null;
    const { updatedAt, ...facts } = parsed.data;
    if (updatedAt !== status.updatedAt) return null;
    return status.state === "ready" ? facts : { ...facts, upSince: null };
  } catch {
    return null;
  }
}

export const REPO_FILE_SUFFIX = ".repo.yaml";

// a report arrives as one line of at most 8192 characters
export const MAX_REPO_FILE_BYTES = 32 * 1024;

const RepoFileSchema = z.object({
  folder: z.string(),
  reportedAt: instant,
  repo: z.unknown(),
});

/** how a workspace's repo is set up, as its serve last told the host */
export interface HostedWorkspaceRepoReport {
  readonly facts: HostedRepoFacts;
  readonly reportedAt: string;
}

function repoFileName(name: string): string {
  return `${parseWorkspaceName(name)}${REPO_FILE_SUFFIX}`;
}

// a file of its own: the facts file is good for one status write, and this must outlive the host's restart
export async function writeHostedWorkspaceRepo(
  workspacesDir: string,
  name: string,
  folder: string,
  report: HostedWorkspaceRepoReport,
): Promise<void> {
  await atomicWriteTextFile(
    join(workspacesDir, repoFileName(name)),
    stringifyYaml({
      folder,
      reportedAt: report.reportedAt,
      repo: report.facts.toJSON(),
    }),
  );
}

/** null unless it was written for `folder`, and for any failure; it never says which folder it names */
export async function readHostedWorkspaceRepo(
  workspacesDir: string,
  name: string,
  folder: string,
): Promise<HostedWorkspaceRepoReport | null> {
  const path = join(workspacesDir, repoFileName(name));
  try {
    const parsed = RepoFileSchema.safeParse(
      await readBeside(path, MAX_REPO_FILE_BYTES),
    );
    if (!parsed.success || parsed.data.folder !== folder) return null;
    const facts = HostedRepoFacts.parse(parsed.data.repo);
    return facts === null
      ? null
      : { facts, reportedAt: parsed.data.reportedAt };
  } catch {
    return null;
  }
}

export const APPROVAL_FILE_SUFFIX = ".approval.yaml";

export const MAX_APPROVAL_FILE_BYTES = 8 * 1024;

const ApprovalFileSchema = z.object({
  updatedAt: isoTime,
  url: z.string(),
  userCode: z.string(),
  expiresAt: isoTime,
});

function approvalFileName(name: string): string {
  return `${parseWorkspaceName(name)}${APPROVAL_FILE_SUFFIX}`;
}

/** user-only: whoever approves the code owns the OAuth client it makes */
export async function writeHostedWorkspaceApproval(
  workspacesDir: string,
  name: string,
  updatedAt: string,
  grant: PendingGrant,
): Promise<void> {
  const { url, userCode, expiresAt } = grant;
  await atomicWriteTextFile(
    join(workspacesDir, approvalFileName(name)),
    stringifyYaml({ updatedAt, url, userCode, expiresAt }),
    { mode: 0o600 },
  );
}

export async function removeHostedWorkspaceApproval(
  workspacesDir: string,
  name: string,
): Promise<void> {
  await removeIfPresent(join(workspacesDir, approvalFileName(name)));
}

/** as readHostedWorkspaceRetryAt, and null once the code has expired, so one left by a dead host is never shown */
export async function readHostedWorkspaceApproval(
  workspacesDir: string,
  name: string,
  status: Pick<HostedWorkspaceStatus, "state" | "updatedAt">,
  now: Date,
): Promise<PendingGrant | null> {
  if (status.state !== "starting") return null;
  const path = join(workspacesDir, approvalFileName(name));
  try {
    const parsed = ApprovalFileSchema.safeParse(
      await readBeside(path, MAX_APPROVAL_FILE_BYTES),
    );
    if (!parsed.success) return null;
    if (parsed.data.updatedAt !== status.updatedAt) return null;
    const grant = parsePendingGrant(parsed.data);
    return grant === null || grantExpired(grant, now.getTime()) ? null : grant;
  } catch {
    return null;
  }
}

export type HostedWorkspaceStatusRead =
  | { readonly kind: "found"; readonly status: HostedWorkspaceStatus }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

export async function readHostedWorkspaceStatus(
  workspacesDir: string,
  name: string,
): Promise<HostedWorkspaceStatusRead> {
  const path = join(workspacesDir, statusFileName(name));
  const unreadable = (reason: string): HostedWorkspaceStatusRead => ({
    kind: "unreadable",
    reason: `The status file of workspace ${name} cannot be read: ${reason}`,
  });
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    return unreadable(messageOf(error));
  }
  if (!info.isFile) return unreadable("it is not a regular file");
  let text: string;
  try {
    const read = await readCapped(path, MAX_STATUS_FILE_BYTES);
    if (read === "not a file") return unreadable("it is not a regular file");
    if (read === null) {
      return unreadable(`it is larger than ${MAX_STATUS_FILE_BYTES} bytes`);
    }
    text = read;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    return unreadable(messageOf(error));
  }
  let yaml: unknown;
  try {
    yaml = parseYaml(text);
  } catch {
    return unreadable("it is not valid YAML");
  }
  const parsed = StatusFileSchema.safeParse(yaml);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.length > 0 ? issue.path.join(".") : "the file";
    return unreadable(`${where}: ${issue.message}`);
  }
  return { kind: "found", status: parsed.data };
}
