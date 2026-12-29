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

// the host's router, its root and a workspace's exchange, in a process whose
// proxy variables name a proxy that forges the root's reply
import { SignInCodeStore } from "../src/domain/access/sign_in_code.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type AuthExchangeDeps,
  exchangeTarget,
  handleAuthExchange,
} from "../src/serve/auth_exchange_handler.ts";
import { RootListener } from "../src/serve/host/root_route.ts";
import { createWorkspaceRouter } from "../src/serve/host/workspace_router.ts";
import { createRootTransport } from "../src/serve/root_transport.ts";
import { createSignInCodeRedeemClient } from "../src/serve/sign_in_code_redeem_client.ts";
import { handleSignInCodeRedeem } from "../src/serve/sign_in_code_redeem_handler.ts";

await initializeLogging({});

const EXPIRES_AT = new Date(Date.now() + 86_400_000).toISOString();
const codes = new SignInCodeStore();
const listen = (
  hostname: string,
  handler: Deno.ServeHandler<Deno.NetAddr>,
) => Deno.serve({ hostname, port: 0, onListen() {} }, handler);

const root = listen(
  "127.0.0.1",
  async (req) =>
    await handleSignInCodeRedeem(req, { codes, sourceIp: "127.0.0.1" }) ??
      new Response(null, { status: 404 }),
);

interface Answer {
  readonly status: number;
  readonly body: { error?: string; principal?: { id: string } };
}

interface CaseResult {
  readonly name: string;
  readonly madeUp: Answer;
  readonly valid: Answer;
  readonly stopped: Answer;
  readonly minted: readonly string[];
}

let caller = 0;

async function runCase(
  hostname: string,
  trustProxy: boolean,
  mode: "token" | "oauth",
  addressOf: (listener: string) => string,
): Promise<CaseResult> {
  const abort = new AbortController();
  const router = createWorkspaceRouter({
    directory: {
      workspace: () => undefined,
      root: () => ({ kind: "running", port: root.addr.port }),
    },
    protocol: "http",
    trustProxy,
    sessionCookieName: (name) => `session-${name}`,
    signal: abort.signal,
  });
  const host = listen(hostname, (req, info) => router.handle(req, info));
  const listener = RootListener.bound(host.addr)!.toString();
  const address = addressOf(listener);
  const target = exchangeTarget(address, `${address}/w/edge-dns`, listener)!;
  const transport = createRootTransport(target);
  const minted: string[] = [];
  const deps = (): AuthExchangeDeps => ({
    mode,
    admissionLists: () => ({ allowedCollectives: [], allowedUsers: [] }),
    redeemer: createSignInCodeRedeemClient({
      transport,
      workspace: target.workspace,
    }),
    mint: (input) => {
      minted.push(input.principalId);
      return Promise.resolve({ token: "t", expiresAt: input.notAfter });
    },
    // a refused code counts against its caller, so each has its own
    sourceIp: `192.0.2.${++caller}`,
  });
  const exchange = async (code: string): Promise<Answer> => {
    const response = (await handleAuthExchange(
      new Request("http://127.0.0.1/auth/exchange", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),
      deps(),
    ))!;
    return { status: response.status, body: await response.json() };
  };
  const issue = async () => {
    const issued = await codes.issue("edge-dns", {
      principal: "user:alice",
      username: "alice",
      email: "alice@example.com",
      collectives: [],
      groups: [],
      expiresAt: EXPIRES_AT,
    });
    if (!issued.ok) throw new Error(issued.reason);
    return issued.code;
  };
  try {
    const madeUp = await exchange("swsc1.made-up");
    const valid = await exchange(await issue());
    abort.abort();
    await host.shutdown();
    const stopped = await exchange("swsc1.made-up");
    return {
      name: `${address} ${mode} trust-proxy=${trustProxy}`,
      madeUp,
      valid,
      stopped,
      minted,
    };
  } finally {
    transport.close();
  }
}

// each listener address the machine has
const hostnames = ["127.0.0.1"];
try {
  Deno.listen({ hostname: "::1", port: 0 }).close();
  hostnames.push("::1");
} catch {
  // no IPv6 loopback
}

const ADDRESSES = [
  (listener: string) => listener,
  () => "http://serve.acme.example",
  () => "http://serve.acme.example/swamp",
  () => "https://serve.acme.example/swamp",
];

// fetch to a name the proxy alone answers for
const control = await fetch("http://control.example/control").then(
  (response) => response.text(),
  () => "failed",
);
const cases: CaseResult[] = [];
for (const hostname of hostnames) {
  for (const trustProxy of [false, true]) {
    for (const mode of ["token", "oauth"] as const) {
      for (const addressOf of ADDRESSES) {
        cases.push(await runCase(hostname, trustProxy, mode, addressOf));
      }
    }
  }
}
await root.shutdown();
console.log("RESULT:" + JSON.stringify({ control, cases }));
Deno.exit(0);
