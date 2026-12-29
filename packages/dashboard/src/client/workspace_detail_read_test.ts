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
import type { ConsoleWorkspaceDetail } from "./host_console_workspaces.ts";
import { RequestError } from "./stream.ts";
import { startDetailReader } from "./workspace_detail_read.ts";

const at = (name: string, observedAt: string | null, changedAt = "c1") => ({
  name,
  observedAt,
  changedAt,
});

function harness() {
  const reads: { name: string; reply: PromiseWithResolvers<unknown> }[] = [];
  const shown: (string | null)[] = [];
  const reader = startDetailReader({
    read: (name) => {
      const reply = Promise.withResolvers<unknown>();
      reads.push({ name, reply });
      return reply.promise;
    },
    onDetail: (detail: ConsoleWorkspaceDetail | null) =>
      shown.push(detail === null ? null : `${detail.name} ${detail.folder}`),
  });
  const settle = async (act: () => void) => {
    act();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return {
    reads,
    shown,
    reader,
    answer: (i: number, folder: string) =>
      settle(() =>
        reads[i].reply.resolve({ data: { name: reads[i].name, folder } })
      ),
    fail: (i: number, error: Error) =>
      settle(() => reads[i].reply.reject(error)),
  };
}

Deno.test("startDetailReader: reads on a choice and again when the list says the workspace changed", async () => {
  const h = harness();
  h.reader.show(null);
  assertEquals(h.reads.length, 0);
  h.reader.show(at("edge", "o1"));
  await h.answer(0, "a");
  h.reader.show(at("edge", "o1"));
  assertEquals(h.reads.length, 1, "nothing changed");
  h.reader.show(at("edge", "o2"));
  await h.answer(1, "b");
  h.reader.show(at("edge", "o2", "c2"));
  await h.answer(2, "c");
  assertEquals(h.shown, [null, "edge a", "edge b", "edge c"]);
  h.reader.show(null);
  assertEquals(h.shown.at(-1), null);
});

Deno.test("startDetailReader: a reply to an earlier read, or for an earlier choice, is dropped", async () => {
  const h = harness();
  h.reader.show(at("edge", "o1"));
  h.reader.show(at("edge", "o2"));
  await h.answer(1, "new");
  await h.answer(0, "old");
  assertEquals(h.shown, [null, "edge new"]);
  h.reader.show(at("edge", "o3"));
  h.reader.show(at("cost", "o1"));
  await h.answer(2, "late");
  await h.answer(3, "own");
  assertEquals(h.shown, [null, "edge new", null, "cost own"]);
  h.reader.show(at("cost", "o2"));
  h.reader.stop();
  await h.answer(4, "stopped");
  assertEquals(h.shown.at(-1), "cost own");
});

Deno.test("startDetailReader: a refused read is not sent again until another workspace is chosen", async () => {
  const h = harness();
  h.reader.show(at("edge", "o1"));
  await h.answer(0, "a");
  h.reader.show(at("edge", "o2"));
  await h.fail(1, new RequestError("Denied", "unauthorized"));
  assertEquals(h.shown.at(-1), null, "what the grant showed goes with it");
  h.reader.show(at("edge", "o3"));
  assertEquals(h.reads.length, 2);
  h.reader.show(at("cost", "o1"));
  h.reader.show(at("edge", "o3"));
  assertEquals(h.reads.length, 4);
});

Deno.test("startDetailReader: any other failure keeps what is shown and is tried on the next list read", async () => {
  const h = harness();
  h.reader.show(at("edge", "o1"));
  await h.answer(0, "a");
  h.reader.show(at("edge", "o2"));
  await h.fail(1, new Error("socket closed"));
  assertEquals(h.shown.at(-1), "edge a");
  h.reader.show(at("edge", "o2"));
  await h.answer(2, "b");
  assertEquals(h.shown.at(-1), "edge b");
});
