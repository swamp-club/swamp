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
import { frameClipboard, type FrameClipboardDeps } from "./host_clipboard.ts";

function fake(overrides: Partial<FrameClipboardDeps> & {
  active?: "frame" | "elsewhere";
} = {}) {
  let focused = 0;
  const frame = { focus: () => focused++ };
  let active: unknown = overrides.active === "elsewhere" ? {} : frame;
  const copies: string[] = [];
  const deps: FrameClipboardDeps = {
    frame: () => frame,
    activeElement: () => active,
    userActivation: () => ({ isActive: true }),
    copy: (text) => {
      copies.push(text);
      return Promise.resolve(true);
    },
    ...overrides,
  };
  return {
    clipboard: frameClipboard(deps),
    frame,
    copies,
    focusCount: () => focused,
    moveFocus: (to: unknown) => (active = to),
  };
}

Deno.test("frameClipboard: a person acted when the frame has focus and the page is activated", () => {
  assertEquals(fake().clipboard.personActed(), true);
});

Deno.test("frameClipboard: activation from a click elsewhere on the dashboard does not count", () => {
  assertEquals(fake({ active: "elsewhere" }).clipboard.personActed(), false);
});

Deno.test("frameClipboard: focus without a recent click or key press does not count", () => {
  assertEquals(
    fake({ userActivation: () => ({ isActive: false }) }).clipboard
      .personActed(),
    false,
  );
});

Deno.test("frameClipboard: without the activation API, focus decides and the browser gates the write", () => {
  assertEquals(
    fake({ userActivation: () => undefined }).clipboard.personActed(),
    true,
  );
});

Deno.test("frameClipboard: a frame that is gone never counts", () => {
  assertEquals(fake({ frame: () => null }).clipboard.personActed(), false);
});

Deno.test("frameClipboard: write copies and leaves focus alone when the frame kept it", async () => {
  const { clipboard, copies, focusCount } = fake();
  assertEquals(await clipboard.write("ref"), true);
  assertEquals(copies, ["ref"]);
  assertEquals(focusCount(), 0);
});

Deno.test("frameClipboard: write hands focus back to the frame after the fallback took it", async () => {
  const state = fake();
  const deps = {
    frame: () => state.frame,
    activeElement: () => textarea,
    userActivation: () => ({ isActive: true }),
    copy: () => Promise.resolve(false),
  };
  const textarea = {};
  let focused = 0;
  state.frame.focus = () => focused++;
  assertEquals(await frameClipboard(deps).write("x"), false);
  assertEquals(focused, 1);
});
