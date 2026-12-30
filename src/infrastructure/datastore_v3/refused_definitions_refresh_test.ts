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

import { configure, reset } from "@logtape/logtape";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import type { RefusedCreate } from "../../domain/datastore_v3/refused_create.ts";
import {
  REFUSED_CREATES_UNKNOWN_CODE,
  refusedDefinitionsOf,
  runRefusalOf,
  setRefusedDefinitions,
} from "../persistence/refused_definitions.ts";
import {
  refreshRefusedDefinitions,
  resendThenRefresh,
} from "./refused_definitions_refresh.ts";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** a store of this checkout's own copies, counting what is asked of each */
async function refresh(
  refused: readonly RefusedCreate[],
  landed: readonly string[] = [],
) {
  const repoDir = await Deno.makeTempDir();
  const asked = { outbox: 0, log: 0 };
  let forgotten: readonly string[] = [];
  try {
    await refreshRefusedDefinitions(
      {
        repoDir,
        namespace: "",
        commitStore: {
          head: (_: string, partition: unknown) => {
            asked.log++;
            return Promise.resolve({
              seq: landed.includes(String(partition)) ? 1 : 0,
            });
          },
        },
        outbox: {
          refusedCreates: () => {
            asked.outbox++;
            return Promise.resolve(refused);
          },
          forgetRefusedCreates: (_: string, ids: readonly string[]) => {
            forgotten = ids;
            return Promise.resolve();
          },
        },
      } as unknown as Parameters<typeof refreshRefusedDefinitions>[0],
    );
    return { asked, forgotten, set: refusedDefinitionsOf(repoDir, "") };
  } finally {
    setRefusedDefinitions(repoDir, "", {
      ids: new Set(),
      withoutData: new Set(),
      stopped: new Map(),
    });
    await Deno.remove(repoDir, { recursive: true });
  }
}

const refusal = (
  n: number,
  kind: RefusedCreate["kind"] = "refused",
): RefusedCreate => ({
  namespace: "",
  id: id(n),
  kind,
  type: "test/refused",
  name: `job-${n}`,
});

Deno.test("refused definitions: with nothing refused, the log is not asked and nothing is kept (swamp-club#6615)", async () => {
  const { asked, set } = await refresh([]);
  assertEquals(asked, { outbox: 1, log: 0 });
  assertEquals(set, undefined);
});

Deno.test("refused definitions: each refusal costs two lookups in this checkout's copy of the log (swamp-club#6615)", async () => {
  const many = Array.from({ length: 1_000 }, (_, n) => refusal(n));
  const { asked, set } = await refresh(many);
  assertEquals(asked, { outbox: 1, log: 2_000 });
  assertEquals([set?.ids.size, set?.withoutData.size], [1_000, 1_000]);
});

Deno.test("refused definitions: one that landed is forgotten, one with data is hidden only as a definition (swamp-club#6615)", async () => {
  const { forgotten, set } = await refresh(
    [refusal(1), refusal(2), refusal(3), refusal(4, "stopped")],
    [`definition--${id(1)}`, `model--test%2Frefused--${id(2)}`],
  );
  assertEquals(forgotten, [id(1)]);
  assertEquals([...set!.ids], [id(2), id(3)]);
  assertEquals([...set!.withoutData], [id(3)]);
  assertEquals([...set!.stopped!.keys()], [id(4)]);
});

type Handle = Parameters<typeof refreshRefusedDefinitions>[0];

/** a checkout whose outbox and log answer as each refresh is told */
async function withStore(
  body: (
    store: {
      repoDir: string;
      refresh: (
        creates: Promise<readonly RefusedCreate[]>,
        options?: {
          reader?: boolean;
          namespace?: string;
          head?: () => Promise<{ seq: number }>;
          forget?: () => Promise<void>;
        },
      ) => Promise<void>;
      refusal: (n: number, namespace?: string) => string | undefined;
    },
  ) => Promise<void>,
) {
  const repoDir = await Deno.makeTempDir();
  try {
    await body({
      repoDir,
      refresh: (creates, { reader, namespace = "", head, forget } = {}) =>
        refreshRefusedDefinitions({
          repoDir,
          namespace,
          commitStore: { head: head ?? (() => Promise.resolve({ seq: 0 })) },
          outbox: {
            refusedCreates: () => creates,
            forgetRefusedCreates: forget ?? (() => Promise.resolve()),
          },
        } as unknown as Handle, { reader }),
      refusal: (n, namespace = "") =>
        (runRefusalOf(repoDir, namespace, id(n)) as UserError | undefined)
          ?.code,
    });
  } finally {
    for (const namespace of ["", "a", "b"]) {
      setRefusedDefinitions(repoDir, namespace, {
        ids: new Set(),
        withoutData: new Set(),
      });
    }
    await Deno.remove(repoDir, { recursive: true });
  }
}

const damaged = () => Promise.reject(new Error("file is not a database"));

Deno.test("refused definitions: a reader goes on without an outbox it cannot read, and nothing may be recorded until a read succeeds (swamp-club#6652)", async () => {
  await withStore(async ({ repoDir, refresh, refusal: refusedFor }) => {
    await refresh(Promise.resolve([refusal(1)]));
    assertEquals(refusedFor(2), undefined);
    await refresh(damaged(), { reader: true });
    assertEquals([...refusedDefinitionsOf(repoDir, "")!.ids], [id(1)]);
    assertEquals(refusedFor(2), REFUSED_CREATES_UNKNOWN_CODE);
    await refresh(Promise.resolve([]));
    assertEquals(refusedDefinitionsOf(repoDir, ""), undefined);
    assertEquals(refusedFor(2), undefined);
  });
});

Deno.test("refused definitions: a writer stops on any failure, a reader on a newer outbox or a log it cannot read, and all leave the list unknown (swamp-club#6652)", async () => {
  const newer = new UserError("upgrade swamp", "newer");
  const head = () => Promise.reject(new Error("log"));
  for (
    const [creates, options, message] of [
      [() => damaged(), {}, "not a database"],
      [() => Promise.reject(newer), { reader: true }, "upgrade swamp"],
      [() => Promise.resolve([refusal(1)]), { reader: true, head }, "log"],
    ] as const
  ) {
    await withStore(async ({ refresh, refusal: refusedFor }) => {
      await assertRejects(() => refresh(creates(), options), Error, message);
      assertEquals(refusedFor(2), REFUSED_CREATES_UNKNOWN_CODE);
    });
  }
});

Deno.test("refused definitions: only the newest read is published, in its own namespace, whether the older one succeeds or fails (swamp-club#6652)", async () => {
  await withStore(async ({ repoDir, refresh, refusal: refusedFor }) => {
    const older = Promise.withResolvers<readonly RefusedCreate[]>();
    const failing = Promise.withResolvers<readonly RefusedCreate[]>();
    const elsewhere = Promise.withResolvers<readonly RefusedCreate[]>();
    const late = [
      refresh(older.promise, { namespace: "a" }),
      refresh(failing.promise, { namespace: "a", reader: true }),
      refresh(elsewhere.promise, { namespace: "b" }),
    ];
    await refresh(Promise.resolve([refusal(1)]), { namespace: "a" });
    older.resolve([refusal(2)]);
    failing.reject(new Error("late"));
    elsewhere.resolve([refusal(3)]);
    await Promise.all(late);
    assertEquals([...refusedDefinitionsOf(repoDir, "a")!.ids], [id(1)]);
    assertEquals(refusedFor(9, "a"), undefined);
    assertEquals([...refusedDefinitionsOf(repoDir, "b")!.ids], [id(3)]);
  });
});

Deno.test("refused definitions: a landed create that cannot be forgotten stops nothing (swamp-club#6652)", async () => {
  await withStore(async ({ repoDir, refresh }) => {
    let asked = false;
    await refresh(Promise.resolve([refusal(1)]), {
      head: () => Promise.resolve({ seq: 1 }),
      forget: () => {
        asked = true;
        return Promise.reject(new Error("locked"));
      },
    });
    assert(asked);
    assertEquals(refusedDefinitionsOf(repoDir, ""), undefined);
  });
});

Deno.test("refused definitions: when the read after a resend fails, writes are refused until a later read succeeds, and then allowed (swamp-club#6652)", async () => {
  for (const resendFails of [false, true]) {
    await withStore(async ({ repoDir, refresh, refusal: refusedFor }) => {
      const resend = () =>
        resendFails
          ? Promise.reject(new Error("cut short"))
          : Promise.resolve();
      const done = resendThenRefresh(
        {
          repoDir,
          namespace: "",
          outbox: { refusedCreates: damaged },
        } as unknown as Handle,
        resend,
      );
      if (resendFails) await assertRejects(() => done, Error, "cut short");
      else await done;
      assertEquals(refusedFor(2), REFUSED_CREATES_UNKNOWN_CODE);
      await refresh(Promise.resolve([]));
      assertEquals(refusedFor(2), undefined);
    });
  }
});

Deno.test("refused definitions: a reader is warned once while the outbox stays unreadable, without a stack trace (swamp-club#6652)", async () => {
  const warned: string[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: ({ message }) => {
        warned.push(message.map(String).join(""));
      },
    },
    loggers: [
      { category: ["datastore"], sinks: ["kept"], lowestLevel: "warning" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  try {
    await withStore(async ({ refresh }) => {
      await refresh(damaged(), { reader: true });
      await refresh(damaged(), { reader: true });
    });
  } finally {
    await reset();
  }
  assertEquals(warned.length, 1);
  assert(warned[0].endsWith("until this is fixed: file is not a database"));
});
