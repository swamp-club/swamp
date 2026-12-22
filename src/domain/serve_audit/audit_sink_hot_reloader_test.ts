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
import { assertEquals, assertRejects } from "@std/assert";
import { AuditSinkHotReloader } from "./audit_sink_hot_reloader.ts";
import type { AuditSink } from "./audit_sink.ts";

function mockSink(
  name: string,
  log: string[],
  opts?: { flushError?: Error; closeError?: Error },
): AuditSink {
  return {
    name,
    durable: false,
    write: () => Promise.resolve(),
    flush: () => {
      log.push(`flush ${name}`);
      return opts?.flushError
        ? Promise.reject(opts.flushError)
        : Promise.resolve();
    },
    close: () => {
      log.push(`close ${name}`);
      return opts?.closeError
        ? Promise.reject(opts.closeError)
        : Promise.resolve();
    },
  };
}

function mockHost(log: string[]) {
  return {
    flush: () => {
      log.push("flush emitter");
      return Promise.resolve();
    },
    replaceSinks: (sinks: AuditSink[]) => {
      log.push(`swap ${sinks.map((sink) => sink.name).join(",")}`);
    },
  };
}

Deno.test("AuditSinkHotReloader: flushes the emitter and swaps before closing the old sinks", async () => {
  const log: string[] = [];
  const reloader = new AuditSinkHotReloader(
    mockHost(log),
    [mockSink("wal", log)],
    [mockSink("old-1", log), mockSink("old-2", log)],
  );

  const count = await reloader.reload(() => {
    log.push("build");
    return Promise.resolve([mockSink("new", log)]);
  });

  assertEquals(count, 2);
  assertEquals(log, [
    "build",
    "flush emitter",
    "swap wal,new",
    "flush old-1",
    "close old-1",
    "flush old-2",
    "close old-2",
  ]);
});

Deno.test("AuditSinkHotReloader: a failed build throws and touches no running sink", async () => {
  const log: string[] = [];
  const reloader = new AuditSinkHotReloader(
    mockHost(log),
    [],
    [mockSink("old", log)],
  );

  await assertRejects(
    () => reloader.reload(() => Promise.reject(new Error("config invalid"))),
    Error,
    "config invalid",
  );
  assertEquals(log, []);

  await reloader.reload(() => Promise.resolve([]));
  assertEquals(log, ["flush emitter", "swap ", "flush old", "close old"]);
});

Deno.test("AuditSinkHotReloader: a sink failing to flush or close does not stop the others closing", async () => {
  const log: string[] = [];
  const reloader = new AuditSinkHotReloader(mockHost(log), [], [
    mockSink("bad", log, {
      flushError: new Error("flush boom"),
      closeError: new Error("close boom"),
    }),
    mockSink("good", log),
  ]);

  assertEquals(await reloader.reload(() => Promise.resolve([])), 0);
  assertEquals(log.slice(2), [
    "flush bad",
    "close bad",
    "flush good",
    "close good",
  ]);
});

Deno.test("AuditSinkHotReloader: a second reload closes the first reload's sinks", async () => {
  const log: string[] = [];
  const reloader = new AuditSinkHotReloader(mockHost(log), [], []);
  await reloader.reload(() => Promise.resolve([mockSink("first", log)]));
  log.length = 0;

  await reloader.reload(() => Promise.resolve([mockSink("second", log)]));

  assertEquals(log, [
    "flush emitter",
    "swap second",
    "flush first",
    "close first",
  ]);
});
