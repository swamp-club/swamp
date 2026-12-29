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
  type MisnamedRenameMarker,
  renameDamageOf,
  renameRepairCommands,
  type StrayRenameMarker,
} from "./rename_damage.ts";

const OWNER = { modelType: "@test/spec", modelId: "m-1", modelName: "spec" };
const MARKER: MisnamedRenameMarker = {
  ...OWNER,
  storedUnder: "old",
  version: 4,
  metadataName: "now",
  renamedTo: "copy",
};
const STRAY: StrayRenameMarker = {
  ...OWNER,
  name: "now",
  version: 4,
  renamedTo: "copy",
  hides: true,
};

Deno.test("renameDamageOf: joins a marker with the stray version it caused, whatever the case of the behavior's id", () => {
  assertEquals(
    renameDamageOf([MARKER], [{ ...STRAY, modelId: "M-1" }]),
    [{
      ...OWNER,
      version: 4,
      oldName: "old",
      currentName: "now",
      copyName: "copy",
      stray: true,
      hidden: true,
    }],
  );
});

Deno.test("renameDamageOf: a marker and a stray version of other names or numbers stay apart", () => {
  for (
    const stray of [
      { ...STRAY, name: "else" },
      { ...STRAY, version: 5 },
      { ...STRAY, modelId: "m-2" },
    ]
  ) {
    const damage = renameDamageOf([MARKER], [stray]);
    assertEquals(damage.map((d) => [d.oldName, d.stray]), [
      ["old", false],
      [undefined, true],
    ]);
  }
});

Deno.test("renameRepairCommands: deletes the marker, then the stray version, each only where it exists, by the behavior's id", () => {
  const both = renameDamageOf([MARKER], [STRAY])[0];
  assertEquals(renameRepairCommands(both), [
    "swamp data delete m-1 old --version 4",
    "swamp data delete m-1 now --version 4",
  ]);
  assertEquals(renameRepairCommands(renameDamageOf([MARKER], [])[0]), [
    "swamp data delete m-1 old --version 4",
  ]);
  assertEquals(renameRepairCommands(renameDamageOf([], [STRAY])[0]), [
    "swamp data delete m-1 now --version 4",
  ]);
});

Deno.test("renameRepairCommands: quotes names for a shell", () => {
  const [damage] = renameDamageOf([{ ...MARKER, storedUnder: "a b;c" }], []);
  assertEquals(renameRepairCommands(damage), [
    "swamp data delete m-1 'a b;c' --version 4",
  ]);
});
