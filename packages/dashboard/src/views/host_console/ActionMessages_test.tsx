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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionMessage } from "../../client/workspace_progress.ts";
import { ActionMessages } from "./ActionMessages.tsx";

function render(
  messages: readonly ActionMessage[],
  selected: string | null = null,
): string {
  return renderToStaticMarkup(
    <ActionMessages
      messages={messages}
      selected={selected}
      onDismiss={() => {}}
      onSelect={() => {}}
    />,
  );
}

const DONE: ActionMessage = {
  name: "homelab",
  tone: "done",
  text: "suspended",
};
const FAILED: ActionMessage = {
  name: "ml-sandbox",
  tone: "problem",
  text: "failed again",
};

Deno.test("ActionMessages: the live region is there before any message, and announces only what is added", () => {
  const html = render([]);
  assertStringIncludes(html, 'role="status"');
  assertStringIncludes(html, 'aria-live="polite"');
  assertStringIncludes(html, 'aria-atomic="false"');
});

Deno.test("ActionMessages: each message names its workspace and can be dismissed; a problem links to its details", () => {
  const html = render([DONE, FAILED]);
  const text = html.replace(/<[^>]*>/g, "");
  assertStringIncludes(text, "homelab suspended.");
  assertStringIncludes(text, "ml-sandbox failed again.");
  assertStringIncludes(html, "Dismiss the message about homelab");
  assertEquals(html.match(/<a /g)?.length, 1);
  assertStringIncludes(html, "/workspaces/ml-sandbox");
});

Deno.test("ActionMessages: no link to details that are already open", () => {
  assert(!render([FAILED], "ml-sandbox").includes("<a "));
});
