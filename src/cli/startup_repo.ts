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

import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import type { AnyCommand } from "./cli_schema.ts";
import { optionConsumesNext } from "./telemetry_invocation.ts";

const PROMOTE_PATH = "workspace promote";

/** the repo whose marker, sources and extensions this process starts with */
export type StartupRepo =
  | { readonly kind: "current"; readonly repoDir: string }
  | {
    readonly kind: "workspace";
    readonly repoDir: string;
    readonly name: string;
    readonly extensionsDir?: string;
  }
  /** a promote that names no usable workspace: no repo's extensions are loaded */
  | { readonly kind: "none" };

const started = processRuntimeSlot<{ repo: StartupRepo | undefined }>(() => ({
  repo: undefined,
}));

export function setStartupRepo(repo: StartupRepo | undefined): void {
  started().repo = repo;
}

export function getStartupRepo(): StartupRepo | undefined {
  return started().repo;
}

/**
 * undefined for every other command. Walks argv as telemetry does, but keeps
 * the value, which telemetry redacts
 */
export function promotedWorkspaceArgument(
  root: AnyCommand,
  args: readonly string[],
): { readonly name: string | undefined } | undefined {
  const path: string[] = [];
  let current = root;
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      name ??= args[i + 1];
      break;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (!arg.includes("=") && optionConsumesNext(current, arg, args[i + 1])) {
        i++;
      }
      continue;
    }
    const child = name === undefined
      ? current.getCommand(arg, true)
      : undefined;
    if (child !== undefined) {
      current = child;
      path.push(child.getName());
      continue;
    }
    name ??= arg;
  }
  return path.join(" ") === PROMOTE_PATH ? { name } : undefined;
}

export interface StartupRepoDeps {
  /** throws when the registry names no repo for the workspace */
  readonly workspaceFolder: (name: string) => Promise<string>;
  readonly extensionsDir?: string;
}

/** never throws and never falls back to another repo: the command reports why */
export async function resolveStartupRepo(
  root: AnyCommand | undefined,
  args: readonly string[],
  repoDir: string,
  deps: StartupRepoDeps,
): Promise<StartupRepo> {
  const promoted = root && promotedWorkspaceArgument(root, args);
  if (promoted === undefined) return { kind: "current", repoDir };
  if (promoted.name === undefined) return { kind: "none" };
  try {
    return {
      kind: "workspace",
      name: promoted.name,
      repoDir: await deps.workspaceFolder(promoted.name),
      ...(deps.extensionsDir === undefined
        ? {}
        : { extensionsDir: deps.extensionsDir }),
    };
  } catch {
    return { kind: "none" };
  }
}
