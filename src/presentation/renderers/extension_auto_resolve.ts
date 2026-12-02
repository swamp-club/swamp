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

import type { OutputMode } from "../output/output.ts";
import type {
  FailedLocalSource,
  InstallLockHolder,
  LocalRecordInfo,
} from "../../domain/extensions/extension_auto_resolver.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import {
  gutterLine,
  STATUS_COLORS,
  writeContentLine,
} from "../output/console_writer.ts";
import {
  escapeControlCharacters as esc,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

const MAX_DESCRIPTION_WIDTH = 80;

/**
 * first non-blank line of the description, capped so the Installing line stays
 * a single status line
 */
function summarizeDescription(description: string | undefined): string {
  const firstLine = (description ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  // Cut on code points so a surrogate pair is never split.
  const chars = [...firstLine];
  if (chars.length <= MAX_DESCRIPTION_WIDTH) return firstLine;
  return chars.slice(0, MAX_DESCRIPTION_WIDTH - 1).join("").trimEnd() + "…";
}

export function renderAutoResolveSearching(
  type: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({ event: "auto_resolve", status: "searching", type }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Resolving",
        STATUS_COLORS.info,
        `${esc(type)} not found locally, searching registry...`,
      ),
    );
  }
}

export function renderAutoResolveInstalling(
  extension: string,
  version: string,
  description: string | undefined,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "installing",
        extension,
        version,
      }),
    );
  } else {
    // escaped before the cut; the outer pass catches the tabs the inner keeps
    const summary = esc(
      summarizeDescription(
        description === undefined
          ? undefined
          : escapeControlCharactersInText(description),
      ),
    );
    writeOutput(
      gutterLine(
        "Installing",
        STATUS_COLORS.info,
        `${esc(extension)}@${esc(version)}${summary ? ` (${summary})` : ""}`,
      ),
    );
  }
}

export function renderAutoResolveInstalled(
  extension: string,
  version: string,
  modelsRegistered: number,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "installed",
        extension,
        version,
        modelsRegistered,
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Installed",
        STATUS_COLORS.success,
        `${esc(extension)}@${
          esc(version)
        } (${modelsRegistered} behaviors registered)`,
      ),
    );
  }
}

export function renderAutoResolveNotFound(
  type: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        type,
        reason: "not_found",
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `auto-resolution failed for type ${
          esc(type)
        }: no extension publishes this type`,
      ),
    );
    writeContentLine(
      `Install manually with: swamp extension pull <extension-name>`,
    );
  }
}

export function renderAutoResolveAlreadyInstalled(
  extension: string,
  path: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        path,
        reason: "already_installed",
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `${esc(extension)} already installed at ${
          esc(path)
        } but failed to load`,
      ),
    );
    writeContentLine(
      "Local edits may be preventing it from registering — inspect the source and fix errors.",
    );
    writeContentLine(
      `To reset: swamp extension pull "${esc(extension)}" --force`,
    );
  }
}

export function renderAutoResolveInstalledWithoutType(
  extension: string,
  type: string,
  installedVersion: string | undefined,
  newerVersion: string | undefined,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        type,
        reason: "type_not_provided",
        installedVersion: installedVersion ?? null,
        newerVersion: newerVersion ?? null,
      }),
    );
  } else {
    const name = esc(extension);
    const installed = installedVersion
      ? `${name}@${esc(installedVersion)}`
      : name;
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `${installed} is installed but does not provide ${esc(type)}`,
      ),
    );
    if (newerVersion) {
      writeContentLine(
        `${name}@${
          esc(newerVersion)
        } is available and may provide it. To upgrade: swamp extension update ${name}`,
      );
    } else {
      writeContentLine(
        `Check the type name, or find the extension that provides it with: swamp extension search`,
      );
    }
  }
}

export function renderAutoResolveTruncated(
  extension: string,
  path: string,
  missing: string[],
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        path,
        reason: "truncated",
        missing,
      }),
    );
  } else {
    const shown = missing.map(esc);
    const list = shown.length > 5
      ? `${shown.slice(0, 5).join(", ")}, ... and ${shown.length - 5} more`
      : shown.join(", ");
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `${esc(extension)} at ${
          esc(path)
        } is incomplete — missing ${missing.length} file(s): ${list}`,
      ),
    );
    writeContentLine(
      `To re-fetch and repair: swamp extension pull ${esc(extension)} --force`,
    );
  }
}

export function renderAutoResolveLegacyInstallation(
  extension: string,
  paths: string[],
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        paths,
        reason: "legacy_on_disk",
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `${esc(extension)} has ${paths.length} legacy file(s) on disk`,
      ),
    );
    writeContentLine(
      `Auto-resolution will not migrate them. To migrate explicitly: swamp extension pull ${
        esc(extension)
      }`,
    );
  }
}

/** the exact form that works over files an auto-install left on disk */
export function sharePullCommand(extension: string, version: string): string {
  return version.length > 0
    ? `swamp extension pull ${extension}@${version} --force`
    : `swamp extension pull ${extension} --force`;
}

export function renderAutoResolveRecordedLocally(
  record: LocalRecordInfo,
  mode: OutputMode,
): void {
  const command = record.reason === "repo_trusted" && record.shareable
    ? sharePullCommand(record.name, record.version)
    : undefined;
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "recorded_locally",
        extension: record.name,
        version: record.version,
        reason: record.reason,
        ...(command === undefined ? {} : { command }),
      }),
    );
    return;
  }
  const subject = `${esc(record.name)}@${esc(record.version)}`;
  switch (record.reason) {
    case "already_pinned":
      writeContentLine(`${subject} is already pinned in the team's lockfile`);
      return;
    case "dependency":
      writeContentLine(
        `${subject} is recorded in this checkout only; it is shared with the extension that depends on it, at the version that pull resolves`,
      );
      return;
    case "login_trusted":
      writeContentLine(
        `${subject} is recorded in this checkout only: its collective is trusted through your login, not by the repository`,
      );
      return;
    case "repo_trusted":
      writeContentLine(
        command === undefined
          ? `${subject} is recorded in this checkout only`
          : `${subject} is recorded in this checkout only. To share it with the team: ${
            esc(command)
          }`,
      );
      return;
  }
}

export function renderAutoResolveUnrecorded(
  extension: string,
  version: string,
  paths: string[],
  shares: boolean,
  mode: OutputMode,
): void {
  const command = sharePullCommand(extension, version);
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        ...(version.length > 0 ? { version } : {}),
        reason: "unrecorded_on_disk",
        paths,
        command,
        shares,
      }),
    );
    return;
  }
  writeOutput(
    gutterLine(
      "Error",
      STATUS_COLORS.error,
      `${
        esc(extension)
      } has ${paths.length} file(s) on disk that no lockfile records`,
    ),
  );
  writeContentLine(
    shares
      ? `To replace them and share the extension with the team: ${esc(command)}`
      : `To replace them: ${esc(command)}`,
  );
}

export function renderAutoResolveCollectiveNotTrusted(
  collective: string,
  type: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        type,
        reason: "collective_not_trusted",
        collective,
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Warning",
        STATUS_COLORS.warn,
        `${esc(type)} is from collective "${
          esc(collective)
        }", which is not trusted`,
      ),
    );
    writeContentLine(
      `To allow: swamp extension trust add "${esc(collective)}"`,
    );
  }
}

export function renderAutoResolveLocalSourceFailed(
  type: string,
  failure: FailedLocalSource,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        type,
        reason: "local_source_failed",
        file: failure.file,
        error: failure.error,
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `${
          esc(type)
        } could not be loaded — a local source extension failed to index`,
      ),
    );
    writeContentLine(`File: ${esc(failure.file)}`);
    if (failure.error !== "") {
      for (const line of failure.error.trimEnd().split(/\r?\n/)) {
        writeContentLine(esc(line));
      }
    }
    writeContentLine(
      `Run: swamp doctor extensions — to diagnose and re-index`,
    );
  }
}

export function renderAutoResolveNetworkError(
  type: string,
  error: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        type,
        reason: "network_error",
        error,
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `auto-resolution failed for type ${esc(type)}: ${esc(error)}`,
      ),
    );
    writeContentLine(
      `Install manually with: swamp extension pull <extension-name>`,
    );
  }
}

export function installBusyMessage(
  extension: string,
  holder: InstallLockHolder | null,
  waitedMs: number,
): string {
  const who = holder
    ? `another swamp process (${holder.holder}, pid ${holder.pid})`
    : "another swamp process";
  return `${who} was still installing ${extension} after ${
    Math.round(waitedMs / 1000)
  }s; retry once it finishes`;
}

export function renderAutoResolveInstallBusy(
  type: string,
  extension: string,
  holder: InstallLockHolder | null,
  waitedMs: number,
  mode: OutputMode,
): void {
  const error = installBusyMessage(extension, holder, waitedMs);
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        type,
        extension,
        reason: "install_busy",
        holder: holder?.holder ?? null,
        hostname: holder?.hostname ?? null,
        pid: holder?.pid ?? null,
        waitedMs,
        error,
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Error",
        STATUS_COLORS.error,
        `auto-resolution failed for type ${esc(type)}: ${esc(error)}`,
      ),
    );
  }
}

export function renderAutoResolveNoStableVersion(
  extension: string,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({
        event: "auto_resolve",
        status: "failed",
        extension,
        reason: "no_stable_version",
      }),
    );
  } else {
    writeOutput(
      gutterLine(
        "Warning",
        STATUS_COLORS.warn,
        `${esc(extension)} has no stable version and cannot be auto-resolved`,
      ),
    );
    writeContentLine(
      `Install manually: swamp extension pull ${
        esc(extension)
      } --channel <rc|beta>`,
    );
  }
}
