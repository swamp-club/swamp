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

import { z } from "zod";
import { swampInvocation } from "./swamp_invocation.ts";
import type { RootTokens } from "./host/local_sign_in.ts";

const TOKEN_COMMAND_TIMEOUT_MS = 60_000;

const ListSchema = z.array(z.object({
  name: z.string(),
  principalId: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  effectiveState: z.string(),
}));
const RevealSchema = z.object({ token: z.string().min(1) });

/** in the root's folder while no serve holds its data, or through the running root */
export type RootTokenTarget =
  | { readonly kind: "folder"; readonly folder: string }
  | { readonly kind: "server"; readonly address: string };

/** runs swamp access token; `env` is the child's whole environment, a hostChildEnv */
export function rootTokenCommands(
  target: RootTokenTarget,
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
  },
): RootTokens {
  const at = target.kind === "folder"
    ? ["--repo-dir", target.folder]
    : ["--server", target.address];
  const run = async (args: readonly string[]): Promise<unknown> => {
    const cmd = swampInvocation(["access", "token", ...args, ...at, "--json"]);
    const { success, stdout, stderr } = await new Deno.Command(cmd.execPath, {
      args: cmd.args,
      cwd: options.cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: { ...options.env },
      clearEnv: true,
      signal: AbortSignal.timeout(TOKEN_COMMAND_TIMEOUT_MS),
    }).output();
    const decoder = new TextDecoder();
    if (!success) {
      throw new Error(
        `swamp access token ${args[0]} failed: ${
          errorOf(decoder.decode(stderr))
        }`,
      );
    }
    try {
      return JSON.parse(decoder.decode(stdout));
    } catch {
      // never quoted: a reveal's output holds the token
      throw new Error(`swamp access token ${args[0]} printed no JSON result.`);
    }
  };
  return {
    list: async () =>
      ListSchema.parse(await run(["list"])).map((
        { effectiveState, ...token },
      ) => ({ ...token, state: effectiveState })),
    mint: async (name, principalId) => {
      await run(["mint", name, "--principal", principalId]);
    },
    reveal: async (name) =>
      RevealSchema.parse(await run(["reveal", name])).token,
    revoke: async (name) => {
      await run(["revoke", name]);
    },
  };
}

function errorOf(stderr: string): string {
  try {
    // the address line a command sent to a server prints first is no JSON
    const { error } = JSON.parse(stderr.slice(stderr.indexOf("{"))) as {
      error?: unknown;
    };
    if (typeof error === "string") return error;
  } catch {
    // not the child's JSON error
  }
  return stderr.trim().split("\n").at(-1) || "it gave no reason";
}
