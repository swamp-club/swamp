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
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import type { HttpCaller } from "./http_caller_auth.ts";
import {
  JOIN_TEMPLATES_BYTES_ENV,
  JoinTemplates,
  joinTemplatesBytes,
} from "./join_templates.ts";
import type { JoinSnapshotRequest } from "./join_snapshot_source.ts";

Deno.test("joinTemplatesBytes: off unless set, a set budget taken, and a bad one leaves templates off", () => {
  assertEquals(
    withMockedEnv(
      { [JOIN_TEMPLATES_BYTES_ENV]: undefined },
      joinTemplatesBytes,
    ),
    0,
  );
  assertEquals(
    withMockedEnv({ [JOIN_TEMPLATES_BYTES_ENV]: "  " }, joinTemplatesBytes),
    0,
  );
  assertEquals(
    withMockedEnv(
      { [JOIN_TEMPLATES_BYTES_ENV]: "8589934592" },
      joinTemplatesBytes,
    ),
    8589934592,
  );
  assertEquals(
    withMockedEnv({ [JOIN_TEMPLATES_BYTES_ENV]: "lots" }, joinTemplatesBytes),
    0,
  );
});

Deno.test("JoinTemplates: a serve with no budget set builds none and offers none, so members take the classic join", async () => {
  const templates = withMockedEnv(
    { [JOIN_TEMPLATES_BYTES_ENV]: undefined },
    () =>
      new JoinTemplates({
        root: "/nonexistent/join-templates",
        namespace: "",
        serverUrl: "http://join-template.invalid",
        diskBytes: joinTemplatesBytes(),
        builds: () => true,
        answerAs: () => {
          throw new Error("a serve with templates off answers no build");
        },
        compactionPoint: () => Promise.resolve(0),
      }),
  );
  assertEquals(templates.enabled, false);
  await templates.start();
  const request = {
    caller: { principal: "user:carol" } as HttpCaller,
    answerer: { answer: () => Promise.reject(new Error("never asked")) },
    features: [],
    compactionPoint: 0,
  } as JoinSnapshotRequest;
  assertEquals(await templates.manifestFor(request), undefined);
  assertEquals(
    await templates.holdPart(request, "0123456789abcdef", "files"),
    undefined,
  );
  templates.askFor(request.caller);
  assertEquals(templates.requested, 0);
  await templates.stop();
  assertEquals(templates.built, 0);
});
