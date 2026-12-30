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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { ServerTokenCreateData } from "../../libswamp/access/token_create.ts";
import type { ServerTokenListData } from "../../libswamp/access/token_list.ts";
import type { ServerTokenRevealData } from "../../libswamp/access/token_reveal.ts";
import type { ServerTokenRevokeData } from "../../libswamp/access/token_revoke.ts";
import type { ServerTokenRotateData } from "../../libswamp/access/token_rotate.ts";
import type { OutputMode } from "./output.ts";

const checkmark = "✓";

function tableLines(
  headers: string[],
  rawRows: string[][],
  colorCell?: (columnIndex: number, value: string) => string,
): string[] {
  const rows = rawRows.map((row) => row.map(escapeControlCharacters));
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => row[i].length))
  );
  const lines: string[] = [
    dim(headers.map((header, i) => header.padEnd(widths[i])).join("  ")),
  ];
  for (const row of rows) {
    lines.push(
      row
        .map((cell, i) => {
          const padded = cell.padEnd(widths[i]);
          return colorCell ? colorCell(i, padded) : padded;
        })
        .join("  ")
        .trimEnd(),
    );
  }
  return lines;
}

function colorTokenState(state: string): string {
  const trimmed = state.trim();
  switch (trimmed) {
    case "active":
      return state.replace(trimmed, green(trimmed));
    case "expired":
    case "revoked":
      return state.replace(trimmed, red(trimmed));
    default:
      return state;
  }
}

export function renderServerTokenCreate(
  data: ServerTokenCreateData,
  mode: OutputMode,
  commandTarget = "",
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const lines = [
    `${bold(cyan("Token:"))} ${bold(escapeControlCharacters(data.name))}`,
    `${bold(cyan("Principal:"))} ${escapeControlCharacters(data.principalId)}`,
    `${bold(cyan("Expires:"))} ${escapeControlCharacters(data.expiresAt)}`,
    `${bold(cyan("Vault:"))} ${
      escapeControlCharacters(data.vaultRef.vaultName)
    } ${dim(`(key ${escapeControlCharacters(data.vaultRef.secretKey)})`)}`,
    "",
    `Retrieve the token with: ${
      bold(
        `swamp access token reveal ${
          escapeControlCharacters(data.name)
        }${commandTarget} --yes`,
      )
    }`,
  ];
  writeOutput(lines.join("\n"));
}

export function renderServerTokenList(
  data: ServerTokenListData,
  mode: OutputMode,
  commandTarget = "",
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data.tokens, null, 2));
    return;
  }
  if (data.tokens.length === 0) {
    writeOutput(
      [
        "No server tokens found.",
        dim(
          "Mint one with: swamp access token mint <name> --principal user:<id>",
        ),
      ].join("\n"),
    );
    return;
  }
  // an older serve sends neither a resolution nor an id
  const unreachable = data.tokens.filter((token) =>
    token.resolution === "shadowed" || token.resolution === "orphaned"
  );
  const names = new Set(data.tokens.map((token) => token.name));
  const showIds = unreachable.length > 0 || names.size < data.tokens.length;
  const rows = data.tokens.map((token) => [
    token.name,
    token.effectiveState,
    token.principalId,
    token.expiresAt,
    token.lastUsedAt ?? "-",
    ...(showIds ? [token.resolution ?? "-", token.definitionId ?? "-"] : []),
  ]);
  const lines = tableLines(
    [
      "NAME",
      "STATE",
      "PRINCIPAL",
      "EXPIRES",
      "LAST USED",
      ...(showIds ? ["LOGIN", "ID"] : []),
    ],
    rows,
    (column, value) => (column === 1 ? colorTokenState(value) : value),
  );
  const explained = new Set(
    unreachable.filter((token) => token.effectiveState === "active")
      .map((token) => token.resolution),
  );
  if (explained.has("shadowed")) {
    lines.push(
      "",
      dim(
        "shadowed: another definition has the name, so no one can log in with " +
          `this token. Revoke it with: swamp access token revoke <id>${commandTarget}`,
      ),
    );
  }
  if (explained.has("orphaned")) {
    lines.push(
      "",
      dim(
        "orphaned: the token has no definition, so no one can log in with it " +
          "and it cannot be revoked. A running serve deletes it once it has expired.",
      ),
    );
  }
  writeOutput(lines.join("\n"));
}

/** the name alone does not say which of several tokens was revoked */
function shadowedTokenLines(data: ServerTokenRevokeData): string[] {
  if (data.resolution !== "shadowed") return [];
  return [
    `${bold(cyan("ID:"))} ${escapeControlCharacters(data.definitionId)}`,
    dim("Login with this name reaches another definition, which is unchanged."),
  ];
}

export function renderServerTokenRevoke(
  data: ServerTokenRevokeData,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (data.alreadyRevoked) {
    writeOutput([
      `Token ${bold(escapeControlCharacters(data.name))} was already revoked.`,
      ...shadowedTokenLines(data),
    ].join("\n"));
    return;
  }
  const lines = [
    `${green(checkmark)} Token ${
      bold(escapeControlCharacters(data.name))
    } revoked.`,
  ];
  if (data.revokedAt) {
    lines.push(
      `${bold(cyan("Revoked at:"))} ${escapeControlCharacters(data.revokedAt)}`,
    );
  }
  writeOutput([...lines, ...shadowedTokenLines(data)].join("\n"));
}

export function renderServerTokenRotate(
  data: ServerTokenRotateData,
  mode: OutputMode,
  commandTarget = "",
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const lines = [
    `${green(checkmark)} Token ${
      bold(escapeControlCharacters(data.name))
    } rotated.`,
    `${bold(cyan("Principal:"))} ${escapeControlCharacters(data.principalId)}`,
    `${bold(cyan("Expires:"))} ${escapeControlCharacters(data.expiresAt)}`,
    `${bold(cyan("Vault:"))} ${
      escapeControlCharacters(data.vaultRef.vaultName)
    } ${dim(`(key ${escapeControlCharacters(data.vaultRef.secretKey)})`)}`,
    "",
    `Retrieve the new token with: ${
      bold(
        `swamp access token reveal ${
          escapeControlCharacters(data.name)
        }${commandTarget} --yes`,
      )
    }`,
  ];
  writeOutput(lines.join("\n"));
}

export function renderServerTokenReveal(
  data: ServerTokenRevealData,
  mode: OutputMode,
): void {
  if (mode === "json") {
    // Secret goes directly to stdout — never through the logger.
    console.log(
      JSON.stringify(
        { name: data.name, token: data.token, expired: data.expired },
        null,
        2,
      ),
    );
    return;
  }
  writeOutput(
    `${bold(cyan("Token:"))} ${bold(escapeControlCharacters(data.name))}`,
  );
  if (data.expired) {
    writeOutput(yellow("Warning: this token has expired."));
  }
  // Secret goes directly to stdout — never through the logger.
  console.log(`\n  ${bold(escapeControlCharacters(data.token))}\n`);
  writeOutput(
    yellow("Store this token securely — do not share it in logs or messages."),
  );
}
