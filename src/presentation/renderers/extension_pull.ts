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

import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  ExtensionPullEvent,
  InstallResult,
  MissingDependency,
  PullResult,
  UnoptedPrereleaseNotice,
} from "../../libswamp/extensions/pull.ts";
import type { ExtensionReplacement } from "../../domain/extensions/extension_replacement.ts";
import {
  replacementSummary,
  unoptedPrereleaseWarning,
} from "./extension_pull_prompts.ts";
import { pinsUnknownWarning } from "./extension_update.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import {
  escapeLogTemplate,
  getSwampLogger,
} from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { UserError } from "../../domain/errors.ts";

// these lines carry registry versions, channels and pinning parents
function asLogMessage(line: string): string {
  return escapeLogTemplate(escapeControlCharacters(line));
}

export interface ExtensionPullRenderer extends Renderer<ExtensionPullEvent> {
  /**
   * Lists conflicting paths. `skillDirs` is the subset of `conflicts`
   * that are existing skill dirs, which are written into rather than
   * replaced.
   */
  renderConflicts(
    conflicts: string[],
    skillDirs?: string[],
    replacement?: ExtensionReplacement,
  ): void;
  /**
   * States what an install going ahead replaces. JSON mode prints nothing:
   * the install result carries the same facts.
   */
  renderReplacement(replacement: ExtensionReplacement): void;
  renderUnoptedPrerelease(notice: UnoptedPrereleaseNotice): void;
}

function replacementFields(r: ExtensionReplacement) {
  return {
    name: r.name,
    current: r.current,
    incoming: r.incoming,
    change: r.change,
    channelChanged: r.channelChanged,
  };
}

function renderInstallResultLog(result: InstallResult): void {
  const logger = getSwampLogger(["extension", "pull"]);

  logger.info`Pulling ${result.name}@${result.version}`;
  if (result.description) {
    logger.info`Description: ${result.description}`;
  }

  if (result.integrityStatus === "verified") {
    logger.info`Identity verified: ${result.name}@${result.version}`;
  } else {
    logger
      .warn`No checksum available: ${result.name}@${result.version} (legacy extension)`;
  }

  if (result.repository) {
    logger.info`Repository: ${result.repository}`;
  }

  if (result.platforms.length > 0) {
    logger.warn`Platform hint: this extension declares support for ${
      result.platforms.join(", ")
    }`;
  }

  if (result.binaries.length > 0) {
    logger
      .warn`This extension includes executable binaries — inspect before use:`;
    for (const b of result.binaries) {
      logger.warn`  ${b}`;
    }
  }

  if (result.safetyWarnings.length > 0) {
    logger.warn`Safety warnings:`;
    for (const w of result.safetyWarnings) {
      logger.warn`  ${w.file}: ${w.message}`;
    }
  }

  if (result.missingSourceFiles.length > 0) {
    logger
      .warn`Extension has incomplete source files (${
      String(result.missingSourceFiles.length)
    } missing). The pre-built bundle will be used.`;
    logger
      .warn`To fix, ask the extension author to re-publish with swamp 20260316 or later.`;
    for (const f of result.missingSourceFiles) {
      logger.warn`  missing: ${f}`;
    }
  }

  if (result.dependencies.length > 0) {
    logger.info``;
    logger
      .info`Dependencies: ${result.dependencies.join(", ")}`;
    logger
      .info`  This extension invokes behaviors from the above extensions via context.runModel()`;
  }

  if (result.extendsTypes && result.extendsTypes.length > 0) {
    logger
      .warn`This extension adds methods to types it does not define:`;
    for (const ext of result.extendsTypes) {
      const methods = ext.methods.join(", ");
      logger.warn`  ${ext.type}: ${methods}`;
    }
  }

  logger.info`Pulled ${result.name}@${result.version}`;
  logger.info`Extracted ${result.extractedFiles.length} files:`;
  for (const f of result.extractedFiles) {
    logger.info`  ${f}`;
  }

  if (result.hasSkills) {
    const fileCount = String(result.skillFiles.length);
    logger
      .warn`This extension includes AI agent skills (${fileCount} files).`;
    logger
      .warn`Skills are loaded into your AI agent's context and may contain executable scripts.`;
    logger.warn`Review ALL skill files before use:`;
    for (const f of result.skillFiles) {
      logger.warn`  ${f}`;
    }
    if (result.hasSkillScripts) {
      logger
        .warn`This extension includes EXECUTABLE SCRIPTS in skills.`;
      logger
        .warn`These scripts can be run by your AI agent. Review them carefully.`;
    }
  }

  for (const depResult of result.dependencyResults) {
    logger.info`Pulling dependency ${depResult.name}@${depResult.version}`;
    renderInstallResultLog(depResult);
  }
}

function renderMissingDependenciesLog(
  pulled: string,
  missing: readonly MissingDependency[],
): void {
  const logger = getSwampLogger(["extension", "pull"]);
  const names = missing.map((d) => d.name).join(", ");
  if (missing.length === 1) {
    logger
      .warn`1 dependency of ${pulled} is in the lockfile but not fully on disk: ${names}. Run 'swamp extension install' to restore it.`;
    return;
  }
  logger
    .warn`${missing.length} dependencies of ${pulled} are in the lockfile but not fully on disk: ${names}. Run 'swamp extension install' to restore them.`;
}

function renderInstallResultJson(result: InstallResult): void {
  console.log(JSON.stringify(
    {
      name: result.name,
      version: result.version,
      description: result.description,
      channel: result.channel,
      publishedChannel: result.publishedChannel ?? null,
      previous: result.previous ?? null,
      change: result.change,
      channelChanged: result.channelChanged,
    },
    null,
    2,
  ));

  console.log(JSON.stringify(
    {
      integrity: result.integrityStatus,
      name: result.name,
      version: result.version,
    },
    null,
    2,
  ));

  if (result.repository) {
    console.log(JSON.stringify({ repository: result.repository }, null, 2));
  }

  if (result.platforms.length > 0) {
    console.log(JSON.stringify({ platforms: result.platforms }, null, 2));
  }

  if (result.binaries.length > 0) {
    console.log(JSON.stringify({ binaries: result.binaries }, null, 2));
  }

  if (result.safetyWarnings.length > 0) {
    console.log(JSON.stringify({ warnings: result.safetyWarnings }, null, 2));
  }

  if (result.missingSourceFiles.length > 0) {
    console.log(
      JSON.stringify(
        { missingSourceFiles: result.missingSourceFiles },
        null,
        2,
      ),
    );
  }

  if (result.dependencies.length > 0) {
    console.log(
      JSON.stringify({ dependencies: result.dependencies }, null, 2),
    );
  }

  if (result.extendsTypes && result.extendsTypes.length > 0) {
    console.log(JSON.stringify({ extendsTypes: result.extendsTypes }, null, 2));
  }

  if (result.hasSkills) {
    console.log(JSON.stringify(
      {
        skillWarning: {
          message:
            "Extension includes AI agent skills that will be loaded into agent context. Review for prompt injection.",
          hasScripts: result.hasSkillScripts,
          skillFiles: result.skillFiles,
        },
      },
      null,
      2,
    ));
  }

  console.log(JSON.stringify(
    {
      name: result.name,
      version: result.version,
      extractedFiles: result.extractedFiles,
    },
    null,
    2,
  ));

  for (const depResult of result.dependencyResults) {
    console.log(JSON.stringify(
      {
        status: "pulling_dependency",
        name: depResult.name,
        version: depResult.version,
      },
      null,
      2,
    ));
    renderInstallResultJson(depResult);
  }
}

function upgradeResultFor(
  data: PullResult,
  name: string,
): InstallResult | undefined {
  return data.dependencyUpgrades?.find((r) => r.name === name);
}

function renderDependencyUpdatesLog(data: PullResult): void {
  const logger = getSwampLogger(["extension", "pull"]);
  for (const u of data.dependencyUpdates ?? []) {
    switch (u.status) {
      case "updated":
      case "kept_with_collision": {
        if (u.status === "updated") {
          logger
            .info`Updated dependency ${u.name}: ${u.previousVersion} -> ${u.newVersion}`;
        } else {
          logger
            .warn`Updated dependency ${u.name}: ${u.previousVersion} -> ${u.newVersion}, kept despite a type collision: ${u.error}`;
        }
        // its skill, safety and checksum warnings, as for a pulled dependency
        const result = upgradeResultFor(data, u.name);
        if (result) renderInstallResultLog(result);
        break;
      }
      case "failed":
        logger
          .warn`Dependency ${u.name} stays at ${u.installedVersion}: ${u.error}`;
        break;
      case "not_found":
        logger
          .warn`Dependency ${u.name} stays at ${u.installedVersion}: not found in the registry`;
        break;
      case "held":
        if (u.latestVersion) {
          logger
            .warn`Dependency ${u.name} held at ${u.installedVersion}, ${u.latestVersion} not applied: ${u.reason}`;
        } else {
          logger
            .warn`Dependency ${u.name} held at ${u.installedVersion}: ${u.reason}`;
        }
        break;
      case "update_available":
        logger
          .warn`Dependency ${u.name} stays at ${u.installedVersion}, ${u.latestVersion} not applied: ${u.reason}`;
        break;
    }
  }
  for (const pin of data.pinOverrides ?? []) {
    logger
      .warn`${data.name} is pinned to ${pin.version} by ${pin.by}; this pull moved it to ${data.version}`;
  }
  if (data.pinsUnknown) {
    logger.warn("{line}", { line: pinsUnknownWarning(data.pinsUnknown) });
  }
}

function renderDependencyUpdatesJson(data: PullResult): void {
  if (data.pinOverrides) {
    console.log(JSON.stringify(
      {
        status: "pin_overridden",
        name: data.name,
        version: data.version,
        pinnedBy: data.pinOverrides,
      },
      null,
      2,
    ));
  }
  if (data.pinsUnknown) {
    console.log(JSON.stringify(
      { status: "pins_unknown", names: data.pinsUnknown },
      null,
      2,
    ));
  }
  if (!data.dependencyUpdates || data.dependencyUpdates.length === 0) return;
  console.log(JSON.stringify(
    { dependencyUpdates: data.dependencyUpdates },
    null,
    2,
  ));
  for (const u of data.dependencyUpdates) {
    if (u.status !== "updated" && u.status !== "kept_with_collision") continue;
    const result = upgradeResultFor(data, u.name);
    if (!result) continue;
    console.log(JSON.stringify(
      {
        status: "updated_dependency",
        name: u.name,
        from: u.previousVersion,
        to: u.newVersion,
      },
      null,
      2,
    ));
    renderInstallResultJson(result);
  }
}

class LogExtensionPullRenderer implements ExtensionPullRenderer {
  readonly #logger = getSwampLogger(["extension", "pull"]);

  handlers(): EventHandlers<ExtensionPullEvent> {
    return {
      installing: () => {},
      deprecated_warning: (e) => {
        this.#logger.warn`Extension ${e.name} is deprecated`;
        if (e.reason) {
          this.#logger.warn`Reason: ${e.reason}`;
        }
        if (e.supersededBy) {
          this.#logger
            .warn`Consider switching to ${e.supersededBy}`;
        }
      },
      "orphans-pruned": (e) => {
        this.#logger
          .info`Removed ${
          String(e.paths.length)
        } file(s) no longer in ${e.name}@${e.version}:`;
        for (const p of e.paths) {
          this.#logger.info`  ${p}`;
        }
      },
      installed: (e) => {
        renderInstallResultLog(e.data);
      },
      completed: (e) => {
        renderDependencyUpdatesLog(e.data);
        if (e.missingDependencies) {
          renderMissingDependenciesLog(e.data.name, e.missingDependencies);
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }

  renderConflicts(
    conflicts: string[],
    skillDirs: string[] = [],
    replacement?: ExtensionReplacement,
  ): void {
    if (replacement) this.renderReplacement(replacement);
    const skillSet = new Set(skillDirs);
    const files = conflicts.filter((c) => !skillSet.has(c));
    if (files.length > 0) {
      this.#logger
        .warn`The following files already exist and will be overwritten:`;
      for (const c of files) {
        this.#logger.warn`  ${c}`;
      }
    }
    if (skillDirs.length > 0) {
      this.#logger
        .warn`The following skill directories already exist. The extension's files will be written into them: same-named files are overwritten, other files are kept.`;
      for (const c of skillDirs) {
        this.#logger.warn`  ${c}`;
      }
    }
  }

  renderReplacement(replacement: ExtensionReplacement): void {
    for (const line of replacementSummary(replacement)) {
      this.#logger.warn(asLogMessage(line));
    }
  }

  renderUnoptedPrerelease(notice: UnoptedPrereleaseNotice): void {
    this.#logger.warn(asLogMessage(unoptedPrereleaseWarning(notice)));
  }
}

class JsonExtensionPullRenderer implements ExtensionPullRenderer {
  handlers(): EventHandlers<ExtensionPullEvent> {
    return {
      installing: () => {},
      deprecated_warning: (e) => {
        console.log(JSON.stringify(
          {
            status: "deprecated",
            name: e.name,
            reason: e.reason,
            supersededBy: e.supersededBy,
          },
          null,
          2,
        ));
      },
      "orphans-pruned": (e) => {
        console.log(JSON.stringify(
          {
            status: "orphans_pruned",
            name: e.name,
            version: e.version,
            paths: e.paths,
          },
          null,
          2,
        ));
      },
      installed: (e) => {
        renderInstallResultJson(e.data);
      },
      completed: (e) => {
        renderDependencyUpdatesJson(e.data);
        if (e.missingDependencies) {
          console.log(JSON.stringify(
            {
              status: "missing_dependencies",
              missingDependencies: e.missingDependencies,
            },
            null,
            2,
          ));
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }

  renderConflicts(
    conflicts: string[],
    skillDirs: string[] = [],
    replacement?: ExtensionReplacement,
  ): void {
    console.log(JSON.stringify(
      {
        ...(replacement ? replacementFields(replacement) : {}),
        conflicts,
        ...(skillDirs.length > 0 ? { skillDirs } : {}),
      },
      null,
      2,
    ));
  }

  renderReplacement(): void {}

  renderUnoptedPrerelease(): void {}
}

export function createExtensionPullRenderer(
  mode: OutputMode,
): ExtensionPullRenderer {
  switch (mode) {
    case "json":
      return new JsonExtensionPullRenderer();
    case "log":
      return new LogExtensionPullRenderer();
  }
}

export function renderExtensionPullCancelled(mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify({ status: "cancelled" }));
  } else {
    const logger = getSwampLogger(["extension", "pull"]);
    logger.info("Pull cancelled.");
  }
}

export interface ClearedLocalEntriesView {
  cleared: string[];
  versionChanges: Array<
    { name: string; localVersion: string; sharedVersion: string }
  >;
  swept: string[];
  warnings: string[];
}

export function renderClearedLocalEntries(
  view: ClearedLocalEntriesView,
  mode: OutputMode,
): void {
  if (view.cleared.length === 0 && view.warnings.length === 0) return;
  if (mode === "json") {
    console.log(JSON.stringify(
      {
        status: "local_entries_cleared",
        cleared: view.cleared,
        versionChanges: view.versionChanges,
        removedPaths: view.swept,
        warnings: view.warnings,
      },
      null,
      2,
    ));
    return;
  }
  const logger = getSwampLogger(["extension", "pull"]);
  if (view.cleared.length > 0) {
    logger
      .info`Now shared with the team, removed from this checkout's own lockfile: ${
      view.cleared.join(", ")
    }`;
  }
  for (const change of view.versionChanges) {
    logger
      .warn`${change.name} is shared at ${change.sharedVersion}; this checkout had ${change.localVersion}`;
  }
  for (const warning of view.warnings) {
    logger.warn`${warning}`;
  }
}

export function renderLocalEditsOverwriteWarning(
  names: string[],
  mode: OutputMode,
): void {
  if (names.length === 0) return;
  if (mode === "json") {
    console.log(JSON.stringify(
      { status: "local_edits_overwritten", names },
      null,
      2,
    ));
    return;
  }
  getSwampLogger(["extension", "pull"])
    .warn`Local edits to ${
    names.join(", ")
  } will be overwritten: the team's lockfile has no record of these files to keep them.`;
}
