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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../../infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { UserError } from "../../domain/errors.ts";
import { HubLink } from "../../domain/serve/hub_link.ts";
import { MemberCredential } from "../../domain/serve/member_credential.ts";
import { ControlPlaneVaultProvider } from "../../domain/vaults/control_plane_vault_provider.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../../libswamp/repo/init.ts";
import { collect } from "../../libswamp/testing.ts";
import {
  HUB_LINK_KEY,
  HubLinkStore,
} from "../../serve/federation/hub_link_store.ts";
import { MemberCredentialVault } from "../../serve/federation/member_credential_vault.ts";
import { serveHubCommand } from "./serve_hub.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

const VERSION = "20261126.120000.0";
const HUB = "https://hub.example.com";
const MEMBER_YAML = `version: 2\nfederation:\n  hub: ${HUB}\n`;

async function withRepo(
  serveYaml: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-hub-" });
  try {
    const events = await collect(
      repoInit(createLibSwampContext(), createRepoInitDeps(VERSION), {
        path: dir,
        force: false,
        version: VERSION,
        tools: [],
      }),
    );
    assertEquals(events.some((event) => event.kind === "error"), false);
    await Deno.writeTextFile(join(dir, ".swamp", "serve.yaml"), serveYaml);
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function run(args: string[]): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await new Command()
      .throwErrors()
      .globalOption("--json", "JSON output")
      .command("hub", serveHubCommand)
      .parse(["hub", ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
  return logs;
}

interface Member {
  readonly links: HubLinkStore;
  readonly credentials: MemberCredentialVault;
  readonly credential: MemberCredential;
}

// what a serve that joined leaves in its control-plane store
async function joined(dir: string): Promise<Member> {
  const store = new FileSystemControlPlaneStore(swampPath(dir));
  const links = new HubLinkStore(store);
  const credential = MemberCredential.issue(crypto.randomUUID());
  await links.writeLink(
    HubLink.unjoined().beginJoin(HUB, crypto.randomUUID()).received({
      memberId: credential.memberId,
      memberName: "edge",
      hubName: "central",
      joinedAt: "2026-11-26T12:00:00.000Z",
    }).joined(),
  );
  const provider = new ControlPlaneVaultProvider(store, { migrate: false });
  await provider.initialize();
  const credentials = new MemberCredentialVault(provider);
  await credentials.store(credential);
  return { links, credentials, credential };
}

function instance(aliveAt: string, stoppedAt: string | null) {
  return {
    instanceId: crypto.randomUUID(),
    startedAt: aliveAt,
    aliveAt,
    lastAttemptAt: aliveAt,
    lastSuccessAt: aliveAt,
    result: "ok" as const,
    consecutiveFailures: 0,
    nextAttemptAt: null,
    stoppedAt,
  };
}

Deno.test("serveHubCommand: shows the link, takes --server, and has join and forget subcommands", () => {
  assert(serveHubCommand.getOption("server"));
  assertEquals(serveHubCommand.getCommands().map((c) => c.getName()), [
    "join",
    "forget",
  ]);
  assertEquals(
    serveHubCommand.getCommand("join")!.getOption("server"),
    undefined,
  );
  assertEquals(
    serveHubCommand.getCommand("forget")!.getOption("server"),
    undefined,
  );
});

Deno.test("serve hub: local mode refuses unless serve.yaml is a version 2 member", async () => {
  await withRepo(MEMBER_YAML.replace("version: 2\n", ""), async (dir) => {
    await assertRejects(
      () => run(["--repo-dir", dir]),
      Error,
      "not a federation member",
    );
  });
  await withRepo("version: 2\nfederation:\n  role: hub\n", async (dir) => {
    await assertRejects(
      () => run(["--repo-dir", dir]),
      Error,
      "not a federation member",
    );
  });
});

Deno.test("serve hub: local mode reports the link and instances, and no credential", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    const member = await joined(dir);
    await member.links.writeInstance(
      instance(new Date().toISOString(), null),
    );
    const logs = await run(["--repo-dir", dir]);
    const output = logs.join("\n");
    const { link } = JSON.parse(logs.at(-1)!);
    assertEquals(link.state, "joined");
    assertEquals(link.hubUrl, HUB);
    assertEquals(link.configuredHubUrl, HUB);
    assertEquals(link.joinTokenFileSet, false);
    assertEquals(link.memberName, "edge");
    assertEquals(link.instances.length, 1);
    assert(!output.includes("swfm1."));
    assert(!output.includes(member.credential.toWire().split(".")[2]));
  });
});

Deno.test("serve hub: local mode reports that serve.yaml names a join-token-file, and not its path", async () => {
  await withRepo(
    `${MEMBER_YAML}  join-token-file: join-token.txt\n`,
    async (dir) => {
      const logs = await run(["--repo-dir", dir]);
      const { link } = JSON.parse(logs.at(-1)!);
      assertEquals(link.state, "unjoined");
      assertEquals(link.joinTokenFileSet, true);
      assert(!logs.join("\n").includes("join-token.txt"));
    },
  );
});

Deno.test("serve hub forget: a non-member's refusal does not point at --server, which forget lacks", async () => {
  await withRepo("version: 2\nfederation:\n  role: hub\n", async (dir) => {
    const error = await assertRejects(
      () => run(["forget", "-y", "--repo-dir", dir]),
      Error,
      "not a federation member",
    );
    assert(!error.message.includes("--server"));
  });
});

Deno.test("serve hub forget: needs --yes in JSON mode", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    await joined(dir);
    await assertRejects(
      () => run(["forget", "--repo-dir", dir]),
      Error,
      "--yes",
    );
  });
});

Deno.test("serve hub forget: refused while a serve on the link is running", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    const member = await joined(dir);
    await member.links.writeInstance(
      instance(new Date().toISOString(), null),
    );
    await assertRejects(
      () => run(["forget", "--yes", "--repo-dir", dir]),
      Error,
      "checked in within the last",
    );
    assertEquals((await member.links.readLink()).state, "joined");
    assert((await member.credentials.read()) !== undefined);
  });
});

Deno.test("serve hub forget: clears the link and the credential once serve stopped", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    const member = await joined(dir);
    const now = new Date().toISOString();
    await member.links.writeInstance(instance(now, now));
    const logs = await run(["forget", "--yes", "--repo-dir", dir]);
    assertEquals(JSON.parse(logs.at(-1)!), {
      forgot: true,
      hubUrl: HUB,
      memberName: "edge",
    });
    assertEquals((await member.links.readLink()).state, "unjoined");
    assertEquals(await member.links.listInstances(), []);
    assertEquals(await member.credentials.read(), undefined);
  });
});

Deno.test("serve hub forget: a running serve is refused before the repository is opened to write", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    const member = await joined(dir);
    await member.links.writeInstance(
      instance(new Date().toISOString(), null),
    );
    // opening to write would fail on this key; the refusal comes first
    await Deno.writeTextFile(
      join(dir, ".swamp", "serve.yaml"),
      `${MEMBER_YAML}token-secrets:\n  vault: missing-vault\n  key: missing-key\n`,
    );
    const error = await assertRejects(
      () => run(["forget", "--yes", "--repo-dir", dir]),
      UserError,
      "Stop it first",
    );
    assertEquals(error.code, "serve_running");
  });
});

Deno.test("serve hub: an unreadable link keeps its error code in JSON mode", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    await new FileSystemControlPlaneStore(swampPath(dir)).put(
      HUB_LINK_KEY,
      new TextEncoder().encode("{}"),
    );
    const error = await assertRejects(
      () => run(["--repo-dir", dir]),
      UserError,
    );
    assertEquals(error.code, "hub_link_get_failed");
  });
});

Deno.test("serve hub join: writes a member serve.yaml naming the token file relative to the repository", async () => {
  await withRepo("port: 9090\n", async (dir) => {
    await Deno.writeTextFile(join(dir, "join-token.txt"), "edge.secret");
    const logs = await run([
      "join",
      HUB,
      "--token-file",
      join(dir, "join-token.txt"),
      "--repo-dir",
      dir,
    ]);
    const data = JSON.parse(logs.at(-1)!);
    assertEquals(data.fromVersion, 1);
    assertEquals(data.defaultConfig, true);
    const written = await Deno.readTextFile(join(dir, ".swamp", "serve.yaml"));
    assert(written.startsWith("version: 2\nport: 9090\n"));
    assert(written.includes('join-token-file: "join-token.txt"'));
    assert(!written.includes("edge.secret"));
  });
});

Deno.test("serve hub join: --config writes that file and says serve must be started with it", async () => {
  await withRepo("port: 9090\n", async (dir) => {
    await Deno.writeTextFile(join(dir, "join-token.txt"), "t");
    const logs = await run([
      "join",
      HUB,
      "--token-file",
      join(dir, "join-token.txt"),
      "--config",
      "deploy/serve.yaml",
      "--repo-dir",
      dir,
    ]);
    assertEquals(JSON.parse(logs.at(-1)!).defaultConfig, false);
    assertEquals(
      await Deno.readTextFile(join(dir, ".swamp", "serve.yaml")),
      "port: 9090\n",
    );
    assert(
      (await Deno.readTextFile(join(dir, "deploy", "serve.yaml"))).includes(
        "federation:",
      ),
    );
  });
});

Deno.test("serve hub join: a serve that already belongs to a hub is refused", async () => {
  await withRepo(MEMBER_YAML, async (dir) => {
    await Deno.writeTextFile(join(dir, "join-token.txt"), "t");
    await assertRejects(
      () =>
        run([
          "join",
          "https://other.example.com",
          "--token-file",
          join(dir, "join-token.txt"),
          "--repo-dir",
          dir,
        ]),
      UserError,
      "already has a federation block",
    );
    assertEquals(
      await Deno.readTextFile(join(dir, ".swamp", "serve.yaml")),
      MEMBER_YAML,
    );
  });
});
