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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { UserError } from "../domain/errors.ts";
import { requireReachableRemote } from "./remote_datastore_reach.ts";

Deno.test("requireReachableRemote: a file and a missing file are both an answer, asked under the namespace", async () => {
  for (const answer of [new Uint8Array([1]), null]) {
    for (
      const [namespace, expected] of [
        [undefined, "config/upstream_extensions.json"],
        ["", "config/upstream_extensions.json"],
        ["team", "team/config/upstream_extensions.json"],
      ] as const
    ) {
      const asked: string[] = [];
      assertEquals(
        await requireReachableRemote({
          fetchContent: (path) => {
            asked.push(path);
            return Promise.resolve(answer);
          },
        }, namespace),
        "reached",
      );
      assertEquals(asked, [expected]);
    }
  }
});

Deno.test("requireReachableRemote: a remote that rejects or throws is not reachable", async () => {
  for (
    const fetchContent of [
      () => Promise.reject(new Error("no route")),
      () => {
        throw new Error("no route");
      },
    ]
  ) {
    const error = await assertRejects(
      () => requireReachableRemote({ fetchContent }, undefined),
      UserError,
    );
    assertEquals(error.code, "datastore_unreachable");
    assertStringIncludes(error.message, "no route");
  }
});

Deno.test("requireReachableRemote: one that never answers and ignores its signal is given up on", async () => {
  let aborted = false;
  const error = await assertRejects(
    () =>
      requireReachableRemote(
        {
          fetchContent: (_path, options) => {
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            return new Promise(() => {});
          },
        },
        undefined,
        1,
      ),
    UserError,
  );
  assertEquals(error.code, "datastore_unreachable");
  assertEquals(aborted, true);
});

Deno.test("requireReachableRemote: a provider with no way to read one file cannot be asked", async () => {
  assertEquals(await requireReachableRemote({}, undefined), "cannot_be_asked");
  assertEquals(
    await requireReachableRemote(undefined, undefined),
    "cannot_be_asked",
  );
});
