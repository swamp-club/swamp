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
import { ProcessRuntime } from "../../infrastructure/runtime/process_runtime.ts";
import {
  countTransition,
  onTransitionRecorded,
  type RecordedTransition,
  transitionCount,
} from "./lifecycle_runs.ts";

Deno.test("onTransitionRecorded: hears each transition this process counts until it unsubscribes", () => {
  new ProcessRuntime(crypto.randomUUID()).run(() => {
    const heard: RecordedTransition[] = [];
    const stop = onTransitionRecorded((t) => heard.push(t));
    countTransition("@test/a", "id-1");
    stop();
    countTransition("@test/a", "id-1");
    assertEquals(heard, [{ type: "@test/a", modelId: "id-1" }]);
    assertEquals(transitionCount("@test/a", "id-1"), 2);
  });
});

Deno.test("onTransitionRecorded: a listener that throws neither stops the count nor the other listeners", () => {
  new ProcessRuntime(crypto.randomUUID()).run(() => {
    const heard: string[] = [];
    onTransitionRecorded(() => {
      throw new Error("listener failed");
    });
    onTransitionRecorded((t) => heard.push(t.modelId));
    countTransition("@test/a", "id-2");
    assertEquals(heard, ["id-2"]);
    assertEquals(transitionCount("@test/a", "id-2"), 1);
  });
});

Deno.test("onTransitionRecorded: another process runtime hears nothing", () => {
  const heard: string[] = [];
  new ProcessRuntime(crypto.randomUUID()).run(() =>
    onTransitionRecorded((t) => heard.push(t.modelId))
  );
  new ProcessRuntime(crypto.randomUUID()).run(() =>
    countTransition("@test/a", "id-3")
  );
  assertEquals(heard, []);
});
