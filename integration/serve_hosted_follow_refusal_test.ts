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
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  hostedFollowRefusal,
  serializeServeLeader,
  SERVE_LEADER_KEY,
  unreachableServeLeader,
} from "../src/domain/datastore_v3/serve_leader.ts";
import { UserError } from "../src/domain/errors.ts";
import { V3_WRITER_BUSY_CODE } from "../src/domain/datastore_v3/writer_lease.ts";
import { v3WriterLeaseHolder } from "../src/infrastructure/datastore_v3/v3_writer_lock.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { exitCodeForError } from "../src/presentation/output/error_output.ts";

async function withDatastore(
  fn: (path: string, refusal: () => Promise<string | undefined>) => Promise<
    void
  >,
): Promise<void> {
  const path = await Deno.makeTempDir({ prefix: "swamp-hosted-follow-" });
  const store = new FileSystemControlPlaneStore(path);
  try {
    await fn(path, async () => {
      const other = await unreachableServeLeader({
        lease: () => v3WriterLeaseHolder(path),
        leader: () => store.get(SERVE_LEADER_KEY),
      });
      return other === undefined ? undefined : hostedFollowRefusal(other);
    });
  } finally {
    await Deno.remove(path, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function leaderRecord(fence: number, address?: string): Uint8Array {
  return serializeServeLeader({
    instanceId: crypto.randomUUID(),
    fence,
    since: new Date().toISOString(),
    ...(address === undefined ? {} : { address }),
  });
}

Deno.test("hosted follow refusal: a workspace beside a live local serve is refused until that serve releases the lease", async () => {
  await withDatastore(async (path, refusal) => {
    assertEquals(await refusal(), undefined);
    const other = await plantV3WriterLease(path, {
      pid: Deno.ppid,
      role: "serve",
    });
    // the other serve may not have recorded itself yet
    assertStringIncludes(await refusal() ?? "", `pid ${Deno.ppid}`);
    await new FileSystemControlPlaneStore(path).put(
      SERVE_LEADER_KEY,
      leaderRecord(other.fence),
    );
    assertStringIncludes(await refusal() ?? "", "Stop that serve");
    await other.release();
    assertEquals(await refusal(), undefined);
  });
});

Deno.test("hosted follow refusal: a serve that advertises an address is followed, and one this process cannot see is refused without it", async () => {
  await withDatastore(async (path, refusal) => {
    const team = await plantV3WriterLease(path, {
      pid: Deno.ppid,
      role: "serve",
    });
    await new FileSystemControlPlaneStore(path).put(
      SERVE_LEADER_KEY,
      leaderRecord(team.fence, "http://127.0.0.1:9090"),
    );
    assertEquals(await refusal(), undefined);
  });
  await withDatastore(async (path, refusal) => {
    await plantV3WriterLease(path, {
      pid: Deno.ppid,
      hostname: `other-${crypto.randomUUID()}`,
      role: "serve",
    });
    assertStringIncludes(await refusal() ?? "", "Stop that serve");
  });
});

Deno.test("hosted follow refusal: serve raises it with a code that exits 75, which a host retries", () => {
  assertEquals(
    exitCodeForError(new UserError("refused", V3_WRITER_BUSY_CODE)),
    75,
  );
});
