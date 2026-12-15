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
import { classifyServeOption } from "../../domain/serve/attached_settings.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { serveCommand } from "./serve.ts";
import { attachedStartRefusals, serveOptionSpecs } from "./serve_attach.ts";

await initializeLogging({});

const SPECS = serveOptionSpecs(serveCommand.getBaseOptions(true));

Deno.test("serveOptionSpecs: every option of swamp serve has the classification an attached start gives it", () => {
  const byKind: Record<string, string[]> = {};
  for (const spec of SPECS) {
    (byKind[classifyServeOption(spec)] ??= []).push(spec.name);
  }
  for (const names of Object.values(byKind)) names.sort();
  assertEquals(byKind["allowed"], ["repo-dir"]);
  assertEquals(byKind["config"], ["config"]);
  assertEquals(byKind["host-yaml"], [
    "address",
    "cert-file",
    "host",
    "key-file",
    "oauth-client-secret-file",
    "port",
    "trust-proxy",
    "trusted-proxy-hops",
  ]);
  assertEquals(byKind["unsupported"], ["reuse-port", "trusted-hosts"]);
  assertEquals(byKind["shell-env"], ["club-api-key-file"]);
  assertEquals(byKind["host-only"], [
    "exit-on-stdin-close",
    "host-address",
    "host-console",
    "host-workspaces-dir",
    "hosted-workspace",
    "json-log-lines",
    "root-address",
    "root-listener",
  ]);
  // every other option is a repo setting, which belongs in serve.yaml
  assertEquals(
    byKind["serve-yaml"].length,
    SPECS.length - Object.entries(byKind)
      .filter(([kind]) => kind !== "serve-yaml")
      .reduce((n, [, names]) => n + names.length, 0),
  );
  assertEquals(
    SPECS.some((spec) => ["json", "log-level", "quiet"].includes(spec.name)),
    false,
  );
});

async function withRepo(
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir();
  try {
    await fn(repoDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

Deno.test("serveOptionSpecs: no option of swamp serve has a short flag, which the refusals cannot see", () => {
  const short = SPECS.flatMap((spec) => spec.flags)
    .filter((flag) => /^-[^-]/.test(flag));
  assertEquals(short, []);
});

Deno.test("attachedStartRefusals: the host console flag given by hand is refused as one only a host gives", async () => {
  await withRepo(async (repoDir) => {
    const refusals = await attachedStartRefusals({
      options: SPECS,
      env: {},
      repoDir,
      hostYamlPath: "/cfg/host.yaml",
      args: ["serve", "--host-console"],
    });
    assertEquals(refusals.length, 1);
    assertStringIncludes(refusals[0], "--host-console");
    assertStringIncludes(refusals[0], "only by a serve host");
  });
});

Deno.test("attachedStartRefusals: general options pass, and each serve flag, serve variable and serve.yaml listener key is refused", async () => {
  await withRepo(async (repoDir) => {
    const base = {
      options: SPECS,
      env: {} as Record<string, string>,
      repoDir,
      hostYamlPath: "/cfg/host.yaml",
    };
    assertEquals(
      await attachedStartRefusals({
        ...base,
        args: ["serve", "--json", "--log-level", "debug", "--repo-dir", "."],
      }),
      [],
    );
    const flags = await attachedStartRefusals({
      ...base,
      args: ["serve", "--port", "1", "--reuse-port", "--auth-mode=token"],
    });
    assertEquals(flags.length, 3);
    assertStringIncludes(flags.join("\n"), "/cfg/host.yaml");
    assertStringIncludes(
      flags.join("\n"),
      join(repoDir, ".swamp", "serve.yaml"),
    );
    const variables = await attachedStartRefusals({
      ...base,
      args: ["serve"],
      env: { SWAMP_MCP: "1", SWAMP_CA_CERT: "/ca.pem", SWAMP_REUSE_PORT: "1" },
    });
    assertEquals(variables.length, 2);
    const datastore = await attachedStartRefusals({
      ...base,
      args: ["serve"],
      env: { SWAMP_DATASTORE: "filesystem:/elsewhere" },
    });
    assertEquals(datastore.length, 1);
    assertStringIncludes(datastore[0], "SWAMP_DATASTORE");
    assertStringIncludes(datastore[0], join(repoDir, ".swamp.yaml"));
    await Deno.mkdir(join(repoDir, ".swamp"));
    await Deno.writeTextFile(
      join(repoDir, ".swamp", "serve.yaml"),
      "port: 9090\ntls:\n  cert-file: c\nauth:\n  mode: token\n",
    );
    const keys = await attachedStartRefusals({ ...base, args: ["serve"] });
    assertEquals(keys.length, 2);
    assertStringIncludes(keys[0], "port in");
    assertStringIncludes(keys[1], "tls.cert-file in");
  });
});
