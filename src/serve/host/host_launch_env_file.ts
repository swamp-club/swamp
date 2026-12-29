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

import { atomicWriteTextFile } from "../../infrastructure/persistence/atomic_write.ts";
import { removeIfPresent } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import {
  type AttachedEnvRead,
  MAX_ATTACHED_ENV_BYTES,
  parseAttachedEnv,
} from "./attached_env_file.ts";
import { hostLaunchEnvFile } from "./host_layout.ts";
import {
  readPrivateFile,
  type WorkspaceEnvFileDeps,
} from "./workspace_env_file.ts";

/** written readable by the user only, as the owner's environment file is */
export async function writeHostLaunchEnv(
  stateDir: string,
  env: Readonly<Record<string, string>>,
): Promise<void> {
  const text = JSON.stringify(env);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_ATTACHED_ENV_BYTES) {
    throw new Error(
      `The host's environment is ${bytes} bytes as JSON, over the ${MAX_ATTACHED_ENV_BYTES} bytes kept for a restart`,
    );
  }
  await atomicWriteTextFile(hostLaunchEnvFile(stateDir), text, { mode: 0o600 });
}

export async function removeHostLaunchEnv(stateDir: string): Promise<void> {
  await removeIfPresent(hostLaunchEnvFile(stateDir));
}

/** read back as written; the caller filters it before any process is given it */
export async function readHostLaunchEnv(
  stateDir: string,
  deps: WorkspaceEnvFileDeps,
): Promise<AttachedEnvRead> {
  const read = await readPrivateFile({
    path: hostLaunchEnvFile(stateDir),
    within: stateDir,
    maxBytes: MAX_ATTACHED_ENV_BYTES,
    linkReason:
      "it is a symbolic link, and swamp reads only a regular file in the host's own state folder",
    outsideReason: (realFile, realFolder) =>
      `its real path ${realFile} is outside the host's state folder ${realFolder}`,
  }, deps);
  if (read.kind !== "text") return read;
  const parsed = parseAttachedEnv(read.text);
  return typeof parsed === "string"
    ? { kind: "refused", path: read.path, reason: parsed }
    : { kind: "found", env: parsed };
}
