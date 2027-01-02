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

import { fromFileUrl } from "@std/path";

const gates = fromFileUrl(import.meta.resolve("./gates.ts"));
const names = [
  ...(await Deno.readTextFile(gates)).matchAll(/^Deno\.test\("(.+?)",/gm),
].map(([, name]) => name);

const check = await new Deno.Command(Deno.execPath(), {
  args: ["check", gates],
}).output();
if (!check.success) {
  console.error(new TextDecoder().decode(check.stderr));
  Deno.exit(1);
}

// Each group has scratch repos of its own, so they can all run at once.
const passed = await Promise.all(names.map(async (name) => {
  const start = performance.now();
  const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["test", "-A", "--no-check", "--filter", name, gates],
    env: { NO_COLOR: "1" },
  }).output();
  const text = new TextDecoder().decode(stdout);
  // A filter that matches nothing also succeeds.
  const ok = success && / 1 passed /.test(text);
  const seconds = Math.round((performance.now() - start) / 1000);
  console.log(`${ok ? "ok    " : "FAILED"} ${name} (${seconds}s)`);
  if (!ok) console.log(text + new TextDecoder().decode(stderr));
  return ok;
}));
console.log(
  `${passed.filter(Boolean).length} of ${names.length} groups passed`,
);
if (passed.includes(false)) Deno.exit(1);
