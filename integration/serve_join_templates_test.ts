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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertFalse } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { clearServeUnreachableLatches } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { JoinTemplates } from "../src/serve/join_templates.ts";
import { currentProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import {
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";
import {
  BOB_GRANTS,
  CAROL_GRANTS,
  type Member,
  type MemberState,
  openMember,
  seed,
  stateOf,
} from "./join_snapshot_harness.ts";

await initializeLogging({});

async function joined(
  server: Server,
  root: string,
  name: string,
  token: string,
  options: { readonly noJoin?: boolean } = {},
): Promise<{ state: MemberState; baseReads: number }> {
  const member: Member = await openMember(server, root, name, token, options);
  try {
    const signal = new AbortController().signal;
    await member.template.catchUp(signal);
    await member.template.catchUp(signal);
    return {
      state: await stateOf(server, member),
      baseReads: member.baseReads(),
    };
  } finally {
    await member.template.close();
  }
}

// serve answers a build's requests in its own runtime, never the template's
let answeredOutsideServe = 0;

async function withTemplates(
  fn: (
    server: Server,
    root: string,
    templates: () => JoinTemplates,
    secretId: string,
  ) => Promise<void>,
): Promise<void> {
  answeredOutsideServe = 0;
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-templates-" }),
  );
  let templates: JoinTemplates | undefined;
  try {
    await withServer(
      [...writer(), ...BOB_GRANTS, ...CAROL_GRANTS],
      async (server) => {
        const seeded = await seed(server, 8, 5);
        await templates!.start();
        try {
          await fn(server, root, () => templates!, seeded.secretId);
        } finally {
          await templates!.stop();
        }
      },
      undefined,
      {
        joinSnapshotsFrom: (answerAs, v3) => {
          const serveRuntime = currentProcessRuntime();
          templates = new JoinTemplates({
            root: join(root, "templates"),
            namespace: "",
            serverUrl: "http://join-template.invalid",
            diskBytes: Number.MAX_SAFE_INTEGER,
            refreshMs: 50,
            builds: () => true,
            answerAs: (req, caller, recorder) => {
              if (currentProcessRuntime() !== serveRuntime) {
                answeredOutsideServe++;
              }
              return answerAs(req, caller, recorder);
            },
            compactionPoint: () => v3.commitStore.compactionPoint(),
          });
          return templates;
        },
      },
    );
  } finally {
    clearServeUnreachableLatches();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

Deno.test({
  name:
    "join templates: a caller whose grants answer as a template's builder's installs it and equals its own classic join; one with wider grants never does",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates, secretId) => {
      // bob's first join finds none and asks for one
      const first = await joined(server, root, "bob-first", "bob-token");
      assert(first.baseReads > 0, "bob's first join loads the base");
      await waitFor(
        () => templates().size === 1,
        "bob's template to be built",
        {
          timeoutMs: 60_000,
        },
      );

      const carolClassic = await joined(
        server,
        root,
        "carol-classic",
        "carol-token",
        { noJoin: true },
      );
      const carol = await joined(server, root, "carol", "carol-token");
      assertEquals(carol.baseReads, 0, "carol installed bob's template");
      assertEquals(carol.state.files, carolClassic.state.files);
      assertEquals(carol.state.readModel, carolClassic.state.readModel);
      assertEquals(carol.state.catalog, carolClassic.state.catalog);
      assertEquals(carol.state.commits, carolClassic.state.commits);
      assertFalse(JSON.stringify(carol.state).includes(secretId));

      // alice may read the hidden behavior: bob's template never answers for her
      const alice = await joined(server, root, "alice", "alice-token");
      assert(alice.baseReads > 0, "alice's join loads the base");
      assert(JSON.stringify(alice.state).includes(secretId));
      assertEquals(
        answeredOutsideServe,
        0,
        "every build request was answered in serve's runtime",
      );
    });
  },
});
