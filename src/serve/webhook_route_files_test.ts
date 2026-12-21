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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import type { WebhookConfigEntry } from "./serve_config.ts";
import { type WebhookEndpoint, WebhookEnvironmentError } from "./webhook.ts";
import {
  checkRouteFiles,
  checkWebhookRoutesDir,
  loadWebhookRouteFiles,
  mergeWebhookRoutes,
  parseRouteFiles,
  shadowedRouteFileMessage,
  snapshotWebhookRoutesDir,
  WebhookRoutesDirPlacementError,
  webhookRouteSourceLabel,
} from "./webhook_route_files.ts";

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

const VALID =
  'route: /hooks/push\nworkflow: deploy\nsecret: "@vault=hooks:push"\n';

function endpoint(
  route: string,
  extra: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    route,
    workflowIdOrName: "deploy",
    secret: "s",
    verifier: { scheme: "github" },
    ...extra,
  };
}

Deno.test("loadWebhookRouteFiles: a missing directory is zero routes", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await loadWebhookRouteFiles(join(dir, "absent")), {
      files: [],
      refused: [],
    });
  });
});

Deno.test("loadWebhookRouteFiles: loads one route per yaml file in name order", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, "b.yml"), VALID.replace("push", "b"));
    await Deno.writeTextFile(join(dir, "a.yaml"), VALID);

    const load = await loadWebhookRouteFiles(dir);

    assertEquals(load.refused, []);
    assertEquals(load.files.map((f) => [f.file, f.entry.route]), [
      ["a.yaml", "/hooks/push"],
      ["b.yml", "/hooks/b"],
    ]);
  });
});

Deno.test("loadWebhookRouteFiles: ignores dotfiles, other extensions and subdirectories", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, ".hidden.yaml"), VALID);
    await Deno.writeTextFile(join(dir, "README.md"), "# routes");
    await Deno.mkdir(join(dir, "nested.yaml"));
    await Deno.writeTextFile(join(dir, "nested.yaml", "x.yaml"), VALID);

    assertEquals(await loadWebhookRouteFiles(dir), { files: [], refused: [] });
  });
});

Deno.test("loadWebhookRouteFiles: refuses literal, env and file secrets naming the file and route", async () => {
  await withTempDir(async (dir) => {
    const secrets = {
      "lit.yaml": "s3cret",
      "env.yaml": "@env=X",
      "file.yaml": "@file=/etc/x",
    };
    for (const [name, secret] of Object.entries(secrets)) {
      await Deno.writeTextFile(
        join(dir, name),
        `route: /hooks/${
          name.split(".")[0]
        }\nworkflow: deploy\nsecret: "${secret}"\n`,
      );
    }

    const load = await loadWebhookRouteFiles(dir);

    assertEquals(load.files, []);
    assertEquals(load.refused.map((r) => [r.file, r.route]), [
      ["env.yaml", "/hooks/env"],
      ["file.yaml", "/hooks/file"],
      ["lit.yaml", "/hooks/lit"],
    ]);
    for (const refused of load.refused) {
      assertStringIncludes(
        refused.message,
        `webhook route file ${refused.file}`,
      );
      assertStringIncludes(refused.message, `(route ${refused.route})`);
      assertStringIncludes(refused.message, "vault reference");
    }
  });
});

Deno.test("loadWebhookRouteFiles: refuses a route outside the stricter file-route rule", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "legacy.yaml"),
      VALID.replace("/hooks/push", "/deploy"),
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "not under /hooks/");
  });
});

Deno.test("loadWebhookRouteFiles: refuses unknown keys, bad fields and non-mappings", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, "extra.yaml"), VALID + "inputs: {}\n");
    await Deno.writeTextFile(
      join(dir, "optional.yaml"),
      VALID + "optional: true\n",
    );
    await Deno.writeTextFile(
      join(dir, "noworkflow.yaml"),
      'route: /hooks/a\nsecret: "@vault=v:k"\n',
    );
    await Deno.writeTextFile(
      join(dir, "list.yaml"),
      "- /hooks/a\n- /hooks/b\n",
    );
    await Deno.writeTextFile(join(dir, "broken.yaml"), "route: [\n");

    const messages = Object.fromEntries(
      (await loadWebhookRouteFiles(dir)).refused.map((
        r,
      ) => [r.file, r.message]),
    );

    assertStringIncludes(messages["extra.yaml"], "unknown key 'inputs'");
    assertStringIncludes(messages["optional.yaml"], "unknown key 'optional'");
    assertStringIncludes(
      messages["noworkflow.yaml"],
      "Refused webhook route file noworkflow.yaml (route /hooks/a): workflow is required",
    );
    assertStringIncludes(messages["list.yaml"], "one YAML mapping");
    assertStringIncludes(messages["broken.yaml"], "not readable YAML");
  });
});

Deno.test("loadWebhookRouteFiles: two files claiming one route are both refused, each naming the other", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, "a.yaml"), VALID);
    await Deno.writeTextFile(join(dir, "b.yaml"), VALID);
    await Deno.writeTextFile(join(dir, "c.yaml"), VALID.replace("push", "c"));

    const load = await loadWebhookRouteFiles(dir);

    assertEquals(load.files.map((f) => f.file), ["c.yaml"]);
    assertEquals(load.refused.map((r) => r.file), ["a.yaml", "b.yaml"]);
    assertStringIncludes(
      load.refused[0].message,
      "b.yaml also claims this route",
    );
    assertStringIncludes(
      load.refused[1].message,
      "a.yaml also claims this route",
    );
  });
});

Deno.test({
  name:
    "loadWebhookRouteFiles: refuses a symlink whose target leaves the directory",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (root) => {
      const dir = join(root, "routes");
      await Deno.mkdir(dir);
      await Deno.writeTextFile(join(root, "outside.yaml"), VALID);
      await Deno.writeTextFile(join(dir, "inside-target.yaml.txt"), VALID);
      await Deno.symlink(join(root, "outside.yaml"), join(dir, "out.yaml"), {
        type: "file",
      });
      await Deno.symlink(
        join(dir, "inside-target.yaml.txt"),
        join(dir, "in.yaml"),
        { type: "file" },
      );

      const load = await loadWebhookRouteFiles(dir);

      assertEquals(load.files.map((f) => f.file), ["in.yaml"]);
      assertEquals(load.refused.map((r) => r.file), ["out.yaml"]);
      assertStringIncludes(
        load.refused[0].message,
        "outside the routes directory",
      );
    });
  },
});

Deno.test({
  name: "loadWebhookRouteFiles: an unreadable directory throws",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (root) => {
      const notADir = join(root, "routes");
      await Deno.writeTextFile(notADir, "");
      await assertRejects(
        () => loadWebhookRouteFiles(notADir),
        Error,
        "Failed to read webhook routes directory",
      );
    });
  },
});

Deno.test("parseRouteFiles: tags file routes and refuses only the file that fails to parse", async () => {
  const files = [
    {
      file: "a.yaml",
      entry: { route: "/hooks/a", workflow: "w", secret: "@vault=v:a" },
    },
    {
      file: "b.yaml",
      entry: { route: "/hooks/b", workflow: "w", secret: "@vault=v:b" },
    },
  ];

  const result = await parseRouteFiles(
    files,
    (configs) =>
      configs[0].route === "/hooks/a"
        ? Promise.reject(
          new Error("Vault 'v' returned an empty value for key 'a'"),
        )
        : Promise.resolve([endpoint(configs[0].route)]),
  );

  assertEquals(
    result.endpoints.map((e) => [e.route, e.source, e.file]),
    [["/hooks/b", "file", "b.yaml"]],
  );
  assertEquals(result.refused.map((r) => r.message), [
    "Refused webhook route file a.yaml (route /hooks/a): Vault 'v' returned an empty value for key 'a'",
  ]);
});

function outageEntry(
  overrides: Partial<WebhookConfigEntry> = {},
): WebhookConfigEntry {
  return {
    route: "/hooks/a",
    workflow: "w",
    secret: "@vault=v:a",
    scheme: "@acme/hook",
    config: { mode: "push", limits: { burst: 2, rate: 5 } },
    ...overrides,
  };
}

function liveFileEndpoint(
  file: string,
  entry: WebhookConfigEntry,
): WebhookEndpoint {
  return endpoint(entry.route, {
    secret: "live-secret",
    source: "file",
    file,
    routeFileEntry: entry,
  });
}

const outage = () =>
  Promise.reject(new WebhookEnvironmentError("backend timed out"));

Deno.test("parseRouteFiles: records the entry each file endpoint came from", async () => {
  const entry = outageEntry();
  const result = await parseRouteFiles(
    [{ file: "a.yaml", entry }],
    (configs) => Promise.resolve([endpoint(configs[0].route)]),
  );
  assertEquals(result.endpoints[0].routeFileEntry, entry);
  assertEquals(result.kept, []);
});

Deno.test("parseRouteFiles: an outage keeps an unchanged file's live endpoint", async () => {
  const live = liveFileEndpoint("a.yaml", outageEntry());

  const result = await parseRouteFiles(
    [{ file: "a.yaml", entry: outageEntry() }],
    outage,
    [live],
  );

  assertEquals(result.endpoints, [live]);
  assertEquals(result.refused, []);
  assertEquals(result.kept, [{
    file: "a.yaml",
    route: "/hooks/a",
    reason: "outage",
    message:
      "Kept the live endpoint for webhook route file a.yaml (route /hooks/a), unchanged since it last loaded: backend timed out",
  }]);
});

Deno.test("parseRouteFiles: reordered keys still count as an unchanged file", async () => {
  const live = liveFileEndpoint("a.yaml", outageEntry());
  const reordered: WebhookConfigEntry = {
    config: { limits: { rate: 5, burst: 2 }, mode: "push" },
    secret: "@vault=v:a",
    scheme: "@acme/hook",
    workflow: "w",
    route: "/hooks/a",
  };

  const result = await parseRouteFiles(
    [{ file: "a.yaml", entry: reordered }],
    outage,
    [live],
  );

  assertEquals(result.endpoints, [live]);
});

Deno.test("parseRouteFiles: an outage refuses a file that changed since it loaded", async () => {
  for (
    const changed of [
      outageEntry({ secret: "@vault=v:rotated" }),
      outageEntry({ workflow: "other" }),
      outageEntry({ config: { mode: "push", limits: { burst: 3, rate: 5 } } }),
    ]
  ) {
    const result = await parseRouteFiles(
      [{ file: "a.yaml", entry: changed }],
      outage,
      [liveFileEndpoint("a.yaml", outageEntry())],
    );
    assertEquals(result.endpoints, []);
    assertEquals(result.kept, []);
    assertEquals(result.refused.map((r) => r.message), [
      "Refused webhook route file a.yaml (route /hooks/a): backend timed out",
    ]);
  }
});

Deno.test("parseRouteFiles: YAML timestamps and binary values count toward an unchanged file", async () => {
  const withValues = (since: string, bytes: number[]) =>
    outageEntry({
      config: { since: new Date(since), key: new Uint8Array(bytes) },
    });
  const live = liveFileEndpoint(
    "a.yaml",
    withValues("2024-01-01T00:00:00Z", [1, 2]),
  );

  const same = await parseRouteFiles(
    [{ file: "a.yaml", entry: withValues("2024-01-01T00:00:00Z", [1, 2]) }],
    outage,
    [live],
  );
  assertEquals(same.endpoints, [live]);

  for (
    const changed of [
      withValues("2025-06-01T00:00:00Z", [1, 2]),
      withValues("2024-01-01T00:00:00Z", [1, 3]),
      outageEntry({
        config: { since: "2024-01-01T00:00:00.000Z", key: [1, 2] },
      }),
    ]
  ) {
    const result = await parseRouteFiles(
      [{ file: "a.yaml", entry: changed }],
      outage,
      [live],
    );
    assertEquals(result.endpoints, []);
    assertEquals(result.refused.length, 1);
  }
});

Deno.test("parseRouteFiles: an outage refuses a file with no live endpoint of its own", async () => {
  const entry = outageEntry();
  for (
    const previous of [
      [],
      [liveFileEndpoint("other.yaml", entry)],
      [endpoint("/hooks/a", { source: "config", routeFileEntry: entry })],
      [endpoint("/hooks/a", { source: "file", file: "a.yaml" })],
    ]
  ) {
    const result = await parseRouteFiles(
      [{ file: "a.yaml", entry }],
      outage,
      previous,
    );
    assertEquals(result.endpoints, []);
    assertEquals(result.kept, []);
    assertEquals(result.refused.length, 1);
  }
});

Deno.test("parseRouteFiles: a refusal about the file is not kept even with a live endpoint", async () => {
  const live = liveFileEndpoint("a.yaml", outageEntry());

  const result = await parseRouteFiles(
    [{ file: "a.yaml", entry: outageEntry() }],
    () => Promise.reject(new Error("Secret 'a' not found in vault 'v'")),
    [live],
  );

  assertEquals(result.endpoints, []);
  assertEquals(result.kept, []);
  assertEquals(result.refused.map((r) => r.message), [
    "Refused webhook route file a.yaml (route /hooks/a): Secret 'a' not found in vault 'v'",
  ]);
});

Deno.test("mergeWebhookRoutes: a reserved route shadows a file route on its path", () => {
  const { endpoints, shadowed } = mergeWebhookRoutes(
    [],
    [
      endpoint("/hooks/a", { source: "file", file: "a.yaml" }),
      endpoint("/hooks/b", { source: "file", file: "b.yaml" }),
    ],
    ["/hooks/a"],
  );

  assertEquals(endpoints.map((e) => e.route), ["/hooks/b"]);
  assertEquals(shadowed, [{ file: "a.yaml", route: "/hooks/a", by: "config" }]);
});

Deno.test("mergeWebhookRoutes: an operator route wins and the file route is shadowed", () => {
  const { endpoints, shadowed } = mergeWebhookRoutes(
    [
      endpoint("/hooks/a", { source: "flag" }),
      endpoint("/hooks/b", { source: "config" }),
    ],
    [
      endpoint("/hooks/a", { source: "file", file: "a.yaml" }),
      endpoint("/hooks/b", { source: "file", file: "b.yaml" }),
      endpoint("/hooks/c", { source: "file", file: "c.yaml" }),
    ],
  );

  assertEquals(endpoints.map((e) => [e.route, e.source]), [
    ["/hooks/a", "flag"],
    ["/hooks/b", "config"],
    ["/hooks/c", "file"],
  ]);
  assertEquals(shadowed, [
    { file: "a.yaml", route: "/hooks/a", by: "flag" },
    { file: "b.yaml", route: "/hooks/b", by: "config" },
  ]);
  assertStringIncludes(
    shadowedRouteFileMessage(shadowed[0]),
    "a --webhook flag",
  );
});

Deno.test("webhookRouteSourceLabel: renders a file route as file:<name>", () => {
  assertEquals(
    webhookRouteSourceLabel({ source: "file", file: "a.yaml" }),
    "file:a.yaml",
  );
  assertEquals(webhookRouteSourceLabel({ source: "flag" }), "flag");
  assertEquals(webhookRouteSourceLabel({}), "config");
});

Deno.test("checkWebhookRoutesDir: refuses a directory that is or sits inside an extension directory", async () => {
  await withTempDir(async (root) => {
    const extensions = join(root, "extensions");
    await Deno.mkdir(join(extensions, "webhooks"), { recursive: true });

    for (
      const dir of [
        extensions,
        join(extensions, "webhooks"),
        join(extensions, "webhooks", "routes"),
      ]
    ) {
      await assertRejects(
        () => checkWebhookRoutesDir(dir, [extensions]),
        Error,
        "holds extension code",
      );
    }
    await checkWebhookRoutesDir(join(root, "webhook-routes"), [extensions]);
    await checkWebhookRoutesDir(join(root, "extensions-routes"), [extensions]);
  });
});

Deno.test({
  name: "checkWebhookRoutesDir: a symlink cannot alias an extension directory",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (root) => {
      const extensions = join(root, "extensions");
      await Deno.mkdir(extensions);
      await Deno.symlink(extensions, join(root, "webhook-routes"), {
        type: "dir",
      });

      await assertRejects(
        () => checkWebhookRoutesDir(join(root, "webhook-routes"), [extensions]),
        Error,
        "holds extension code",
      );
    });
  },
});

Deno.test({
  name:
    "checkWebhookRoutesDir: a missing routes directory reached through a symlink is still refused",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (root) => {
      const real = join(root, "real");
      await Deno.mkdir(join(real, "extensions"), { recursive: true });
      await Deno.symlink(real, join(root, "link"), { type: "dir" });

      await assertRejects(
        () =>
          checkWebhookRoutesDir(
            join(root, "link", "extensions", "webhooks", "routes"),
            [join(real, "extensions")],
          ),
        Error,
        "holds extension code",
      );
      await checkWebhookRoutesDir(join(root, "link", "routes"), [
        join(real, "extensions"),
      ]);
    });
  },
});

Deno.test("loadWebhookRouteFiles: refuses a file over the size cap", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "big.yaml"),
      VALID + `# ${"x".repeat(70 * 1024)}\n`,
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "a route file may hold at most");
  });
});

Deno.test({
  name:
    "loadWebhookRouteFiles: refuses a yaml-named symlink to a directory as not a regular file",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      await Deno.mkdir(join(dir, "sub"));
      await Deno.symlink(join(dir, "sub"), join(dir, "dir.yaml"), {
        type: "dir",
      });

      const [refused] = (await loadWebhookRouteFiles(dir)).refused;

      assertStringIncludes(refused.message, "not a regular file");
    });
  },
});

Deno.test("checkRouteFiles: reports refused files and shadowed routes with the file's workflow", async () => {
  await withTempDir(async (root) => {
    const dir = join(root, "webhook-routes");
    await Deno.mkdir(dir);
    await Deno.writeTextFile(join(dir, "gh.yaml"), VALID.replace("push", "gh"));
    await Deno.writeTextFile(join(dir, "bad.yaml"), "route: /hooks/bad\n");

    const check = await checkRouteFiles(dir, [join(root, "extensions")], [
      { route: "/hooks/gh", source: "config" },
    ]);

    assertEquals(check.refused.map((r) => r.file), ["bad.yaml"]);
    assertEquals(check.shadowed, [
      { file: "gh.yaml", route: "/hooks/gh", by: "config", workflow: "deploy" },
    ]);
  });
});

Deno.test("checkRouteFiles: a routes directory inside extension code is reported, not thrown", async () => {
  await withTempDir(async (root) => {
    const extensions = join(root, "extensions");
    await Deno.mkdir(extensions);

    const check = await checkRouteFiles(join(extensions, "routes"), [
      extensions,
    ], []);

    assertEquals(check.refused, []);
    assertStringIncludes(check.directoryError ?? "", "holds extension code");
  });
});

Deno.test("loadWebhookRouteFiles: refuses YAML anchors and aliases", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "alias.yaml"),
      VALID + 'scheme: "@acme/hook"\nconfig:\n  a: &a [1, 2]\n  b: *a\n',
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "YAML anchors and aliases");
  });
});

Deno.test("loadWebhookRouteFiles: refuses nesting deeper than the cap", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "deep.yaml"),
      VALID + 'scheme: "@acme/hook"\nconfig:\n  a: ' + "[".repeat(40) +
        "]".repeat(40) + "\n",
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "nests deeper than");
  });
});

Deno.test("loadWebhookRouteFiles: refuses scalar aliases that repeat text past the file size", async () => {
  await withTempDir(async (dir) => {
    const aliases = Array(2000).fill("*s").join(",");
    await Deno.writeTextFile(
      join(dir, "scalar.yaml"),
      VALID +
        `scheme: "@acme/hook"\nconfig:\n  pad: &s "${"x".repeat(1024)}"\n` +
        `  events: [${aliases}]\n`,
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "only YAML aliases produce");
  });
});

Deno.test("loadWebhookRouteFiles: refuses aliased keys that repeat text past the file size", async () => {
  await withTempDir(async (dir) => {
    const nested = Array.from(
      { length: 200 },
      (_, i) => `  m${i}: {*k : 1}`,
    ).join("\n");
    await Deno.writeTextFile(
      join(dir, "keys.yaml"),
      VALID +
        `scheme: "@acme/hook"\nconfig:\n  key: &k "${
          "k".repeat(1024)
        }"\n${nested}\n`,
    );

    const [refused] = (await loadWebhookRouteFiles(dir)).refused;

    assertStringIncludes(refused.message, "only YAML aliases produce");
  });
});

Deno.test("loadWebhookRouteFiles: a large route file without aliases is not mistaken for one", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "big-ok.yaml"),
      VALID +
        `scheme: "@acme/hook"\nconfig:\n  note: "${"y".repeat(60 * 1024)}"\n`,
    );

    const load = await loadWebhookRouteFiles(dir);

    assertEquals(load.refused, []);
    assertEquals(load.files.map((f) => f.file), ["big-ok.yaml"]);
  });
});

Deno.test("snapshotWebhookRoutesDir: a missing directory has a stable snapshot", async () => {
  await withTempDir(async (dir) => {
    const absent = join(dir, "absent");
    assertEquals(
      await snapshotWebhookRoutesDir(absent),
      await snapshotWebhookRoutesDir(absent),
    );
  });
});

Deno.test("snapshotWebhookRoutesDir: changes when a route file is added, edited or removed", async () => {
  await withTempDir(async (dir) => {
    const empty = await snapshotWebhookRoutesDir(dir);
    await Deno.writeTextFile(join(dir, "a.yaml"), VALID);
    const added = await snapshotWebhookRoutesDir(dir);
    assertEquals(added === empty, false);
    assertEquals(await snapshotWebhookRoutesDir(dir), added);

    await Deno.writeTextFile(
      join(dir, "a.yaml"),
      VALID.replace("push", "pull"),
    );
    const edited = await snapshotWebhookRoutesDir(dir);
    assertEquals(edited === added, false);

    await Deno.remove(join(dir, "a.yaml"));
    assertEquals(await snapshotWebhookRoutesDir(dir), empty);
  });
});

Deno.test("snapshotWebhookRoutesDir: ignores files the loader ignores", async () => {
  await withTempDir(async (dir) => {
    const empty = await snapshotWebhookRoutesDir(dir);
    await Deno.writeTextFile(join(dir, ".hidden.yaml"), VALID);
    await Deno.writeTextFile(join(dir, "notes.txt"), "x");
    await Deno.mkdir(join(dir, "sub.yaml"));
    assertEquals(await snapshotWebhookRoutesDir(dir), empty);
  });
});

Deno.test("checkWebhookRoutesDir: a placement refusal has its own error type", async () => {
  await withTempDir(async (dir) => {
    const extensions = join(dir, "extensions");
    await Deno.mkdir(join(extensions, "routes"), { recursive: true });
    await assertRejects(
      () => checkWebhookRoutesDir(join(extensions, "routes"), [extensions]),
      WebhookRoutesDirPlacementError,
    );
  });
});

Deno.test("snapshotWebhookRoutesDir: a symlink leaving the directory counts by its target, unread", async () => {
  if (Deno.build.os === "windows") return;
  await withTempDir(async (dir) => {
    const routes = join(dir, "routes");
    await Deno.mkdir(routes);
    const outside = join(dir, "outside.yaml");
    await Deno.writeTextFile(outside, VALID);
    await Deno.symlink(outside, join(routes, "a.yaml"), { type: "file" });

    const before = await snapshotWebhookRoutesDir(routes);
    await Deno.writeTextFile(outside, VALID.replace("push", "pull"));
    assertEquals(await snapshotWebhookRoutesDir(routes), before);
    assertStringIncludes(before, "a.yaml:outside:");
  });
});

Deno.test("loadWebhookRouteFiles: a route file can set reject-repeats", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "push.yaml"),
      VALID + "reject-repeats: true\n",
    );
    await Deno.writeTextFile(
      join(dir, "bad.yaml"),
      VALID.replace("/hooks/push", "/hooks/bad") + "reject-repeats: yes\n",
    );
    const load = await loadWebhookRouteFiles(dir);
    assertEquals(load.files.map((f) => f.entry["reject-repeats"]), [true]);
    assertStringIncludes(
      load.refused[0].message,
      "reject-repeats must be true or false",
    );
  });
});
