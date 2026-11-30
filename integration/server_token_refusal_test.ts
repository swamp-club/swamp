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

import { assert, assertEquals, assertExists } from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import {
  createServerTokenCreateDeps,
  serverTokenCreate,
} from "../src/libswamp/access/token_create.ts";
import {
  createVaultCreateDeps,
  vaultCreate,
} from "../src/libswamp/vaults/create.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import type { AccessDecisionService } from "../src/domain/access/access_decision_service.ts";
import type { PolicySnapshotLoader } from "../src/domain/access/policy_snapshot_loader.ts";
import {
  type AdminAuthDeps,
  authenticateToken,
} from "../src/serve/admin_auth.ts";
import { authenticateHttpCaller } from "../src/serve/http_caller_auth.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import {
  authenticateServerToken,
  TOKEN_REFUSED_MESSAGE,
} from "../src/serve/token_auth.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

function denyAll(): PolicySnapshotLoader {
  const service: AccessDecisionService = {
    decide: () => null,
    explain: () => [],
    hasAnyGrantForKind: () => false,
    decideAll: () => null,
  };
  return { decisionService: service } as unknown as PolicySnapshotLoader;
}

async function captured(fn: () => Promise<void>): Promise<LogRecord[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: [], lowestLevel: "debug", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return records;
}

function rendered(record: LogRecord): string {
  return record.message.map((part) =>
    typeof part === "string" ? part : JSON.stringify(part)
  ).join("") + JSON.stringify(record.properties);
}

Deno.test("server token refusal: an unknown name and a known name with a wrong secret get the same 401, and only serve's log tells them apart", async () => {
  resetRateLimitState();
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-token-refusal-" });
  const repoContext = createRepositoryContext({ repoDir });
  try {
    const libCtx = createLibSwampContext();
    const version = "20260101.120000.0";
    const initEvents = await collect(
      repoInit(libCtx, createRepoInitDeps(version), {
        path: repoDir,
        force: false,
        version,
        tools: [],
      }),
    );
    assertEquals(initEvents.some((event) => event.kind === "error"), false);
    const vaultEvents = await collect(
      vaultCreate(libCtx, await createVaultCreateDeps(repoDir), {
        vaultType: "local_encryption",
        name: "local",
        config: { auto_generate: true, base_dir: repoDir },
        repoDir,
      }),
    );
    assertEquals(vaultEvents.some((event) => event.kind === "error"), false);
    const name = `member-${crypto.randomUUID().slice(0, 8)}`;
    const mintEvents = await collect(
      serverTokenCreate(
        libCtx,
        await createServerTokenCreateDeps(libCtx, repoDir, repoContext),
        {
          name,
          principalId: "user:member",
          principalEmail: "member@example.com",
          durationMs: 60_000,
          vaultName: "local",
        },
      ),
    );
    const mint = mintEvents.find((event) => event.kind === "completed");
    assertExists(mint);
    if (mint.kind !== "completed") return;
    const secret = await VaultService.fromRepository(repoDir).then((vault) =>
      vault.get(
        mint.data.vaultRef.vaultName,
        mint.data.vaultRef.secretKey,
        "test:token-refusal",
      )
    );

    const unknown = `nobody-${crypto.randomUUID().slice(0, 8)}.${secret}`;
    const wrong = `${name}.not-the-secret-${crypto.randomUUID()}`;
    const malformed = `no-dot-${crypto.randomUUID()}`;
    const overLong = `${name}.${"x".repeat(600)}`;
    const adminDeps: AdminAuthDeps = {
      authMode: "token",
      tokenAdmission: null,
      repoDir,
      repoContext,
      policySnapshotLoader: denyAll(),
      trustProxy: false,
    };
    const bodies: Record<string, string[]> = {};
    let ip = 0;
    const records = await captured(async () => {
      for (const [label, token] of Object.entries({ unknown, wrong })) {
        const http = await authenticateHttpCaller(
          new Request("http://localhost/api/v1/request", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          }),
          `192.0.2.${++ip}`,
          {
            authMode: "token",
            authenticate: (presented) =>
              authenticateServerToken(presented, repoDir, repoContext, null),
          },
        );
        assert(http instanceof Response, label);
        const admin = await authenticateToken(
          new Request("http://localhost/api/v1/health/stream", {
            headers: { authorization: `Bearer ${token}` },
          }),
          `192.0.2.${++ip}`,
          adminDeps,
        );
        assert(!admin.ok, label);
        bodies[label] = [
          `${http.status} ${await http.text()}`,
          `${admin.response.status} ${await admin.response.text()}`,
        ];
      }
      for (const token of [malformed, overLong]) {
        await authenticateServerToken(token, repoDir, repoContext, null);
      }
    });

    assertEquals(bodies.unknown, bodies.wrong);
    assertEquals(bodies.unknown[1], `401 ${TOKEN_REFUSED_MESSAGE}`);
    assert(bodies.unknown[0].startsWith("401 "));
    assert(bodies.unknown[0].includes(TOKEN_REFUSED_MESSAGE));

    const lines = records.map(rendered);
    assert(lines.some((line) => line.includes("no-definition")));
    assert(lines.some((line) => line.includes("secret-mismatch")));
    assert(
      lines.filter((line) => line.includes("invalid-format")).length >= 2,
      "the over-long and malformed refusals are logged",
    );
    for (
      const text of [secret, "not-the-secret-", malformed, "x".repeat(600)]
    ) {
      assertEquals(
        lines.filter((line) => line.includes(text)),
        [],
        "no presented token text is logged",
      );
    }
    // a refusal makes no noise in the vault layer
    const vaultNoise = records.filter((record) =>
      record.category.some((part) => part.includes("vault")) &&
      (record.level === "warning" || record.level === "error" ||
        record.level === "fatal")
    );
    assertEquals(vaultNoise.map(rendered), []);
  } finally {
    const cleanup = Deno.remove(repoDir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});
