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
import { Text } from "ink";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

// ASCII so it is one cell wide in every terminal
export const UNTRUSTED_GLYPH = "!";

export const UNTRUSTED_LEGEND = `${UNTRUSTED_GLYPH} untrusted workspace`;

const WORKSPACE_MAX_WIDTH = 16;

export function middleEllipsis(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${chars.slice(0, head).join("")}…${
    chars.slice(chars.length - (keep - head)).join("")
  }`;
}

export interface CrossWorkspaceRowOptions {
  readonly trustColumn?: boolean;
  readonly showWorkspace?: boolean;
}

export function crossWorkspaceRowOptions(
  results: ReadonlyArray<
    { readonly trusted: boolean; readonly workspace: { readonly name: string } }
  >,
): Required<CrossWorkspaceRowOptions> {
  return {
    trustColumn: results.some((r) => !r.trusted),
    // one workspace makes the column say nothing; the preview still names it
    showWorkspace: new Set(results.map((r) => r.workspace.name)).size > 1,
  };
}

export interface CrossWorkspaceRowProps extends CrossWorkspaceRowOptions {
  readonly name: string;
  readonly detail: string;
  readonly workspace: string;
  readonly trusted: boolean;
}

export function CrossWorkspaceRow(
  props: CrossWorkspaceRowProps,
): React.ReactElement {
  const { name, detail, workspace, trusted, trustColumn, showWorkspace } =
    props;
  // the trust cell precedes the name so no name can push it off or forge it
  const trustCell = !trusted
    ? <Text color="yellow">{`${UNTRUSTED_GLYPH} `}</Text>
    : trustColumn
    ? " ".repeat(UNTRUSTED_GLYPH.length + 1)
    : null;
  return (
    <Text>
      {trustCell}
      {`${esc(name)}  `}
      <Text dimColor>{`(${esc(detail)})`}</Text>
      {showWorkspace
        ? (
          <Text dimColor>
            {`  ${middleEllipsis(esc(workspace), WORKSPACE_MAX_WIDTH)}`}
          </Text>
        )
        : null}
    </Text>
  );
}
