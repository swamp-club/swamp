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
  ExtensionListEntry,
  ExtensionListEvent,
} from "../../libswamp/extensions/list.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { sharePullCommand } from "./extension_auto_resolve.ts";
import { getTerminalColumns } from "../output/terminal_size.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { maxOf } from "../../domain/array_extrema.ts";
import type { ExtensionPackageInventory } from "../../domain/extensions/extension_packages.ts";

const logger = getSwampLogger(["extension", "list"]);

const INCOMPLETE: Record<ExtensionPackageInventory["completeness"], string> = {
  "complete": "",
  "bundle-missing": "incomplete: a built bundle is missing",
  "bundle-unreadable": "incomplete: a built bundle could not be read",
  "no-module-comments": "incomplete: a built bundle names no modules",
  "modules-unrecognised":
    "incomplete: some bundled modules could not be read as packages",
  "not-installed": "incomplete: the extension is not on disk",
  "versions-unknown":
    "incomplete: some bundled packages name no version and no record gives one",
};

/** every value here is the extension author's text */
function logInventory(inv: ExtensionPackageInventory | null, indent: string) {
  const line = (text: string) => logger.info("{line}", { line: indent + text });
  if (inv === null) {
    line("packages: not read (its name leaves the install directory)");
    return;
  }
  const direct = inv.packages.filter((p) => p.direct).length;
  let summary = `packages: ${inv.packages.length} (${direct} direct)`;
  if (inv.completeness !== "complete") {
    summary += ` [${INCOMPLETE[inv.completeness]}]`;
  }
  if (inv.unrecognised > 0) summary += ` [${inv.unrecognised} unrecognised]`;
  line(summary);
  const width = maxOf(inv.packages.map((p) => p.name.length)) ?? 0;
  for (const p of inv.packages) {
    line(
      `  ${p.registry.padEnd(3)}  ${
        escapeControlCharacters(p.name).padEnd(width)
      }  ` +
        `${escapeControlCharacters(p.version)}${p.direct ? "  (direct)" : ""}` +
        (p.locked ? "  (locked)" : ""),
    );
  }
  for (const name of inv.unversioned) {
    line(`  npm  ${escapeControlCharacters(name)}  (version unknown)`);
  }
  for (const origin of inv.otherCode) {
    line(`  url  ${escapeControlCharacters(origin)}`);
  }
  for (const app of inv.apps) {
    line(
      `app ${
        escapeControlCharacters(app.name)
      }: ${app.packages.length} packages`,
    );
    for (const p of app.packages) {
      line(
        `  ${p.registry.padEnd(3)}  ${escapeControlCharacters(p.name)}  ${
          escapeControlCharacters(p.version)
        }`,
      );
    }
    for (const problem of app.problems) {
      line(`  (${escapeControlCharacters(problem)})`);
    }
  }
}

/**
 * the published channel leads, with the followed channel added when it differs;
 * with no published channel recorded, only a non-stable followed channel shows
 */
function channelTag(
  ext: Pick<ExtensionListEntry, "channel" | "publishedChannel">,
): string {
  const followed = ext.channel ?? "stable";
  const published = ext.publishedChannel;
  if (published && published !== followed) {
    return ` [${published}, following ${followed}]`;
  }
  return followed !== "stable" ? ` [${followed}]` : "";
}

/**
 * undefined updateStatus means enrichment was skipped and the bare list shows;
 * unknown_offline means the registry call failed and latestVersion is null
 */
export interface EnrichedExtensionListEntry extends ExtensionListEntry {
  latestVersion?: string | null;
  updateStatus?:
    | "up_to_date"
    | "update_available"
    | "unknown_offline"
    | "deprecated";
}

class LogExtensionListRenderer implements Renderer<EnrichedExtensionListEvent> {
  private verbose: boolean;

  constructor(verbose: boolean) {
    this.verbose = verbose;
  }

  handlers(): EventHandlers<EnrichedExtensionListEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        if (e.data.extensions.length === 0) {
          logger.info("No upstream extensions installed.");
          logger.info(
            "Use 'swamp extension pull @namespace/name' to install one.",
          );
          if (e.data.local) {
            logger.info("{line}", {
              line: "The repository's own extension code",
            });
            logInventory(e.data.local, "  ");
          }
          return;
        }

        const exts = e.data.extensions;
        const enriched = exts.some((x) => x.updateStatus !== undefined);
        const cols = getTerminalColumns();

        const maxName = Math.min(
          Math.max(...exts.map((ext) => ext.name.length)),
          Math.floor(cols * 0.4),
        );
        const maxVersion = Math.max(
          ...exts.map((ext) => ext.version.length + channelTag(ext).length),
        );
        const maxLatest = enriched
          ? Math.max(
            ...exts.map((ext) =>
              ext.latestVersion ? ext.latestVersion.length : 1
            ),
          )
          : 0;

        for (const ext of exts) {
          const name = ext.name.length > maxName
            ? ext.name.substring(0, maxName - 1) + "…"
            : ext.name;
          const paddedName = name.padEnd(maxName);
          const paddedVersion = `${ext.version}${channelTag(ext)}`.padEnd(
            maxVersion,
          );
          let line = `${paddedName}  ${paddedVersion}`;
          if (enriched) {
            const latestText = ext.latestVersion || "—";
            line += `  ${latestText.padEnd(maxLatest)}`;
            if (ext.updateStatus === "update_available") {
              line += "  (update available)";
            } else if (ext.updateStatus === "unknown_offline") {
              line += "  (offline — last check failed)";
            } else if (ext.updateStatus === "deprecated") {
              line += "  (deprecated)";
            }
          }
          line += `  (pulled ${ext.pulledAt})`;
          if (ext.autoResolved) {
            line += "  (auto-resolved)";
          }
          if (ext.onDiskVersion) {
            line += `  (on disk ${ext.onDiskVersion})`;
          }
          if (ext.missing) {
            line += ext.installsOnNextUse
              ? "  (absent on disk, installed when one of its behavior types is next needed)"
              : ext.missing === "absent"
              ? "  (absent on disk)"
              : "  (truncated on disk)";
          }
          logger.info("{line}", { line });
          if (ext.onDiskVersion) {
            // An auto-resolved entry is reinstalled by the auto-resolver;
            // pulling it would pin it in the team's lockfile.
            const toRemove = ext.removeToReinstall?.length
              ? ext.removeToReinstall.join(", ")
              : "what it installed";
            const remedy = ext.autoResolved
              ? `it was auto-resolved, so delete ${toRemove} and it is ` +
                `reinstalled at ${ext.version} on next use.`
              : `run 'swamp extension pull ${ext.name}@${ext.version} ` +
                `--force' to install the pinned version.`;
            logger.warn("{line}", {
              line: `  ${ext.name} is ${ext.onDiskVersion} on disk, not ` +
                `the pinned ${ext.version}; ${remedy}`,
            });
          }
          if (ext.packages !== undefined) logInventory(ext.packages, "  ");
          if (this.verbose) {
            for (const file of ext.files) {
              logger.info("  {file}", { file });
            }
          }
        }
        if (e.data.local) {
          logger.info("{line}", {
            line: "The repository's own extension code",
          });
          logInventory(e.data.local, "  ");
        }
        if (
          exts.some((ext) =>
            ext.missing && !ext.autoResolved && !ext.installsOnNextUse
          )
        ) {
          logger.warn("{line}", {
            line: "Pinned extensions marked absent or truncated are not " +
              "fully on disk. Run 'swamp extension install' to restore them.",
          });
        }
        if (exts.some((ext) => ext.autoResolved)) {
          // update, rm and install act on the team's lockfile only, so the
          // auto-resolved rows carry no update check.
          logger.info("{line}", {
            line: "Auto-resolved extensions are recorded in this checkout " +
              "only and are not managed by 'swamp extension update' or 'rm'.",
          });
        }
        for (const ext of exts) {
          if (!ext.autoResolved || ext.trust !== "repo") continue;
          logger.info("{line}", {
            line:
              `  To share ${ext.name} with the team: ${
                sharePullCommand(ext.name, ext.version)
              }` +
              (ext.localEdits
                ? " (this overwrites local edits to its files)"
                : ""),
          });
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonExtensionListRenderer
  implements Renderer<EnrichedExtensionListEvent> {
  handlers(): EventHandlers<EnrichedExtensionListEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export type EnrichedExtensionListEvent =
  | { kind: "resolving" }
  | {
    kind: "completed";
    data: {
      extensions: EnrichedExtensionListEntry[];
      local?: ExtensionPackageInventory;
    };
  }
  | (Extract<ExtensionListEvent, { kind: "error" }>);

export function createExtensionListRenderer(
  mode: OutputMode,
  verbose = false,
): Renderer<EnrichedExtensionListEvent> {
  switch (mode) {
    case "json":
      return new JsonExtensionListRenderer();
    case "log":
      return new LogExtensionListRenderer(verbose);
  }
}
