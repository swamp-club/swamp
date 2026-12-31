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

import { bold, dim, green, red } from "@std/fmt/colors";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";
import type {
  EffectiveSetting,
  ProfileView,
} from "../../libswamp/profile/profiles.ts";
import { maxOf } from "../../domain/array_extrema.ts";
import type { OutputMode } from "../output/output.ts";

function settingLines(view: ProfileView): string[] {
  return Object.entries(view.settings).map(([key, value]) =>
    `  ${dim(`${key}:`)} ${esc(String(value))}`
  );
}

function heading(view: ProfileView): string {
  return `${bold(esc(view.name))}${view.active ? green(" (active)") : ""}`;
}

export function renderProfiles(
  mode: OutputMode,
  profiles: readonly ProfileView[],
): void {
  if (mode === "json") {
    console.log(JSON.stringify({ profiles }, null, 2));
    return;
  }
  if (profiles.length === 0) {
    writeOutput(
      "No profiles. Add one with: swamp profile set <name> --server <url>",
    );
    return;
  }
  for (const view of profiles) {
    const about = view.problem !== undefined
      ? red(esc(view.problem))
      : [view.settings.server, view.settings.description]
        .filter((part) => part !== undefined).map(esc).join(dim(" — "));
    writeOutput(about === "" ? heading(view) : `${heading(view)}  ${about}`);
  }
}

export function renderProfile(mode: OutputMode, view: ProfileView): void {
  if (mode === "json") {
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  writeOutput(heading(view));
  if (view.problem !== undefined) writeOutput(`  ${red(esc(view.problem))}`);
  for (const line of settingLines(view)) writeOutput(line);
  if (view.unknownKeys.length > 0) {
    writeOutput(
      `  ${dim("ignored, not known to this swamp:")} ${
        esc(view.unknownKeys.join(", "))
      }`,
    );
  }
}

export function renderProfileSaved(
  mode: OutputMode,
  view: ProfileView,
  path: string,
): void {
  if (mode === "json") {
    console.log(JSON.stringify({ ...view, path }, null, 2));
    return;
  }
  writeOutput(`${green("✓")} Profile ${bold(esc(view.name))} saved`);
  for (const line of settingLines(view)) writeOutput(line);
  writeOutput(dim(
    view.settings.explicitOnly === true
      ? `Use it with: swamp --profile ${esc(view.name)} <command>`
      : `Use it with: export SWAMP_PROFILE=${esc(view.name)}`,
  ));
}

export function renderProfileRemoved(mode: OutputMode, name: string): void {
  if (mode === "json") {
    console.log(JSON.stringify({ name, removed: true }, null, 2));
    return;
  }
  writeOutput(`${green("✓")} Profile ${bold(esc(name))} removed`);
}

export function renderEffectiveSettings(
  mode: OutputMode,
  profile: string | undefined,
  settings: readonly EffectiveSetting[],
): void {
  if (mode === "json") {
    console.log(
      JSON.stringify({ profile: profile ?? null, settings }, null, 2),
    );
    return;
  }
  writeOutput(
    profile === undefined
      ? "No profile is selected"
      : `Profile ${bold(esc(profile))}`,
  );
  const width = maxOf(settings.map(({ key }) => key.length)) ?? 0;
  for (const { key, value, source, variable } of settings) {
    writeOutput(
      `  ${dim(key.padEnd(width))}  ${esc(value ?? "(not shown)")}  ${
        dim(`from ${variable ?? source}`)
      }`,
    );
  }
}
