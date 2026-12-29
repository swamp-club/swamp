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
import type { ExtensionUpdateEvent } from "../../libswamp/extensions/update.ts";
import type { ExtensionUpdateResult } from "../../domain/extensions/extension_update_service.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

const FALLBACK_LOCKFILE_WARNING =
  "The datastore could not be resolved (its extension could not be " +
  "installed or does not load), so this check reads the in-repo lockfile, " +
  "not the datastore's. Install it with `swamp extension pull <datastore " +
  "extension>`, then run `swamp datastore sync --pull` for an accurate check.";

class LogExtensionUpdateRenderer implements Renderer<ExtensionUpdateEvent> {
  handlers(): EventHandlers<ExtensionUpdateEvent> {
    const logger = getSwampLogger(["extension", "update"]);
    return {
      no_extensions: () => {
        logger.info("No upstream extensions installed.");
        logger.info(
          "Use 'swamp extension pull @namespace/name' to install one.",
        );
      },
      extension_not_installed: (e) => {
        logger.error`Extension ${e.name} is not installed.`;
      },
      checking: () => {},
      updating: (e) => {
        logger.info`Updating ${e.name}: ${e.from} -> ${e.to}`;
      },
      "orphans-pruned": (e) => {
        logger.info(
          "Removed {count} file(s) no longer in {name} ({from} -> {to}):",
          {
            count: e.paths.length,
            name: e.name,
            from: e.from,
            to: e.to,
          },
        );
        for (const p of e.paths) {
          logger.info("  {path}", { path: p });
        }
      },
      "shadowed-by-local": (e) => {
        logger.warn(
          "{name} was updated but {count} type(s) are shadowed by local sources and will not take effect:",
          { name: e.name, count: e.types.length },
        );
        for (const t of e.types) {
          logger.warn("  {kind} type {type} — local source: {path}", {
            kind: t.kind,
            type: t.type,
            path: t.localSourcePath,
          });
        }
        logger.warn(
          "Update your local source or remove it to use the pulled version.",
        );
      },
      pin_overridden: (e) => {
        for (const pin of e.pinnedBy) {
          logger.warn("{line}", {
            line:
              `${e.name} is pinned to ${pin.version} by ${pin.by}; updating it to ${e.version} anyway`,
          });
        }
      },
      pins_unknown: (e) => {
        logger.warn("{line}", { line: pinsUnknownWarning(e.names) });
      },
      completed: (e) => {
        if (e.fallbackLockfile) {
          logger.warn(FALLBACK_LOCKFILE_WARNING);
        }
        if (e.mode === "check") {
          renderCheckLog(e.data, logger);
        } else {
          renderUpdateLog(e.data, logger);
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonExtensionUpdateRenderer implements Renderer<ExtensionUpdateEvent> {
  handlers(): EventHandlers<ExtensionUpdateEvent> {
    return {
      no_extensions: () => {},
      extension_not_installed: (e) => {
        console.log(
          JSON.stringify(
            { error: `Extension ${e.name} is not installed.` },
            null,
            2,
          ),
        );
      },
      checking: () => {},
      updating: (e) => {
        console.log(
          JSON.stringify(
            { status: "updating", name: e.name, from: e.from, to: e.to },
            null,
            2,
          ),
        );
      },
      "orphans-pruned": (e) => {
        console.log(
          JSON.stringify(
            {
              status: "orphans_pruned",
              name: e.name,
              from: e.from,
              to: e.to,
              paths: e.paths,
            },
            null,
            2,
          ),
        );
      },
      "shadowed-by-local": (e) => {
        console.log(
          JSON.stringify(
            {
              status: "shadowed_by_local",
              name: e.name,
              types: e.types,
            },
            null,
            2,
          ),
        );
      },
      pin_overridden: (e) => {
        console.log(
          JSON.stringify(
            {
              status: "pin_overridden",
              name: e.name,
              version: e.version,
              pinnedBy: e.pinnedBy,
            },
            null,
            2,
          ),
        );
      },
      pins_unknown: (e) => {
        console.log(
          JSON.stringify({ status: "pins_unknown", names: e.names }, null, 2),
        );
      },
      completed: (e) => {
        const output = e.fallbackLockfile
          ? {
            ...e.data,
            lockfileSource: "fallback",
            warning: FALLBACK_LOCKFILE_WARNING,
          }
          : e.data;
        console.log(JSON.stringify(output, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

import type { Logger } from "@logtape/logtape";

function renderCheckLog(result: ExtensionUpdateResult, logger: Logger): void {
  if (result.extensions.length === 0) {
    return;
  }

  const maxName = Math.max(...result.extensions.map((e) => e.name.length));

  for (const ext of result.extensions) {
    const paddedName = ext.name.padEnd(maxName);
    switch (ext.status) {
      case "up_to_date":
        logger.info("{line}", {
          line: `${paddedName}  ${ext.installedVersion}  (up to date)`,
        });
        break;
      case "update_available":
        logger.info("{line}", {
          line:
            `${paddedName}  ${ext.installedVersion} -> ${ext.latestVersion}  (update available${
              ext.reason ? `: ${ext.reason}` : ""
            })`,
        });
        break;
      case "held":
        logger.warn("{line}", {
          line: ext.latestVersion
            ? `${paddedName}  ${ext.installedVersion} -> ${ext.latestVersion}  (update available, held: ${ext.reason})`
            : `${paddedName}  ${ext.installedVersion}  (held: ${ext.reason})`,
        });
        break;
      case "not_found":
        logger.warn("{line}", {
          line:
            `${paddedName}  ${ext.installedVersion}  (not found in registry)`,
        });
        break;
      case "failed":
        logger.warn("{line}", {
          line:
            `${paddedName}  ${ext.installedVersion}  (update failed: ${ext.error})`,
        });
        break;
      case "deprecated": {
        let line = `${paddedName}  ${ext.installedVersion}  (deprecated`;
        if (ext.supersededBy) {
          line += ` — use ${ext.supersededBy} instead`;
        }
        line += ")";
        logger.warn("{line}", { line });
        break;
      }
    }
  }

  const available = result.extensions.filter(
    (e) => e.status === "update_available",
  ).length;
  const held = result.extensions.filter((e) => e.status === "held").length;
  if (available > 0) {
    logger.info(
      "\n{count} update(s) available. Run 'swamp extension update' to update.",
      { count: available },
    );
  }
  if (held > 0) {
    logger.info("\n{count} extension(s) held.", { count: held });
  }
  if (available === 0 && held === 0) {
    logger.info("\nAll extensions are up to date.");
  }
}

function renderUpdateLog(result: ExtensionUpdateResult, logger: Logger): void {
  if (result.extensions.length === 0) {
    return;
  }

  for (const ext of result.extensions) {
    switch (ext.status) {
      case "updated":
        logger.info("{line}", {
          line:
            `Updated ${ext.name}: ${ext.previousVersion} -> ${ext.newVersion}`,
        });
        break;
      case "up_to_date":
        logger.info("{line}", {
          line: `${ext.name}: already up to date (${ext.installedVersion})`,
        });
        break;
      case "not_found":
        logger.warn("{line}", {
          line: `${ext.name}: ${ext.error}`,
        });
        break;
      case "failed":
        logger.warn("{line}", {
          line: `${ext.name}: ${ext.error}`,
        });
        break;
      case "update_available":
        logger.warn("{line}", {
          line:
            `${ext.name}: ${ext.latestVersion} not applied, stays at ${ext.installedVersion}: ${
              ext.reason ?? "update available"
            }`,
        });
        break;
      case "held":
        logger.warn("{line}", {
          line: `${ext.name}: held at ${ext.installedVersion}${
            ext.latestVersion ? `, ${ext.latestVersion} not applied` : ""
          }: ${ext.reason}`,
        });
        break;
      case "kept_with_collision":
        logger.warn("{line}", {
          line:
            `${ext.name}: kept ${ext.newVersion} (was ${ext.previousVersion}) despite a type collision: ${ext.error}`,
        });
        break;
      case "deprecated": {
        let line = `${ext.name}: deprecated`;
        if (ext.supersededBy) {
          line += ` — use ${ext.supersededBy} instead`;
        }
        logger.warn("{line}", { line });
        break;
      }
    }
  }

  const { summary } = result;
  const kept = summary.keptWithCollision > 0
    ? `, ${summary.keptWithCollision} kept with a type collision`
    : "";
  const notApplied =
    result.extensions.filter((e) => e.status === "update_available").length;
  const left = notApplied > 0 ? `, ${notApplied} not applied` : "";
  const held = summary.held > 0 ? `, ${summary.held} held` : "";
  logger.info("\n{line}", {
    line:
      `${summary.total} extension(s): ${summary.updated} updated, ${summary.upToDate} up to date, ${summary.failed} failed${kept}${left}${held}`,
  });
}

export function createExtensionUpdateRenderer(
  mode: OutputMode,
): Renderer<ExtensionUpdateEvent> {
  switch (mode) {
    case "json":
      return new JsonExtensionUpdateRenderer();
    case "log":
      return new LogExtensionUpdateRenderer();
  }
}

/** an extension the lockfile records no dependencies for and whose files are absent declares no pins this run */
export function pinsUnknownWarning(names: string[]): string {
  return `pins not read for ${
    names.join(", ")
  }: the lockfile does not record their dependencies and their files are not installed, so any pin they declare is ignored; run swamp extension install before updating to apply them`;
}
