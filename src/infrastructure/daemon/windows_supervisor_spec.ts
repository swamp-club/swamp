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
import { z } from "zod";
import { markErrorPaths, UserError } from "../../domain/errors.ts";

// A task action has no environment block, and quoting arbitrary arguments
// through cmd.exe is unsafe, so the scheduled task hands the supervisor this file.
const SupervisorSpecSchema = z.object({
  version: z.literal(1),
  binaryPath: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  workingDirectory: z.string().min(1),
  logPath: z.string().min(1),
  restart: z.enum(["always", "on-failure"]),
  restartDelaySeconds: z.number().int().min(0).max(3600),
  stopTimeoutSeconds: z.number().int().min(0).max(86400),
}).strict();

export type SupervisorSpec = z.infer<typeof SupervisorSpecSchema>;

export function renderSupervisorSpec(spec: SupervisorSpec): string {
  return JSON.stringify(SupervisorSpecSchema.parse(spec), null, 2) + "\n";
}

/** the file is read back and acted on, so a hand-edited one is refused, not trusted */
export function parseSupervisorSpec(
  text: string,
  path: string,
): SupervisorSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw markErrorPaths(
      new UserError(
        `The daemon spec ${path} is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      [path],
    );
  }
  const parsed = SupervisorSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw markErrorPaths(
      new UserError(
        `The daemon spec ${path} is malformed: ${
          parsed.error.issues.map((issue) =>
            `${issue.path.join(".") || "(root)"}: ${issue.message}`
          ).join("; ")
        }`,
      ),
      [path],
    );
  }
  return parsed.data;
}

const SupervisorPidRecordSchema = z.object({
  supervisorPid: z.number().int().positive(),
  supervisorStart: z.string().optional(),
  childPid: z.number().int().positive().optional(),
  childStart: z.string().optional(),
});

/** start times tell a live daemon from an unrelated process that took a dead one's pid */
export type SupervisorPidRecord = z.infer<typeof SupervisorPidRecordSchema>;

export function renderSupervisorPidRecord(record: SupervisorPidRecord): string {
  return JSON.stringify(record) + "\n";
}

export function parseSupervisorPidRecord(
  text: string,
): SupervisorPidRecord | undefined {
  try {
    const parsed = SupervisorPidRecordSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonFiles {
  readonly dir: string;
  readonly spec: string;
  readonly taskXml: string;
  readonly pidRecord: string;
  readonly stopRequest: string;
  readonly restartRequest: string;
  readonly log: string;
}

export function daemonFiles(baseDir: string, name: string): DaemonFiles {
  const dir = join(baseDir, name);
  return {
    dir,
    spec: join(dir, "spec.json"),
    taskXml: join(dir, "task.xml"),
    pidRecord: join(dir, "pid.json"),
    stopRequest: join(dir, "stop-requested"),
    restartRequest: join(dir, "restart-requested"),
    log: join(dir, `${name}.log`),
  };
}

/**
 * Deno ignores file modes on Windows, so the daemon files sit in the profile,
 * whose ACL is private to the user, never under a SWAMP_HOME that may be shared.
 */
export function windowsDaemonBaseDir(
  getEnv: (name: string) => string | undefined = (name) => Deno.env.get(name),
): string {
  const localAppData = getEnv("LOCALAPPDATA");
  if (localAppData === undefined || localAppData === "") {
    throw new UserError(
      "LOCALAPPDATA is not set, so there is no private profile directory for the daemon's files. Run the command from a normal sign-in session of this user.",
    );
  }
  return join(localAppData, "swamp", "daemons");
}
