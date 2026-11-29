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

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import { createLibSwampContext } from "../context.ts";
import type { Version2Readiness } from "../../serve/serve_config.ts";
import {
  ALREADY_FEDERATED_CODE,
  hubJoin,
  type HubJoinEvent,
} from "./hub_join.ts";

const HUB = "https://hub.example.com";

interface Run {
  readonly events: HubJoinEvent[];
  readonly written: string | null;
}

async function join(
  existing: string | null,
  options: {
    readiness?: Version2Readiness | null;
    hubUrl?: string;
    tokenFileExists?: boolean;
  } = {},
): Promise<Run> {
  let written: string | null = null;
  const events: HubJoinEvent[] = [];
  for await (
    const event of hubJoin(createLibSwampContext({}), {
      readConfig: () => Promise.resolve(existing),
      readiness: (text) =>
        text !== existing
          ? null
          : options.readiness === undefined
          ? existing === null ? null : {
            path: "/repo/.swamp/serve.yaml",
            version: /^version: 2$/m.test(existing) ? 2 : 1,
            ready: true,
            refusals: [],
          }
          : options.readiness,
      writeConfig: (text) => {
        written = text;
        return Promise.resolve();
      },
      tokenFileExists: () => Promise.resolve(options.tokenFileExists ?? true),
    }, {
      configPath: "/repo/.swamp/serve.yaml",
      defaultConfig: true,
      hubUrl: options.hubUrl ?? HUB,
      tokenFile: "join-token.txt",
    })
  ) {
    events.push(event);
  }
  return { events, written };
}

function completed(run: Run) {
  const event = run.events.at(-1);
  assert(event?.kind === "completed", JSON.stringify(event));
  return event.data;
}

function failed(run: Run) {
  const event = run.events.at(-1);
  assert(event?.kind === "error", JSON.stringify(event));
  return event.error;
}

const MEMBER_BLOCK = {
  hub: HUB,
  "join-token-file": "join-token.txt",
};

Deno.test("hubJoin: with no serve.yaml, writes a minimal version 2 member file", async () => {
  const run = await join(null);
  assertEquals(completed(run).fromVersion, "none");
  assertEquals(parseYaml(run.written!), {
    version: 2,
    federation: MEMBER_BLOCK,
  });
});

Deno.test("hubJoin: a clean version 1 file is moved to version 2 and gains the block, keeping its lines", async () => {
  const existing = "# edge\nport: 9090 # lb\n";
  const run = await join(existing);
  assertEquals(completed(run).fromVersion, 1);
  assert(run.written!.startsWith(`version: 2\n${existing}`));
  assertEquals(parseYaml(run.written!), {
    version: 2,
    port: 9090,
    federation: MEMBER_BLOCK,
  });
});

Deno.test("hubJoin: a version 1 file version 2 would refuse is left alone, naming the keys", async () => {
  const run = await join("prot: 9090\n", {
    readiness: {
      path: "/repo/.swamp/serve.yaml",
      version: 1,
      ready: false,
      refusals: [{ key: "prot", suggestion: "port" }],
    },
  });
  const error = failed(run);
  assertEquals(error.code, "not_ready_for_version_2");
  assert(error.message.includes("prot (did you mean port?)"));
  assertEquals(run.written, null);
});

Deno.test("hubJoin: a version 2 file gains the block", async () => {
  const run = await join("version: 2\nport: 1\n");
  assertEquals(completed(run).fromVersion, 2);
  assertEquals(parseYaml(run.written!), {
    version: 2,
    port: 1,
    federation: MEMBER_BLOCK,
  });
});

Deno.test("hubJoin: a file that is already a hub or a member is refused with the way to move", async () => {
  for (
    const existing of [
      "version: 2\nfederation:\n  role: hub\n",
      "version: 2\nfederation:\n  hub: https://other.example\n",
      "federation:\n  hub: https://other.example\n",
    ]
  ) {
    const run = await join(existing);
    const error = failed(run);
    assertEquals(error.code, ALREADY_FEDERATED_CODE, existing);
    assert(error.message.includes("swamp serve member remove"));
    assertEquals(run.written, null);
  }
});

Deno.test("hubJoin: an invalid hub URL is refused without echoing it", async () => {
  for (
    const hubUrl of [
      "https://user:s3cret@hub.example.com",
      "http://hub.example.com",
      "https://hub.example.com/?token=s3cret",
      "not a url s3cret",
    ]
  ) {
    const run = await join(null, { hubUrl });
    const error = failed(run);
    assertEquals(error.code, "invalid_hub_url");
    assert(!error.message.includes("s3cret"), error.message);
    assert(!error.message.includes("hub.example.com"), error.message);
    assertEquals(run.written, null);
  }
});

Deno.test("hubJoin: a missing token file is refused before anything is written", async () => {
  const run = await join(null, { tokenFileExists: false });
  assertEquals(failed(run).code, "token_file_missing");
  assertEquals(run.written, null);
});

Deno.test("hubJoin: the hub URL is written normalised", async () => {
  const run = await join(null, { hubUrl: "https://hub.example.com/team/" });
  assertEquals(completed(run).hubUrl, "https://hub.example.com/team");
});
