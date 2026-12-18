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
import { assert, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type CreateStep,
  INVALID_NAME_MESSAGE,
  newCreateStep,
  type NewWorkspaceProblem,
} from "../../client/workspace_actions.ts";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog.tsx";

function render(
  step: CreateStep,
  problem: NewWorkspaceProblem = null,
  { hostAddress = "http://127.0.0.1:8080", authMode = "token" }: {
    hostAddress?: string | null;
    authMode?: string | null;
  } = {},
) {
  return renderToStaticMarkup(
    <NewWorkspaceDialog
      step={step}
      problem={problem}
      hostAddress={hostAddress}
      authMode={authMode}
      onEvent={() => {}}
      onClose={() => {}}
    />,
  );
}

const submit = (html: string) =>
  html.match(/<button type="submit"[^>]*>[^<]*<\/button>/)?.[0] ?? "";

Deno.test("NewWorkspaceDialog: Start it now is ticked by default, and Create waits for a name", () => {
  const html = render(newCreateStep());
  assertStringIncludes(html, "Start it now");
  assertStringIncludes(html, 'checked=""');
  assertStringIncludes(submit(html), "disabled");
  assert(
    !submit(render({ kind: "editing", name: "new-one", start: true })).includes(
      "disabled",
    ),
  );
});

Deno.test("NewWorkspaceDialog: a name the rule refuses says why and cannot be sent", () => {
  const html = render({ kind: "editing", name: "Bad", start: true }, "invalid");
  assertStringIncludes(html, INVALID_NAME_MESSAGE);
  assertStringIncludes(html, 'aria-invalid="true"');
  assertStringIncludes(submit(html), "disabled");
  assertStringIncludes(
    render({ kind: "editing", name: "edge-dns", start: true }, "taken"),
    "already on the host",
  );
});

Deno.test("NewWorkspaceDialog: a refused create shows the refusal beside the form", () => {
  const html = render({
    kind: "refused",
    name: "new-one",
    start: true,
    message: "You may not create new-one.",
  });
  assertStringIncludes(html, "You may not create new-one.");
  assert(!submit(html).includes("disabled"), "it can be sent again");
});

Deno.test("NewWorkspaceDialog: a created workspace whose start was refused says it was created", () => {
  const html = render({
    kind: "created-not-started",
    name: "new-one",
    message: "You may not resume new-one.",
  });
  assertStringIncludes(html, "was created, but could not be started");
  assertStringIncludes(html, "You may not resume new-one.");
  assert(submit(html) === "", "nothing more to send");
});

Deno.test("NewWorkspaceDialog: while creating or starting nothing can be sent or closed", () => {
  for (
    const step of [
      { kind: "creating", name: "new-one", start: true },
      { kind: "starting", name: "new-one" },
    ] as const
  ) {
    const html = render(step);
    assertStringIncludes(submit(html), "disabled");
    assertStringIncludes(html, "…");
  }
});

Deno.test("NewWorkspaceDialog: says what it creates, naming you first admin only where the host grants one", () => {
  const editing = { kind: "editing", name: "", start: true } as const;
  for (const authMode of ["token", "oauth"]) {
    assertStringIncludes(
      render(editing, null, { authMode }),
      "The host sets up an empty repo in the workspace location, with you as its first admin.",
    );
  }
  for (const authMode of ["none", null]) {
    const html = render(editing, null, { authMode });
    assertStringIncludes(
      html,
      "The host sets up an empty repo in the workspace location.",
    );
    assert(!html.includes("first admin"), String(authMode));
  }
});

Deno.test("NewWorkspaceDialog: a valid, unused name previews its address on the host", () => {
  const html = render({ kind: "editing", name: "billing", start: true });
  assertStringIncludes(
    html,
    'Address: <span class="mono">http://127.0.0.1:8080/w/billing</span>',
  );
  const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
  assert(describedBy !== undefined, "the name field points at the address");
  assertStringIncludes(html, `id="${describedBy}"`);
});

Deno.test("NewWorkspaceDialog: no address for an empty, refused or taken name, or an unknown host address", () => {
  const cases: Array<[string, string, NewWorkspaceProblem, string | null]> = [
    ["empty", "", null, "http://127.0.0.1:8080"],
    ["invalid", "Bad", "invalid", "http://127.0.0.1:8080"],
    ["taken", "edge-dns", "taken", "http://127.0.0.1:8080"],
    ["unknown address", "billing", null, null],
  ];
  for (const [label, name, problem, hostAddress] of cases) {
    const html = render({ kind: "editing", name, start: true }, problem, {
      hostAddress,
    });
    assert(!html.includes("Address:"), label);
  }
});

Deno.test("NewWorkspaceDialog: the submit reads Create workspace and is the primary button", () => {
  const button = submit(
    render({ kind: "editing", name: "billing", start: true }),
  );
  assertStringIncludes(button, ">Create workspace</button>");
  assertStringIncludes(button, 'class="btn-sm host-console-primary"');
});
