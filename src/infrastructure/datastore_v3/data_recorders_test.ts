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
import { ModelType } from "../../domain/models/model_type.ts";
import {
  markRefusedUnknown,
  REFUSED_CREATES_UNKNOWN_CODE,
  setRefusedDefinitions,
  startRefusedRead,
} from "../persistence/refused_definitions.ts";
import type { RecordersCaller } from "../../domain/data/data_lifecycle_service.ts";
import type { UserError } from "../../domain/errors.ts";
import { dataRecordersOf } from "./data_recorders.ts";

type Handle = Parameters<typeof dataRecordersOf>[0];

const ID = "3f0c2a52-0c86-4a0e-9b7e-2f1d6f3a9c11";
const TYPE = ModelType.create("test/recorders");

function recorders(
  setup: {
    writers: (string | null)[] | Error;
    /** this checkout's own name on serve; null when serve never gave one */
    member?: string | null;
    claimed?: boolean;
    repoDir?: string;
  },
  caller?: RecordersCaller,
) {
  const { writers, member, claimed = false, repoDir = "/none" } = setup;
  const handle = {
    repoDir,
    namespace: "",
    readModel: {
      writersOf: () =>
        writers instanceof Error
          ? Promise.reject(writers)
          : Promise.resolve(writers),
    },
    commitStore: { owner: () => claimed ? {} : undefined },
    ...(member === undefined ? {} : { serveUpstreamStore: {} }),
    ...(typeof member === "string" ? { servePrincipal: member } : {}),
  } as unknown as Handle;
  return dataRecordersOf(handle)(caller)(TYPE, ID);
}

Deno.test("data recorders: nobody is asked about where no team shares the datastore", async () => {
  assertEquals(await recorders({ writers: [""] }), undefined);
  assertEquals(await recorders({ writers: [null] }), undefined);
});

Deno.test("data recorders: without a team, only what a member recorded by name is left out (swamp-club#6652)", async () => {
  const leaveOut = "recorded_by_others";
  for (const caller of [undefined, {}, { throughServe: false }]) {
    const of = async (writers: (string | null)[] | Error) =>
      (await recorders({ writers }, caller))?.leaveOut;
    for (const writer of ["user:x", "worker:y", "nobody could parse this"]) {
      assertEquals(await of([writer]), leaveOut, writer);
      assertEquals(await of([null, "", writer]), leaveOut, writer);
    }
    for (const writer of ["@anonymous", "", null]) {
      assertEquals(await of([writer]), undefined, String(writer));
    }
    assertEquals(await of([]), undefined);
    assertEquals(await of(new Error("no")), leaveOut);
  }
});

Deno.test("data recorders: a named caller is a team of its own on an unclaimed datastore, through serve or in its checkout (swamp-club#6652)", async () => {
  const caller = { throughServe: true, principal: "user:x" };
  for (
    const of of [
      (writer: string | null) => recorders({ writers: [writer] }, caller),
      (writer: string | null) =>
        recorders({ writers: [writer], member: "user:x" }),
    ]
  ) {
    assertEquals((await of("user:x"))?.leaveOut, undefined);
    for (const writer of ["worker:y", "@anonymous", "", null, "odd"]) {
      assertEquals((await of(writer))?.leaveOut, "recorded_by_others");
    }
  }
});

Deno.test("data recorders: on a claimed datastore, serve's host and a caller without a name take only what serve recorded (swamp-club#6652)", async () => {
  const of = async (writer: string | null) =>
    (await recorders({ writers: [writer], claimed: true }, {}))?.leaveOut;
  assertEquals(await of(""), undefined);
  for (const writer of ["user:x", "worker:y", "@anonymous", null, "odd"]) {
    assertEquals(await of(writer), "recorded_by_others", String(writer));
  }
});

Deno.test("data recorders: while the refused list is unknown everything is left out (swamp-club#6652)", async () => {
  const repoDir = await Deno.makeTempDir();
  markRefusedUnknown(repoDir, "", startRefusedRead());
  try {
    for (const setup of [{}, { claimed: true }, { member: "user:bob" }]) {
      for (const writer of ["", "user:bob", null]) {
        const of = await recorders({ writers: [writer], repoDir, ...setup });
        assertEquals(of?.leaveOut, "recorded_by_others");
        assertEquals(
          (of?.refusal as UserError).code,
          REFUSED_CREATES_UNKNOWN_CODE,
        );
      }
    }
  } finally {
    setRefusedDefinitions(repoDir, "", {
      ids: new Set(),
      withoutData: new Set(),
    });
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("data recorders: a member takes only what it recorded itself", async () => {
  const of = (writers: (string | null)[]) =>
    recorders({ writers, member: "user:bob" });
  const leaveOut = "recorded_by_others" as const;
  assertEquals(await of(["user:bob"]), { recordedBy: ["user:bob"] });
  assertEquals(await of(["user:alice"]), {
    recordedBy: ["user:alice"],
    leaveOut,
  });
  assertEquals(await of(["user:bob", "user:alice"]), {
    recordedBy: ["user:alice", "user:bob"],
    leaveOut,
  });
  assertEquals(await of([""]), { recordedBy: ["serve"], leaveOut });
  assertEquals(await of([null]), { recordedBy: ["unknown"], leaveOut });
  assertEquals(await of([]), { recordedBy: ["unknown"], leaveOut });
});

Deno.test("data recorders: a member serve never named takes nothing", async () => {
  for (const writers of [["user:bob"], [""], [null], []]) {
    assertEquals(
      (await recorders({ writers, member: null }))?.leaveOut,
      "recorded_by_others",
    );
  }
});

Deno.test("data recorders: data whose writers cannot be read is someone else's", async () => {
  assertEquals(
    await recorders({ writers: new Error("no"), member: "user:bob" }),
    { recordedBy: ["unknown"], leaveOut: "recorded_by_others" },
  );
});

Deno.test("data recorders: serve answers a member by that member's name", async () => {
  const bob = { throughServe: true, principal: "user:bob" };
  assertEquals(await recorders({ writers: ["user:bob"] }, bob), {
    recordedBy: ["user:bob"],
  });
  for (const writer of ["", "user:alice"]) {
    assertEquals(
      (await recorders({ writers: [writer] }, bob))?.leaveOut,
      "recorded_by_others",
    );
  }
});

Deno.test("data recorders: on serve's host its own data is taken, a member's is not", async () => {
  assertEquals(await recorders({ writers: [""], claimed: true }), {
    recordedBy: ["serve"],
  });
  assertEquals(
    (await recorders({ writers: ["user:bob"], claimed: true }))?.leaveOut,
    "recorded_by_others",
  );
});

Deno.test("data recorders: refused work is left out even when it is the caller's own", async () => {
  const repoDir = await Deno.makeTempDir();
  setRefusedDefinitions(repoDir, "", {
    ids: new Set([ID]),
    withoutData: new Set(),
    stopped: new Map(),
  });
  try {
    for (const setup of [{}, { member: "user:bob" }]) {
      assertEquals(
        (await recorders({ writers: ["user:bob"], repoDir, ...setup }))
          ?.leaveOut,
        "refused_create",
      );
    }
  } finally {
    setRefusedDefinitions(repoDir, "", {
      ids: new Set(),
      withoutData: new Set(),
      stopped: new Map(),
    });
    await Deno.remove(repoDir, { recursive: true });
  }
});
