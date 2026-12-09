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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { assertFalse } from "@std/assert/false";
import {
  encodeUtf16le,
  escapeXml,
  quoteWindowsArg,
  renderOnDemandTaskXml,
} from "./windows_task_xml.ts";

const task = {
  description: "Swamp serve daemon",
  userSid: "S-1-5-21-1-2-3-1000",
  command: "conhost.exe",
  arguments: [
    "--headless",
    "C:\\Program Files\\swamp\\swamp.exe",
    "daemon-supervisor",
    "C:\\Users\\R&D <team>\\AppData\\Local\\swamp\\daemons\\serve\\spec.json",
  ],
  workingDirectory:
    "C:\\Users\\R&D <team>\\AppData\\Local\\swamp\\daemons\\serve",
};

Deno.test("renderOnDemandTaskXml: runs as the user, in their session, without elevation", () => {
  const xml = renderOnDemandTaskXml(task);
  assertStringIncludes(xml, "<UserId>S-1-5-21-1-2-3-1000</UserId>");
  assertStringIncludes(xml, "<LogonType>InteractiveToken</LogonType>");
  assertStringIncludes(xml, "<RunLevel>LeastPrivilege</RunLevel>");
});

Deno.test("renderOnDemandTaskXml: has no trigger, which Windows refuses a user without admin rights", () => {
  const xml = renderOnDemandTaskXml(task);
  assertStringIncludes(xml, "<Triggers />");
  assertFalse(xml.includes("LogonTrigger"));
});

Deno.test("renderOnDemandTaskXml: lifts the 72-hour limit and the battery and idle stops", () => {
  const xml = renderOnDemandTaskXml(task);
  assertStringIncludes(xml, "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
  assertStringIncludes(
    xml,
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
  );
  assertStringIncludes(
    xml,
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
  );
  assertStringIncludes(xml, "<StopOnIdleEnd>false</StopOnIdleEnd>");
  assertStringIncludes(
    xml,
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
  );
});

Deno.test("renderOnDemandTaskXml: escapes every value, so a path with & or < cannot break the definition", () => {
  const xml = renderOnDemandTaskXml(task);
  assertFalse(xml.includes("R&D <team>"));
  assertStringIncludes(xml, "R&amp;D &lt;team&gt;");
  assertStringIncludes(
    xml,
    "<Arguments>--headless &quot;C:\\Program Files\\swamp\\swamp.exe&quot; daemon-supervisor",
  );
});

Deno.test("quoteWindowsArg: quotes only what needs it, and survives quotes and trailing backslashes", () => {
  assertEquals(quoteWindowsArg("serve"), "serve");
  assertEquals(quoteWindowsArg(""), '""');
  assertEquals(quoteWindowsArg("a b"), '"a b"');
  assertEquals(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
  assertEquals(
    quoteWindowsArg("C:\\dir with space\\"),
    '"C:\\dir with space\\\\"',
  );
  assertEquals(quoteWindowsArg('a\\"b'), '"a\\\\\\"b"');
});

Deno.test("escapeXml: escapes the five XML specials", () => {
  assertEquals(
    escapeXml(`<a href="x">&'</a>`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;",
  );
});

Deno.test("encodeUtf16le: writes a BOM, then little-endian code units", () => {
  assertEquals(
    [...encodeUtf16le("Aé")],
    [0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00],
  );
});
