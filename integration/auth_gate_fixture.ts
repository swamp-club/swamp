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

// a throwaway credential so legacy subprocess-test children pass the auth gate
// without a product switch: auth.json points at a local whoami that verifies
// any key. A signed proof cannot stand in, since only pinned keys are trusted

import { join } from "@std/path";

export const GATE_FIXTURE_API_KEY = "swamp_integration_fixture_key";

const CREDENTIAL_ENV = [
  "SWAMP_API_KEY",
  "SWAMP_API_KEY_FILE",
  "SWAMP_SIGNIN_TOKEN",
  "SWAMP_CLUB_URL",
];

export interface GateCredential extends AsyncDisposable {
  readonly serverUrl: string;
}

/** dispose it once every swamp that reads configDir has finished */
export async function writeGateCredential(
  configDir: string,
): Promise<GateCredential> {
  const controller = new AbortController();
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      signal: controller.signal,
      onListen() {},
    },
    (req) =>
      new URL(req.url).pathname === "/api/whoami"
        ? Response.json({
          authenticated: true,
          username: "integration-fixture",
        })
        : new Response("not found", { status: 404 }),
  );
  const serverUrl = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
  const credential: GateCredential = {
    serverUrl,
    async [Symbol.asyncDispose]() {
      controller.abort();
      await server.finished;
    },
  };
  try {
    await Deno.mkdir(configDir, { recursive: true });
    await Deno.writeTextFile(
      join(configDir, "auth.json"),
      JSON.stringify({
        serverUrl,
        apiKey: GATE_FIXTURE_API_KEY,
        apiKeyId: "integration-fixture",
        username: "integration-fixture",
      }),
    );
  } catch (error) {
    await credential[Symbol.asyncDispose]();
    throw error;
  }
  return credential;
}

export function withoutCredentialEnv(
  env: Record<string, string>,
): Record<string, string> {
  const copy = { ...env };
  for (const key of CREDENTIAL_ENV) delete copy[key];
  return copy;
}

/** spawn with `clearEnv: true` so nothing else leaks in */
export async function withGateCredentialEnv<T>(
  fn: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const configDir = await Deno.makeTempDir({ prefix: "swamp-gate-fixture-" });
  try {
    await using _credential = await writeGateCredential(configDir);
    return await fn({
      ...withoutCredentialEnv(Deno.env.toObject()),
      SWAMP_CONFIG_DIR: configDir,
    });
  } finally {
    await Deno.remove(configDir, { recursive: true }).catch(() => {});
  }
}
