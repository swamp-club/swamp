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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  datastoreServe,
  localDatastoreOf,
} from "../src/cli/local_serve_deps.ts";
import "../src/domain/models/models.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { HostRecord } from "../src/domain/serve/host_record.ts";
import { writeHostRecord } from "../src/infrastructure/persistence/host_record_file.ts";
import { writeHostedWorkspaceStatus } from "../src/infrastructure/persistence/hosted_workspace_status_file.ts";
import { HostedWorkspace } from "../src/domain/serve/hosted_workspace.ts";
import { HostedWorkspaceFileRepository } from "../src/infrastructure/persistence/hosted_workspace_file_repository.ts";
import { LocalServeMarkFileRepository } from "../src/infrastructure/persistence/local_serve_mark_file.ts";

await initializeLogging({});

Deno.test("local serve on a shared datastore: the serve that leads it is found by its lease, and its address only when this user's host runs it", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-local-shared-" }),
  );
  try {
    const team = join(dir, "team");
    const stateDir = join(dir, "host");
    await Deno.mkdir(stateDir);
    await initializeV3Datastore(team, "test");
    const repo = async (name: string) => {
      const folder = join(dir, name);
      await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
      await Deno.writeTextFile(
        join(folder, ".swamp.yaml"),
        `swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\ndatastore:\n  type: filesystem\n  path: '${team}'\n`,
      );
      return folder;
    };
    const [mine, other] = [await repo("mine"), await repo("other")];
    const look = () =>
      datastoreServe(
        mine,
        stateDir,
        () => Promise.resolve("http://127.0.0.1:8080"),
      );
    assertEquals(await localDatastoreOf(mine), {
      type: "filesystem",
      path: team,
      shared: true,
      format: 3,
    });
    assertEquals(await look(), null);

    // a command ends soon, and the serve that up starts waits for it
    const command = await plantV3WriterLease(team, { pid: Deno.ppid });
    assertEquals(await look(), null);
    await command.release();

    const here = { pid: Deno.ppid, role: "serve" } as const;
    const serve = await plantV3WriterLease(team, here);
    const found = {
      holder: `test@${Deno.hostname()}`,
      pid: Deno.ppid,
      onThisComputer: true,
      address: null,
    };
    assertEquals(await look(), found);
    await new HostedWorkspaceFileRepository(stateDir).save(
      HostedWorkspace.active("other").withFolder(other),
    );
    await new LocalServeMarkFileRepository(stateDir).save({
      name: "other",
      folder: other,
      installedService: false,
    });
    const report = (state: "backoff" | "ready") =>
      writeHostedWorkspaceStatus(stateDir, "other", {
        state,
        wanted: "active",
        restarts: 0,
        reason: null,
        updatedAt: new Date().toISOString(),
      });
    const pidFile = join(other, ".swamp", "serve.pid");
    await report("ready");
    await Deno.writeTextFile(pidFile, String(Deno.ppid));
    assertEquals(await look(), found, "no host runs it");
    await writeHostRecord(
      stateDir,
      HostRecord.starting({
        pid: Deno.pid,
        version: "1",
        capabilities: [],
        address: "http://127.0.0.1:8080",
        startedBy: "detached",
      }),
    );
    assertEquals(await look(), {
      ...found,
      address: "http://127.0.0.1:8080/w/other",
    });
    // it shares the datastore and waits for the serve that leads it
    await Deno.writeTextFile(pidFile, String(Deno.pid));
    assertEquals(await look(), found);
    await Deno.writeTextFile(pidFile, String(Deno.ppid));
    await report("backoff");
    assertEquals(await look(), found);
    await serve.release();
    assertEquals(await look(), null);

    const hostname = `other-${crypto.randomUUID()}`;
    await plantV3WriterLease(team, { ...here, hostname });
    assertEquals(await look(), {
      holder: `test@${hostname}`,
      pid: Deno.ppid,
      onThisComputer: false,
      address: null,
    });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
