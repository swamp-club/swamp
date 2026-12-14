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
import {
  backTarget,
  cameInApp,
  savedScrollTop,
  withoutScroll,
} from "./back_target.ts";

const dataItem = {
  kind: "data" as const,
  modelName: "gh",
  dataName: "report-swamp-method-summary",
  version: 305,
};

Deno.test("backTarget: an item opened in-app steps back through history", () => {
  assertEquals(backTarget(dataItem, true), {
    history: true,
    label: "Back",
    parent: { kind: "model", modelName: "gh" },
  });
});

Deno.test("backTarget: an item visited directly names the behavior it goes to", () => {
  assertEquals(backTarget(dataItem, false), {
    history: false,
    label: "Go to gh",
    parent: { kind: "model", modelName: "gh" },
  });
});

Deno.test("backTarget: a run report visited directly goes to its run", () => {
  const target = backTarget({
    kind: "runReport",
    workflowName: "repro",
    runId: "636b5333",
    reportName: "@swamp/workflow-summary",
  }, false);
  assertEquals(target.label, "Go to run");
  assertEquals(target.parent, {
    kind: "run",
    workflowName: "repro",
    runId: "636b5333",
  });
});

Deno.test("backTarget: a page with no parent never steps back through history", () => {
  assertEquals(
    backTarget({ kind: "workflow", workflowName: "repro" }, true).history,
    false,
  );
});

Deno.test("backTarget: a behavior page opened in-app, such as from a run step, steps back through history", () => {
  assertEquals(backTarget({ kind: "model", modelName: "gh" }, true), {
    history: true,
    label: "Back",
    parent: null,
  });
});

Deno.test("backTarget: a behavior page visited directly goes to the Behaviors list", () => {
  assertEquals(
    backTarget({ kind: "model", modelName: "gh" }, false),
    { history: false, label: "Back", parent: null },
  );
});

Deno.test("cameInApp: only the marker an in-app push writes counts", () => {
  assertEquals(cameInApp({ inApp: true }), true);
  assertEquals(cameInApp({ inApp: true, runDrawer: true }), true);
  assertEquals(cameInApp(null), false);
  assertEquals(cameInApp({ runDrawer: true }), false);
  assertEquals(cameInApp({ inApp: "true" }), false);
});

Deno.test("savedScrollTop: reads the scroll a page kept when the reader left it", () => {
  assertEquals(savedScrollTop({ inApp: true, scrollTop: 840 }), 840);
  assertEquals(savedScrollTop({ inApp: true }), null);
  assertEquals(savedScrollTop(null), null);
  assertEquals(savedScrollTop({ scrollTop: "840" }), null);
  assertEquals(savedScrollTop({ scrollTop: Number.NaN }), null);
});

Deno.test("withoutScroll: drops only the saved scroll, keeping the in-app marker", () => {
  assertEquals(withoutScroll({ inApp: true, scrollTop: 840 }), {
    inApp: true,
  });
  assertEquals(withoutScroll(null), {});
});
