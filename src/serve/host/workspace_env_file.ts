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
}

/** a reason never carries the file's content, which holds credentials */
export async function readWorkspaceEnvFile(
  folder: string,
  deps: WorkspaceEnvFileDeps,
): Promise<WorkspaceEnvRead> {
  const path = join(folder, WORKSPACE_ENV_FILE);
  const refused = (reason: string): WorkspaceEnvRead => ({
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
    if (info.isSymlink) {
      return refused(
        "it is a symbolic link, and the host reads only a regular file in the workspace's own folder",
      );
    }
    if (!info.isFile) return refused("it is not a regular file");
    const realFolder = await Deno.realPath(folder);
    const realFile = await Deno.realPath(path);
    if (!isWithin(realFolder, realFile)) {
      return refused(
        `its real path ${realFile} is outside the workspace's folder ${realFolder}, through a link in .swamp or above it`,
      );
    }
    if (info.size > MAX_WORKSPACE_ENV_BYTES) {
      return refused(
        `it is larger than ${MAX_WORKSPACE_ENV_BYTES} bytes`,
      );
    }
    const privacy = await deps.checkPrivate(path);
    if (!privacy.ok) return refused(privacy.reason.replace(/\.$/, ""));
    const text = await Deno.readTextFile(path);
    // a link swapped in between the checks and the read is caught here
    if (
      await Deno.realPath(path) !== realFile ||
      new TextEncoder().encode(text).length > MAX_WORKSPACE_ENV_BYTES
    ) {
      return refused("it changed while the host was reading it");
    }
    const parsed = WorkspaceEnv.parse(text, deps.os);
    return parsed.ok
      ? { kind: "found", env: parsed.env }
      : refused(parsed.reason);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return refused(`it cannot be read: ${reason}`);
  }
}
