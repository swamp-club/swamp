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
import type { SecurityCheckResult } from "../../infrastructure/security/file_security_check.ts";
import { isWithin } from "./host_config.ts";
import { WorkspaceEnv } from "./workspace_env.ts";

/** where a workspace keeps its own environment, relative to its repo folder */
export const WORKSPACE_ENV_FILE = join(".swamp", "serve.env");

// far above any real environment file, far below what the OS lets a child inherit
export const MAX_WORKSPACE_ENV_BYTES = 64 * 1024;

export type WorkspaceEnvRead =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly env: WorkspaceEnv }
  | {
    readonly kind: "refused";
    readonly path: string;
    readonly reason: string;
  };

export interface WorkspaceEnvFileDeps {
  /** production passes checkFileNotBroadlyReadable, which runs icacls on Windows */
  readonly checkPrivate: (path: string) => Promise<SecurityCheckResult>;
  readonly os?: typeof Deno.build.os;
  /** named in the Windows fix, so it runs as written in cmd and PowerShell alike */
  readonly user?: string;
}

// long enough to spare icacls on every rescan, short enough that a widened ACL is caught within a minute
export const PRIVACY_CHECK_TTL_MS = 60_000;

/**
 * remembers a passed check while the file's modification time and size hold,
 * since an ACL change on Windows leaves both alone; a refusal is never kept
 */
export function cachedPrivacyCheck(
  check: (path: string) => Promise<SecurityCheckResult>,
  now: () => number = Date.now,
): (path: string) => Promise<SecurityCheckResult> {
  const passed = new Map<string, { stamp: string; at: number }>();
  return async (path) => {
    let info: Deno.FileInfo;
    try {
      info = await Deno.stat(path);
    } catch (error) {
      passed.delete(path);
      throw error;
    }
    const stamp = `${info.mtime?.getTime() ?? "?"}:${info.size}`;
    const hit = passed.get(path);
    if (
      hit !== undefined && hit.stamp === stamp &&
      now() - hit.at < PRIVACY_CHECK_TTL_MS
    ) {
      return { ok: true };
    }
    const result = await check(path);
    if (result.ok) passed.set(path, { stamp, at: now() });
    else passed.delete(path);
    return result;
  };
}

/** a reason never carries the file's content, which holds credentials */
export async function readWorkspaceEnvFile(
  folder: string,
  deps: WorkspaceEnvFileDeps,
): Promise<WorkspaceEnvRead> {
  const read = await readPrivateFile({
    path: join(folder, WORKSPACE_ENV_FILE),
    within: folder,
    maxBytes: MAX_WORKSPACE_ENV_BYTES,
    linkReason:
      "it is a symbolic link, and the host reads only a regular file in the workspace's own folder",
    outsideReason: (realFile, realFolder) =>
      `its real path ${realFile} is outside the workspace's folder ${realFolder}, through a link in .swamp or above it`,
  }, deps);
  if (read.kind !== "text") return read;
  const parsed = WorkspaceEnv.parse(read.text, deps.os);
  return parsed.ok
    ? { kind: "found", env: parsed.env }
    : { kind: "refused", path: read.path, reason: parsed.reason };
}

export interface PrivateFileRules {
  readonly path: string;
  /** the folder the file must sit in by its real path */
  readonly within: string;
  readonly maxBytes: number;
  readonly linkReason: string;
  readonly outsideReason: (realFile: string, realFolder: string) => string;
}

export type PrivateFileRead =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly path: string; readonly text: string }
  | {
    readonly kind: "refused";
    readonly path: string;
    readonly reason: string;
  };

/** a regular, private file inside its folder, read whole; a reason never carries its content */
export async function readPrivateFile(
  rules: PrivateFileRules,
  deps: WorkspaceEnvFileDeps,
): Promise<PrivateFileRead> {
  const { path } = rules;
  const refused = (reason: string): PrivateFileRead => ({
    kind: "refused",
    path,
    reason,
  });
  try {
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return { kind: "none" };
      throw error;
    }
    if (info.isSymlink) return refused(rules.linkReason);
    if (!info.isFile) return refused("it is not a regular file");
    const realFolder = await Deno.realPath(rules.within);
    const realFile = await Deno.realPath(path);
    if (!isWithin(realFolder, realFile)) {
      return refused(rules.outsideReason(realFile, realFolder));
    }
    if (info.size > rules.maxBytes) {
      return refused(`it is larger than ${rules.maxBytes} bytes`);
    }
    const privacy = await deps.checkPrivate(path);
    if (!privacy.ok) {
      return refused(
        privacyReason(privacy.reason, path, {
          os: deps.os ?? Deno.build.os,
          user: deps.user ?? Deno.env.get("USERNAME"),
        }),
      );
    }
    const text = await readBounded(path, rules.maxBytes);
    // a link or a larger file swapped in between the checks and the read is caught here
    if (text === null || await Deno.realPath(path) !== realFile) {
      return refused("it changed while the host was reading it");
    }
    return { kind: "text", path, text };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return refused(`it cannot be read: ${reason}`);
  }
}

/** the file's text, or null when it holds more than the limit; never reads past it */
async function readBounded(
  path: string,
  maxBytes: number,
): Promise<string | null> {
  using file = await Deno.open(path);
  const buffer = new Uint8Array(maxBytes + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const read = await file.read(buffer.subarray(filled));
    if (read === null) break;
    filled += read;
  }
  if (filled > maxBytes) return null;
  return new TextDecoder().decode(buffer.subarray(0, filled));
}

/** the check's first sentence without the path the status already names */
function privacyReason(
  reason: string,
  path: string,
  context: { readonly os: typeof Deno.build.os; readonly user?: string },
): string {
  // the path goes first: one with ". " in it would split the sentence
  const first = reason.replaceAll(`'${path}'`, "it").split(/\.\s/)[0]
    .replace(/\.$/, "");
  const sentence = first.charAt(0).toLowerCase() + first.slice(1);
  if (!sentence.includes("insecure")) return sentence;
  // a file under C:\ inherits read access for every local user
  const fix = context.os === "windows"
    ? `icacls "${path}" /inheritance:r /grant:r "${
      context.user ?? "%USERNAME%"
    }:F"`
    : "chmod 600";
  return `${sentence}; let only its owner read it (${fix})`;
}
