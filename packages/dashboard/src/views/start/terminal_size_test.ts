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
  readSizeFrame,
  type TerminalSize,
  TerminalSizer,
} from "./terminal_size.ts";

const WIDE = { cols: 140, rows: 40 };
const NARROW = { cols: 90, rows: 30 };

function page(fit: TerminalSize | undefined) {
  const asked: TerminalSize[] = [];
  const drawn: TerminalSize[] = [];
  const box = { fit };
  const sizer = new TerminalSizer({
    fits: () => box.fit,
    ask: (size) => asked.push(size),
    draw: (size) => drawn.push(size),
  });
  return { asked, drawn, box, sizer };
}

Deno.test("readSizeFrame: reads a size and refuses anything else", () => {
  assertEquals(readSizeFrame({ type: "size", ...NARROW }), NARROW);
  for (
    const frame of [
      null,
      "size",
      { type: "replayed" },
      { type: "size" },
      { type: "size", cols: "90", rows: 30 },
      { type: "size", cols: 90.5, rows: 30 },
      { type: "size", cols: 90, rows: 0 },
    ]
  ) {
    assertEquals(readSizeFrame(frame), null, JSON.stringify(frame));
  }
});

Deno.test("TerminalSizer: draws only at the size it is told, never the one it asks for", () => {
  const { asked, drawn, sizer } = page(NARROW);
  sizer.connected();
  assertEquals(asked, [NARROW]);
  assertEquals(drawn, []);
  sizer.told(WIDE);
  assertEquals(drawn, [WIDE]);
});

Deno.test("TerminalSizer: asks on connect even when it is already told the size that fits", () => {
  const { asked, sizer } = page(NARROW);
  sizer.told(NARROW);
  sizer.connected();
  assertEquals(asked, [NARROW]);
});

Deno.test("TerminalSizer: a box event with the same fit does not take the size back from another page", () => {
  const { asked, box, sizer } = page(NARROW);
  sizer.connected();
  sizer.told(WIDE);
  sizer.boxChanged();
  assertEquals(asked, [NARROW]);
  box.fit = { cols: 80, rows: 30 };
  sizer.boxChanged();
  assertEquals(asked, [NARROW, { cols: 80, rows: 30 }]);
});

Deno.test("TerminalSizer: focus takes the size back, and asks for nothing when it already has it", () => {
  const { asked, sizer } = page(NARROW);
  sizer.connected();
  sizer.told(NARROW);
  sizer.focused();
  assertEquals(asked, [NARROW]);
  sizer.told(WIDE);
  sizer.focused();
  assertEquals(asked, [NARROW, NARROW]);
});

Deno.test("TerminalSizer: a hidden box asks for nothing until it is shown", () => {
  for (
    const hidden of [undefined, { cols: NaN, rows: NaN }, { cols: 2, rows: 1 }]
  ) {
    const { asked, box, sizer } = page(hidden);
    sizer.connected();
    sizer.focused();
    assertEquals(asked, []);
    box.fit = NARROW;
    sizer.boxChanged();
    assertEquals(asked, [NARROW]);
  }
});
