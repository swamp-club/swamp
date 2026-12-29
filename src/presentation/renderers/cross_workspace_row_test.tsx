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

// deno-lint-ignore verbatim-module-syntax
import React from "react";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { render } from "ink-testing-library";
import { computePickerLayout } from "./components/picker_layout.ts";
import { ResultsList } from "./components/results_list.tsx";
import {
  CrossWorkspaceRow,
  crossWorkspaceRowOptions,
  type CrossWorkspaceRowProps,
  middleEllipsis,
} from "./cross_workspace_row.tsx";

function frameOf(element: React.ReactElement): string {
  const instance = render(element);
  try {
    return stripAnsiCode(instance.lastFrame() ?? "");
  } finally {
    instance.unmount();
  }
}

function row(overrides: Partial<CrossWorkspaceRowProps> = {}): string {
  return frameOf(
    <CrossWorkspaceRow
      name="deploy"
      detail="command/shell"
      workspace="infra"
      trusted
      showWorkspace
      {...overrides}
    />,
  );
}

Deno.test("middleEllipsis: leaves text at or under the limit alone", () => {
  assertEquals(middleEllipsis("abcdefghijklmnop", 16), "abcdefghijklmnop");
  assertEquals(middleEllipsis("short", 16), "short");
});

Deno.test("middleEllipsis: keeps both ends of longer text within the limit", () => {
  const out = middleEllipsis("platform-infrastructure-staging-east", 16);
  assertEquals(out, "platform…ng-east");
  assertEquals(Array.from(out).length, 16);
});

Deno.test("middleEllipsis: counts multi-code-unit characters as one", () => {
  const out = middleEllipsis("🐸".repeat(20), 16);
  assertEquals(Array.from(out).length, 16);
  assertEquals(out.includes("�"), false);
});

Deno.test("CrossWorkspaceRow: leads with the name, then the detail, then the workspace", () => {
  assertEquals(row(), "deploy  (command/shell)  infra");
});

Deno.test("CrossWorkspaceRow: shortens a long workspace in the middle", () => {
  assertEquals(
    row({ workspace: "platform-infrastructure-staging-east" }),
    "deploy  (command/shell)  platform…ng-east",
  );
});

Deno.test("CrossWorkspaceRow: leaves the workspace out when asked", () => {
  assertEquals(row({ showWorkspace: false }), "deploy  (command/shell)");
});

Deno.test("CrossWorkspaceRow: marks an untrusted row with the glyph, and aligns trusted rows when the column is shown", () => {
  assertEquals(
    row({ trusted: false, trustColumn: true }),
    "! deploy  (command/shell)  infra",
  );
  assertEquals(
    row({ trustColumn: true }),
    "  deploy  (command/shell)  infra",
  );
  assertEquals(row({ trusted: false }), "! deploy  (command/shell)  infra");
});

Deno.test("CrossWorkspaceRow: the glyph survives with colour stripped and a name cannot displace it", () => {
  for (const name of ["   deploy", "! deploy", "\r\x1b[2Kdeploy"]) {
    const frame = row({ name, trusted: false });
    assertEquals(frame.startsWith("! "), true, JSON.stringify(frame));
  }
});

Deno.test("CrossWorkspaceRow: escapes control characters in every field", () => {
  const bad = "\x1b]0;pwned\x07\x1b[2J\r";
  const frame = row({
    name: `na${bad}me`,
    detail: `ty${bad}pe`,
    workspace: `ws${bad}`,
  });
  assertEquals(frame.includes("\x1b"), false, JSON.stringify(frame));
  assertEquals(frame.includes("\x07"), false, JSON.stringify(frame));
  assertEquals(frame.includes("\r"), false, JSON.stringify(frame));
});

Deno.test("crossWorkspaceRowOptions: shows the workspace only for results from more than one", () => {
  const ws = (name: string, trusted = true) => ({
    trusted,
    workspace: { name },
  });
  assertEquals(crossWorkspaceRowOptions([ws("a"), ws("a")]), {
    trustColumn: false,
    showWorkspace: false,
  });
  assertEquals(crossWorkspaceRowOptions([ws("a"), ws("b", false)]), {
    trustColumn: true,
    showWorkspace: true,
  });
});

Deno.test("CrossWorkspaceRow: every name is visible in a 120-column picker with a long untrusted workspace", () => {
  const workspace = "platform-infrastructure-staging-east";
  const names = ["deploy-api", "rotate-keys", "cli-runner"];
  const { resultsWidth } = computePickerLayout(120, 30);
  const instance = render(
    <ResultsList
      visibleItems={names}
      selectedIndex={0}
      scrollMetrics={{
        hasMoreAbove: false,
        hasMoreBelow: false,
        moreAboveCount: 0,
        moreBelowCount: 0,
      }}
      renderLine={(name) => (
        <CrossWorkspaceRow
          name={name}
          detail="command/shell"
          workspace={workspace}
          trusted={false}
          trustColumn
          showWorkspace
        />
      )}
      width={resultsWidth}
    />,
  );
  try {
    const lines = stripAnsiCode(instance.lastFrame() ?? "").split("\n");
    assertEquals(lines.length, names.length);
    names.forEach((name, i) => assertStringIncludes(lines[i], `! ${name}`));
  } finally {
    instance.unmount();
  }
});
