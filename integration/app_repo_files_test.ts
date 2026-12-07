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
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { handleFileRead } from "../src/serve/handlers/repo_file_handlers.ts";
import { FORWARDED_READS } from "../src/serve/local/local_actions.ts";
import {
  FOLLOWER_FORWARDED_REQUESTS,
  FOLLOWER_READ_REQUESTS,
} from "../src/serve/follower_requests.ts";
import { FILE_READS_IN_FLIGHT } from "../packages/app-sdk/repo_files.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const REPO_FILES_GRANT = grant({
  actions: ["read"],
  resource: { kind: "access", pattern: "swamp/repo-files" },
});

async function seed(repo: ServeRepo): Promise<void> {
  await Deno.mkdir(join(repo.repoDir, "theme"), { recursive: true });
  await Deno.writeTextFile(join(repo.repoDir, "theme", "a.css"), "body{}");
  await Deno.writeTextFile(join(repo.repoDir, ".env"), "SECRET=1");
}

function dataOf(frames: Frame[], type: string): Record<string, unknown> {
  const frame = frames.find((f) => f.type === type);
  return (frame?.payload as { data: Record<string, unknown> }).data;
}

const read = (path: string) => ({
  type: "file.read",
  id: crypto.randomUUID(),
  payload: { path },
});

Deno.test("file.read: a viewer with read on access:swamp/repo-files reads a repository file", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const frames = await sendRequest(
      createServeCtx(repo, [REPO_FILES_GRANT]),
      read("theme/a.css"),
    );
    assertEquals(errorFrame(frames), undefined);
    assertEquals(dataOf(frames, "file.read").content, "body{}");
  });
});

Deno.test("file.read and file.list: a viewer without the grant is refused, whatever else they hold", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo, [
      grant({ actions: ["read", "write", "run"] }),
    ]);
    for (
      const request of [
        read("theme/a.css"),
        {
          type: "file.list",
          id: crypto.randomUUID(),
          payload: { patterns: ["theme/**"] },
        },
      ]
    ) {
      const error = errorFrame(await sendRequest(ctx, request));
      assertEquals(error?.error?.code, "unauthorized");
      assertStringIncludes(
        error?.error?.message ?? "",
        "access:swamp/repo-files",
      );
    }
  });
});

Deno.test("file.read: the local dashboard (auth none) reads, and the exclusions still hold", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo);
    assertEquals(
      dataOf(await sendRequest(ctx, read("theme/a.css"), null), "file.read")
        .content,
      "body{}",
    );
    for (const path of [".env", ".swamp.yaml/../.git/config", ".swamp/x"]) {
      const error = errorFrame(await sendRequest(ctx, read(path), null));
      assertEquals(error?.error?.code, "file_refused", path);
    }
  });
});

Deno.test("file.list: lists matches of the patterns sent, never an excluded file", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const frames = await sendRequest(
      createServeCtx(repo, [REPO_FILES_GRANT]),
      {
        type: "file.list",
        id: crypto.randomUUID(),
        payload: { patterns: ["**"] },
      },
    );
    const files = (dataOf(frames, "file.list").files as { path: string }[])
      .map((f) => f.path);
    assertEquals(files.includes("theme/a.css"), true);
    assertEquals(
      files.some((p) => p === ".env" || p.startsWith(".swamp/")),
      false,
    );
  });
});

Deno.test("file.read: a connection gets at most FILE_READS_IN_FLIGHT reads at once", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo);
    const sent: string[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send: (data: string) => sent.push(data),
      close() {},
    } as unknown as WebSocket;
    // each call takes its slot before its first await, so all start together
    const reads = Array.from(
      { length: FILE_READS_IN_FLIGHT + 1 },
      (_, i) =>
        handleFileRead(socket, ctx, `r${i}`, new AbortController(), CALLER, {
          path: "theme/a.css",
        }),
    );
    await Promise.all(reads);
    const frames = sent.map((raw) => JSON.parse(raw) as Frame);
    assertEquals(
      frames.filter((f) => f.error?.code === "too_many_requests").length,
      1,
    );
    assertEquals(
      frames.filter((f) => f.type === "file.read").length,
      FILE_READS_IN_FLIGHT,
    );
    // the slots are given back
    await handleFileRead(socket, ctx, "after", new AbortController(), CALLER, {
      path: "theme/a.css",
    });
    assertEquals(
      (JSON.parse(sent[sent.length - 1]) as Frame).type,
      "file.read",
    );
  });
});

Deno.test("file requests: a follower forwards them to the leader, and the local dashboard forwards them to its child", () => {
  for (const type of ["file.read", "file.list"]) {
    assertEquals(FOLLOWER_FORWARDED_REQUESTS.has(type), true, type);
    assertEquals(FOLLOWER_READ_REQUESTS.has(type), false, type);
    assertEquals(FORWARDED_READS.has(type), true, type);
  }
});
