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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import type { DatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import {
  parseWebhookConfig,
  type WebhookConfigEntry,
} from "../src/serve/serve_config.ts";
import {
  resolveExtensionWebhookEndpoints,
  type VaultSecretResolver,
  type WebhookEndpoint,
  WebhookService,
} from "../src/serve/webhook.ts";
import {
  buildWebhookRouteTable,
  createWebhookRouteApplier,
  createWebhookUpdater,
  type WebhookRouteApplyRecord,
  type WebhookRouteTableDeps,
} from "../src/serve/webhook_reload.ts";
import { createWebhookConfigParser } from "../src/serve/webhook_config_parser.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { VaultConfig } from "../src/domain/vaults/vault_config.ts";
import { YamlVaultConfigRepository } from "../src/infrastructure/persistence/yaml_vault_config_repository.ts";
import { loadWebhookRouteFiles } from "../src/serve/webhook_route_files.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

const vault: VaultSecretResolver = {
  get: (vaultName, key) =>
    vaultName === "hooks" && key !== "missing"
      ? Promise.resolve(`secret-${key}`)
      : Promise.resolve(""),
};

async function parse(
  configs: readonly WebhookConfigEntry[],
): Promise<WebhookEndpoint[]> {
  const parsed = await Promise.all(
    configs.map((entry) => parseWebhookConfig(entry, vault)),
  );
  // no extension is installed here, so every extension scheme is unresolvable
  return await resolveExtensionWebhookEndpoints(
    parsed,
    () => Promise.resolve(false),
    [],
  );
}

function routeFile(route: string, key = "k", extra = ""): string {
  return `route: ${route}\nworkflow: deploy\nsecret: "@vault=hooks:${key}"\n${extra}`;
}

function harness(
  dir: string,
  source: "config" | "flag" = "config",
  flagEndpoints: WebhookEndpoint[] = [],
) {
  const service = new WebhookService({
    repoDir: dir,
    syncGate: undefined,
    repoContext: {} as RepositoryContext,
    datastoreConfig: {} as DatastoreConfig,
    endpoints: [],
  });
  const updater = createWebhookUpdater({
    source,
    service,
    parse,
    flagEndpoints,
    loadRouteFiles: () => loadWebhookRouteFiles(join(dir, "webhook-routes")),
  });
  return { service, updater };
}

async function isServed(
  service: WebhookService,
  route: string,
): Promise<boolean> {
  const response = await service.handleRequest(
    new Request(`http://localhost${route}`, { method: "POST", body: "{}" }),
  );
  return response !== null;
}

Deno.test("webhook route files: a file added then reloaded is served, and deleting it removes the route", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    const { service, updater } = harness(dir);
    try {
      await Deno.writeTextFile(
        join(routes, "push.yaml"),
        routeFile("/hooks/push"),
      );
      const added = await updater([]);

      assertEquals(added.changed, 1);
      assertEquals(added.errors, []);
      assertEquals(
        service.listEndpoints().map((e) => [e.route, e.source, e.file]),
        [["/hooks/push", "file", "push.yaml"]],
      );
      assertEquals(await isServed(service, "/hooks/push"), true);

      await Deno.remove(join(routes, "push.yaml"));
      const removed = await updater([]);

      assertEquals(removed.changed, 1);
      assertEquals(service.listEndpoints(), []);
      assertEquals(await isServed(service, "/hooks/push"), false);
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: a clash and a non-vault secret are refused while other routes apply", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    await Deno.writeTextFile(join(routes, "a.yaml"), routeFile("/hooks/same"));
    await Deno.writeTextFile(join(routes, "b.yaml"), routeFile("/hooks/same"));
    await Deno.writeTextFile(
      join(routes, "literal.yaml"),
      "route: /hooks/literal\nworkflow: deploy\nsecret: plain\n",
    );
    await Deno.writeTextFile(join(routes, "ok.yaml"), routeFile("/hooks/ok"));
    const { service, updater } = harness(dir);
    try {
      const result = await updater([]);

      assertEquals(service.listEndpoints().map((e) => e.route), ["/hooks/ok"]);
      assertEquals(result.errors.length, 3);
      assertStringIncludes(
        result.errors.join("\n"),
        "b.yaml also claims this route",
      );
      assertStringIncludes(
        result.errors.join("\n"),
        "Refused webhook route file literal.yaml (route /hooks/literal): the secret must be a vault reference",
      );
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: a serve config route shadows a file route on the same path", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    await Deno.writeTextFile(
      join(routes, "gh.yaml"),
      routeFile("/hooks/gh", "file-key"),
    );
    const { service, updater } = harness(dir);
    try {
      const result = await updater([
        {
          route: "/hooks/gh",
          workflow: "deploy",
          secret: "@vault=hooks:config-key",
        },
      ]);

      const [only] = service.listEndpoints();
      assertEquals([only.route, only.source], ["/hooks/gh", "config"]);
      assertEquals(result.warnings, [
        "Shadowed webhook route file gh.yaml (route /hooks/gh): the serve config " +
        "defines the same route, which serve uses instead",
      ]);
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: route files reload in flag mode while flag routes stay fixed", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    const [flag] = await parse([{
      route: "/hooks/flag",
      workflow: "deploy",
      secret: "@vault=hooks:f",
    }]);
    const { service, updater } = harness(dir, "flag", [flag]);
    try {
      await Deno.writeTextFile(join(routes, "a.yaml"), routeFile("/hooks/a"));
      await updater([]);

      assertEquals(
        service.listEndpoints().map((e) => [e.route, e.source]),
        [["/hooks/flag", "flag"], ["/hooks/a", "file"]],
      );
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: a missing vault key or an uninstalled scheme refuses only that file, and a serve config change still applies", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    await Deno.writeTextFile(
      join(routes, "nokey.yaml"),
      routeFile("/hooks/nokey", "missing"),
    );
    await Deno.writeTextFile(
      join(routes, "ext.yaml"),
      routeFile("/hooks/ext", "k", 'scheme: "@nobody/absent"\n'),
    );
    await Deno.writeTextFile(join(routes, "ok.yaml"), routeFile("/hooks/ok"));
    const { service, updater } = harness(dir);
    try {
      const result = await updater([
        {
          route: "/hooks/from-config",
          workflow: "deploy",
          secret: "@vault=hooks:c",
        },
      ]);

      assertEquals(
        service.listEndpoints().map((e) => e.route),
        ["/hooks/from-config", "/hooks/ok"],
      );
      assertEquals(result.errors.length, 2);
      assertStringIncludes(
        result.errors.join("\n"),
        "ext.yaml (route /hooks/ext)",
      );
      assertStringIncludes(
        result.errors.join("\n"),
        "nokey.yaml (route /hooks/nokey)",
      );
    } finally {
      await service.stop();
    }
  });
});

function aliasBomb(route: string): string {
  const lines = [
    `route: ${route}`,
    "workflow: deploy",
    'secret: "@vault=hooks:k"',
    'scheme: "@acme/hook"',
    "config:",
    `  l0: &l0 [${Array(9).fill('"xxxxxxxxxx"').join(",")}]`,
  ];
  for (let i = 1; i < 9; i++) {
    lines.push(`  l${i}: &l${i} [${Array(9).fill(`*l${i - 1}`).join(",")}]`);
  }
  return lines.join("\n") + "\n";
}

function scalarAliasBomb(route: string): string {
  return [
    `route: ${route}`,
    "workflow: deploy",
    'secret: "@vault=hooks:k"',
    'scheme: "@acme/hook"',
    "config:",
    `  pad: &s "${"x".repeat(32 * 1024)}"`,
    `  events: [${Array(6000).fill("*s").join(",")}]`,
  ].join("\n") + "\n";
}

Deno.test("webhook route files: a YAML alias bomb is refused alone, and the reload after it still applies a serve config route", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    await Deno.writeTextFile(
      join(routes, "bomb.yaml"),
      aliasBomb("/hooks/bomb"),
    );
    await Deno.writeTextFile(
      join(routes, "scalar-bomb.yaml"),
      scalarAliasBomb("/hooks/scalar-bomb"),
    );
    await Deno.writeTextFile(join(routes, "ok.yaml"), routeFile("/hooks/ok"));
    const service = new WebhookService({
      repoDir: dir,
      syncGate: undefined,
      repoContext: {} as RepositoryContext,
      datastoreConfig: {} as DatastoreConfig,
      endpoints: [],
    });
    // the extension scheme resolves as if its type were installed
    const updater = createWebhookUpdater({
      source: "config",
      service,
      parse: (configs) =>
        Promise.all(configs.map((entry) => parseWebhookConfig(entry, vault))),
      loadRouteFiles: () => loadWebhookRouteFiles(routes),
    });
    try {
      const first = await updater([]);
      const second = await updater([
        { route: "/hooks/cfg9", workflow: "deploy", secret: "@vault=hooks:c" },
      ]);

      assertStringIncludes(first.errors.join("\n"), "bomb.yaml");
      assertStringIncludes(second.errors.join("\n"), "bomb.yaml");
      assertStringIncludes(second.errors.join("\n"), "scalar-bomb.yaml");
      assertEquals(
        service.listEndpoints().map((e) => e.route),
        ["/hooks/cfg9", "/hooks/ok"],
      );
      assertEquals(await isServed(service, "/hooks/cfg9"), true);
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: a reload keeps a broken file's last good route serving", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    const { service, updater } = harness(dir);
    try {
      await Deno.writeTextFile(
        join(routes, "push.yaml"),
        routeFile("/hooks/push"),
      );
      await updater([]);

      await Deno.writeTextFile(join(routes, "push.yaml"), "route: [unclosed");
      const broken = await updater([]);

      assertEquals(broken.changed, 0);
      assertEquals(broken.errors.length, 1);
      assertStringIncludes(
        broken.errors[0],
        "its last good route /hooks/push keeps serving until the file loads",
      );
      assertEquals(await isServed(service, "/hooks/push"), true);

      await Deno.writeTextFile(
        join(routes, "push.yaml"),
        routeFile("/hooks/push", "missing"),
      );
      const refused = await updater([]);
      assertEquals(refused.changed, 0);
      assertEquals(await isServed(service, "/hooks/push"), true);
    } finally {
      await service.stop();
    }
  });
});

Deno.test("webhook route files: an optional serve config route with a missing vault key is skipped, keeps its path, and goes live once the key exists", async () => {
  await withTempDir(async (dir) => {
    const routes = join(dir, "webhook-routes");
    await Deno.mkdir(routes);
    await new YamlVaultConfigRepository(dir).save(
      VaultConfig.create(crypto.randomUUID(), "hooks", "local_encryption", {
        auto_generate: true,
        base_dir: join(dir, "vault-state"),
      }),
    );
    const vaults = await VaultService.fromRepository(dir);
    await vaults.put("hooks", "op", "secret-op");
    await vaults.put("hooks", "file", "secret-file");
    await Deno.writeTextFile(
      join(routes, "new.yaml"),
      routeFile("/hooks/new", "file"),
    );

    const deps: WebhookRouteTableDeps = {
      source: "config",
      parse: createWebhookConfigParser({
        openVaults: () => VaultService.fromRepository(dir),
        resolveType: () => Promise.resolve(false),
        trustedCollectives: () => [],
      }),
      loadRouteFiles: () => loadWebhookRouteFiles(routes),
    };
    const config: WebhookConfigEntry[] = [
      { route: "/hooks/op", workflow: "deploy", secret: "@vault=hooks:op" },
      {
        route: "/hooks/new",
        workflow: "deploy",
        secret: "@vault=hooks:new",
        optional: true,
      },
    ];
    const service = new WebhookService({
      repoDir: dir,
      syncGate: undefined,
      repoContext: {} as RepositoryContext,
      datastoreConfig: {} as DatastoreConfig,
      endpoints: [],
    });
    try {
      const initialTable = await buildWebhookRouteTable(deps, config);
      service.updateEndpoints(initialTable.endpoints);
      const records: WebhookRouteApplyRecord[] = [];
      const applier = createWebhookRouteApplier({
        ...deps,
        service,
        initialTable,
        onApplied: (record) => records.push(record),
      });
      applier.announceStartup();

      assertEquals(initialTable.skipped.map((s) => [s.route, s.outage]), [[
        "/hooks/new",
        undefined,
      ]]);
      assertStringIncludes(
        initialTable.skipped[0].message,
        "Secret 'new' not found",
      );
      assertEquals(initialTable.shadowed.map((s) => s.file), ["new.yaml"]);
      assertEquals(await isServed(service, "/hooks/op"), true);
      assertEquals(await isServed(service, "/hooks/new"), false);
      assertEquals(records.map((r) => r.context.trigger), ["startup"]);

      await applier.reapplyRouteFiles({ trigger: "poll" });
      assertEquals(await isServed(service, "/hooks/new"), false);
      assertEquals(applier.status().skipped.map((s) => s.route), [
        "/hooks/new",
      ]);

      await vaults.put("hooks", "new", "secret-new");
      const reloaded = await applier.update(config);

      assertEquals(reloaded.errors, []);
      assertEquals(applier.status().skipped, []);
      assertEquals(
        service.currentEndpoints().map((e) => [e.route, e.source, e.secret]),
        [
          ["/hooks/op", "config", "secret-op"],
          ["/hooks/new", "config", "secret-new"],
        ],
      );

      let required = "";
      try {
        await buildWebhookRouteTable(deps, [{
          route: "/hooks/req",
          workflow: "deploy",
          secret: "@vault=hooks:absent",
        }]);
      } catch (error) {
        required = (error as Error).message;
      }
      assertStringIncludes(required, "Secret 'absent' not found");
    } finally {
      await service.stop();
    }
  });
});
