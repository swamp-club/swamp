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
import {
  DOCTOR_REGISTRY_ORDER,
  type DoctorExtensionsEvent,
  type DoctorMissingExtension,
  type DoctorOverallStatus,
  type DoctorRegistryName,
  type DoctorRegistryResult,
} from "../../libswamp/extensions/doctor.ts";
import type { DoctorAggregateReport } from "../../libswamp/extensions/doctor_aggregate.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { RepairReport } from "../../libswamp/extensions/doctor_repair.ts";
import { ROW_STATE_TAGS } from "../../domain/extensions/row_state.ts";
import { UserError } from "../../domain/errors.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { OutputMode } from "../output/output.ts";
import {
  escapeControlCharacters as esc,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

export interface DoctorExtensionsRenderer {
  handlers(): EventHandlers<DoctorExtensionsEvent>;
  readonly overallStatus: DoctorOverallStatus;
}

export interface DoctorExtensionsRendererOptions {
  verbose?: boolean;
  denoPath?: string;
}

function iconFor(status: DoctorRegistryResult["status"]): string {
  switch (status) {
    case "pass":
      return green("✓");
    case "fail":
      return red("✗");
  }
}

function summaryLine(status: DoctorOverallStatus): string {
  switch (status) {
    case "pass":
      return green(bold("OVERALL: PASS"));
    case "fail":
      return red(bold("OVERALL: FAIL"));
  }
}

function remedyLine(m: DoctorMissingExtension): string {
  switch (m.remedy) {
    case "install":
      return "Run 'swamp extension install' to restore it.";
    case "deleteAndAutoResolve":
      return `Delete ${
        m.removeToReinstall?.map(esc).join(", ") ?? esc(m.expectedPath)
      } and the auto-resolver reinstalls it on next use.`;
    case "nextUse":
      return "The auto-resolver installs it the next time one of its behavior types is needed; a workflow lookup does not. A managed-config serve restores a team-pinned one at boot.";
  }
}

function missingExtensionLines(
  m: DoctorMissingExtension,
  bullet: string,
): string[] {
  const more = m.missingFileCount - m.missingFiles.length;
  const files = m.missingFiles.map(esc).join(", ") +
    (more > 0 ? dim(` (+${more} more)`) : "");
  return [
    `  ${bullet} ${bold(esc(m.name))}  ${esc(m.state)}  ${
      dim(esc(m.expectedPath))
    }`,
    `    ${dim("missing:")} ${files}`,
    `    ${dim("→")} ${remedyLine(m)}`,
  ];
}

function renderMissingExtensionsLog(
  missing: readonly DoctorMissingExtension[],
): void {
  const failing = missing.filter((m) => !m.installsOnNextUse);
  const advisory = missing.filter((m) => m.installsOnNextUse);
  if (failing.length > 0) {
    const lines = [
      `\n${red("✗")} ${
        bold(`${failing.length} pinned extension(s) missing from disk:`)
      }`,
    ];
    for (const m of failing) {
      for (const line of missingExtensionLines(m, red("•"))) lines.push(line);
    }
    writeOutput(lines.join("\n"));
  }
  if (advisory.length > 0) {
    const lines = [
      `\n${dim("•")} ${
        bold(
          `${advisory.length} pinned extension(s) not on disk, installed when one of their behavior types is next needed (advisory, not failures):`,
        )
      }`,
    ];
    for (const m of advisory) {
      for (const line of missingExtensionLines(m, dim("•"))) lines.push(line);
    }
    writeOutput(lines.join("\n"));
  }
}

function stateColor(tag: string): (s: string) => string {
  switch (tag) {
    case "Indexed":
      return green;
    case "Bundled":
      return cyan;
    case "Tombstoned":
      return dim;
    case "BundleBuildFailed":
    case "ValidationFailed":
    case "EntryPointUnreadable":
      return red;
    case "OrphanedBundleOnly":
      return yellow;
    default:
      return dim;
  }
}

function renderAggregateStateLog(
  report: DoctorAggregateReport,
  verbose: boolean,
): void {
  writeOutput(`\n${bold(cyan("Extension Catalog State"))}`);
  writeOutput(
    dim(
      `  ${report.totalSources} total source(s) across ${report.aggregates.length} extension(s), ` +
        `${report.healthySources} healthy (Indexed)`,
    ),
  );
  if (report.orphanRowCount > 0 || report.orphanBundleFileCount > 0) {
    writeOutput(
      yellow(
        `  ${report.orphanRowCount} orphan row(s), ${report.orphanBundleFileCount} orphan bundle file(s)`,
      ),
    );
  }

  writeOutput("");
  for (const agg of report.aggregates) {
    const originTag = dim(`[${esc(agg.origin)}]`);
    writeOutput(
      `  ${bold(esc(agg.name))}${dim("@")}${esc(agg.version)} ${originTag}  ${
        dim(`${agg.sourceCount} source(s)`)
      }`,
    );

    const parts: string[] = [];
    for (const tag of ROW_STATE_TAGS) {
      const count = agg.stateDistribution[tag];
      if (count > 0) {
        parts.push(stateColor(tag)(`${tag}: ${count}`));
      }
    }
    if (parts.length > 0) {
      writeOutput(`    ${parts.join(dim(" | "))}`);
    }
  }

  if (verbose && report.sourceDetails.length > 0) {
    writeOutput(`\n${bold(cyan("Per-Source Detail"))}`);
    for (const detail of report.sourceDetails) {
      const colorFn = stateColor(detail.stateTag);
      const fp = detail.fingerprint
        ? dim(` fp:${esc(detail.fingerprint.slice(0, 12))}`)
        : "";
      const bp = detail.bundlePath
        ? dim(` bundle:${esc(detail.bundlePath)}`)
        : "";
      const le = detail.lastError
        ? dim(`: ${escapeControlCharactersInText(detail.lastError)}`)
        : "";
      writeOutput(
        `  ${dim(detail.kind)} ${esc(detail.sourcePath)}  ${
          colorFn(detail.stateTag)
        }${le}${fp}${bp}`,
      );
    }
  }

  if (report.catalogOrphans.length > 0) {
    writeOutput(
      `\n${yellow("⚠")} ${bold("Catalog orphans")} ${
        dim("(source missing on disk)")
      }`,
    );
    for (const orphan of report.catalogOrphans) {
      writeOutput(
        `  ${yellow("•")} ${esc(orphan.sourcePath)}  ${
          dim(`[${esc(orphan.extensionName)}]`)
        } ${red(orphan.stateTag)}`,
      );
    }
  }

  if (report.bundleOrphans.length > 0) {
    writeOutput(
      `\n${yellow("⚠")} ${bold("Bundle orphans")} ${
        dim("(not referenced by catalog)")
      }`,
    );
    for (const orphan of report.bundleOrphans) {
      writeOutput(
        `  ${yellow("•")} ${esc(orphan.repoRelativePath)}  ${
          dim(`[${esc(orphan.bundleDir)}]`)
        }`,
      );
    }
  }
}

function renderRepairLog(report: RepairReport): void {
  const modeLabel = report.mode === "dry-run"
    ? yellow(bold("DRY RUN"))
    : green(bold("APPLIED"));
  writeOutput(`\n${bold(cyan("Repair"))} ${modeLabel}`);

  if (report.operations.length === 0) {
    writeOutput(dim("  Nothing to clean up — catalog is healthy."));
    return;
  }

  const pastTense = report.mode === "applied";
  const parts = [
    `${report.prunedRowCount} catalog row(s) ${
      pastTense ? "pruned" : "to prune"
    }`,
    `${report.evictedFileCount} bundle file(s) ${
      pastTense ? "evicted" : "to evict"
    }`,
  ];
  if (report.repulledExtensionCount > 0) {
    parts.push(
      `${report.repulledExtensionCount} extension(s) ${
        pastTense ? "re-pulled" : "to re-pull"
      }`,
    );
  }
  writeOutput(`  ${parts.join(", ")}`);
  writeOutput("");

  for (const op of report.operations) {
    const icon =
      op.kind === "catalog-row-pruned" || op.kind === "unreachable-row-pruned"
        ? "x"
        : op.kind === "pulled-extension-repulled"
        ? "+"
        : "-";
    const label =
      op.kind === "catalog-row-pruned" || op.kind === "unreachable-row-pruned"
        ? dim("[row]")
        : op.kind === "pulled-extension-repulled"
        ? dim("[pull]")
        : dim("[file]");
    writeOutput(`  ${icon} ${label} ${esc(op.path)}`);
    writeOutput(`     ${dim(esc(op.reason))}`);
  }

  if (report.mode === "dry-run") {
    writeOutput(
      dim(
        "\n  Run with --repair (without --dry-run) to perform these operations.",
      ),
    );
  }
}

class LogDoctorExtensionsRenderer implements DoctorExtensionsRenderer {
  overallStatus: DoctorOverallStatus = "pass";
  private readonly verbose: boolean;

  constructor(options: DoctorExtensionsRendererOptions) {
    this.verbose = options.verbose ?? false;
  }

  handlers(): EventHandlers<DoctorExtensionsEvent> {
    return {
      "kind-started": () => {
        // no-op: ensureLoaded runs fast enough that an in-progress line is
        // noise
      },
      "kind-completed": (e) => {
        // the per-registry result always reports pass during the scan because
        // loader errors are folded in only at the end, so show just the name;
        // the completed handler re-renders rows with the right icon.
        writeOutput(`  ${dim("•")} ${e.result.registry}`);
      },
      completed: (e) => {
        this.overallStatus = e.report.overallStatus;

        writeOutput("");
        for (const name of DOCTOR_REGISTRY_ORDER) {
          const reg = e.report.registries[name];
          // an older serve knows fewer registries
          if (reg === undefined) continue;
          writeOutput(`${iconFor(reg.status)} ${bold(reg.registry)}`);
        }

        const loaderErrors = Object.entries(e.report.loaderErrors ?? {});
        if (loaderErrors.length > 0) {
          writeOutput("");
          for (const [registry, message] of loaderErrors) {
            writeOutput(
              `    ${red("•")} ${esc(registry)} loader error: ${
                escapeControlCharactersInText(message)
              }`,
            );
          }
        }

        if (e.report.aggregateState) {
          const failureDetails = e.report.aggregateState.sourceDetails.filter(
            (d) =>
              d.stateTag === "ValidationFailed" ||
              d.stateTag === "BundleBuildFailed" ||
              d.stateTag === "EntryPointUnreadable",
          );
          if (failureDetails.length > 0) {
            writeOutput("");
            for (const detail of failureDetails) {
              const errorSuffix = detail.lastError
                ? `: ${escapeControlCharactersInText(detail.lastError)}`
                : "";
              writeOutput(
                `    ${yellow("•")} ${dim(detail.kind)} ${
                  esc(detail.sourcePath)
                } ${red(detail.stateTag)}${errorSuffix}`,
              );
            }
          }
        }

        const keptBundles = e.report.keptBundles ?? [];
        if (keptBundles.length > 0) {
          writeOutput(
            `\n${red("✗")} ${
              bold(`${keptBundles.length} source(s) running an older build:`)
            }`,
          );
          for (const kept of keptBundles) {
            writeOutput(
              `    ${red("•")} ${dim(esc(kept.registry))} ${
                esc(kept.sourcePath)
              }`,
            );
            writeOutput(`      ${dim(esc(kept.error))}`);
          }
          writeOutput(
            dim(
              "  Fix the bundler error in the source, then run doctor again.",
            ),
          );
        }

        renderMissingExtensionsLog(e.report.missingExtensions);

        if (e.report.orphanFiles.length > 0) {
          writeOutput(
            `\n${yellow("⚠")} ${
              bold(
                `Found ${e.report.orphanFiles.length} orphan file(s) (warnings, not failures):`,
              )
            }`,
          );
          const byExt = new Map<string, string[]>();
          for (const orphan of e.report.orphanFiles) {
            const list = byExt.get(orphan.extensionName) ?? [];
            list.push(orphan.path);
            byExt.set(orphan.extensionName, list);
          }
          for (const [extName, paths] of byExt) {
            writeOutput(`    ${dim(esc(extName))}`);
            for (const p of paths) {
              writeOutput(`      ${yellow("•")} ${esc(p)}`);
            }
          }
          writeOutput(
            dim(
              "    These will be removed on the next " +
                "`swamp extension pull <name> --force` or " +
                "`swamp extension update`.",
            ),
          );
        }

        // two attached lifecycles refuse the type, so they are not advisory
        const lifecycleConflicts = e.report.memberCollisions.filter((c) =>
          c.memberKind === "lifecycle"
        );
        const memberCollisions = e.report.memberCollisions.filter((c) =>
          c.memberKind !== "lifecycle"
        );
        if (lifecycleConflicts.length > 0) {
          writeOutput(
            `\n${red("✗")} ${
              bold(
                `${lifecycleConflicts.length} type(s) with lifecycles attached by more than one extension; their mutating methods are refused until all but one are removed:`,
              )
            }`,
          );
          for (const c of lifecycleConflicts) {
            writeOutput(`    ${red("•")} ${esc(c.type)}`);
            for (const loser of c.losers) {
              writeOutput(`      ${dim("attached by:")} ${esc(loser)}`);
            }
          }
        }

        const lifecycleRefusals = e.report.lifecycleRefusals ?? [];
        if (lifecycleRefusals.length > 0) {
          writeOutput(
            `\n${red("✗")} ${
              bold(
                `${lifecycleRefusals.length} lifecycle refusal(s); the types' mutating methods are refused:`,
              )
            }`,
          );
          for (const r of lifecycleRefusals) {
            writeOutput(`    ${red("•")} ${esc(r.type)}: ${esc(r.reason)}`);
            for (const attacher of r.attachers) {
              writeOutput(`      ${dim("attached by:")} ${esc(attacher)}`);
            }
          }
        }

        const findings = e.report.lifecycleFindings ?? [];
        if (findings.length > 0) {
          writeOutput(
            `\n${yellow("⚠")} ${
              bold(
                `${findings.length} lifecycle timer and trigger finding(s) (advisory, not failures):`,
              )
            }`,
          );
          for (const f of findings) {
            writeOutput(`    ${yellow("•")} ${esc(f.type)}: ${esc(f.message)}`);
          }
        }

        if (memberCollisions.length > 0) {
          writeOutput(
            `\n${yellow("⚠")} ${
              bold(
                `${memberCollisions.length} extension member collision(s) (advisory, not failures):`,
              )
            }`,
          );
          for (const c of memberCollisions) {
            writeOutput(
              `    ${yellow("•")} ${esc(c.type)} ${c.memberKind} '${
                esc(c.name)
              }'`,
            );
            writeOutput(
              `      ${dim("wins:")} ${
                c.winner === null ? "the base behavior" : esc(c.winner)
              }`,
            );
            for (const loser of c.losers) {
              writeOutput(`      ${dim("not registered:")} ${esc(loser)}`);
            }
          }
        }

        // Collision warnings are summarised in the section above.
        const warnings = e.report.warnings.filter((w) =>
          w.category !== "MemberCollision"
        );
        if (warnings.length > 0) {
          writeOutput(
            `\n${yellow("⚠")} ${
              bold(
                `${warnings.length} warning(s) (advisory, not failures):`,
              )
            }`,
          );
          for (const w of warnings) {
            writeOutput(
              `    ${yellow("•")} ${esc(w.sourcePath)} ${
                dim(`[${w.category}]`)
              }`,
            );
            writeOutput(
              `      ${dim(esc(w.message))}`,
            );
          }
        }

        if (e.report.rescanSkipped) {
          writeOutput(
            `\n${yellow("⚠")} ${
              bold(
                `Skipped the catalog rescan${
                  e.report.rescanSkipped.repairSkipped ? " and repairs" : ""
                }:`,
              )
            } ${esc(e.report.rescanSkipped.reason)}`,
          );
        }

        if (e.report.aggregateState) {
          renderAggregateStateLog(e.report.aggregateState, this.verbose);
        }

        if (this.verbose && e.report.recentTransitions.length > 0) {
          writeOutput(`\n${bold(cyan("Recent Transitions"))}`);
          for (const t of e.report.recentTransitions) {
            const from = t.fromState
              ? stateColor(t.fromState)(esc(t.fromState))
              : dim("(new)");
            const to = stateColor(t.toState)(esc(t.toState));
            writeOutput(
              `  ${esc(t.source.canonicalPath)}  ${from} ${dim("→")} ${to}`,
            );
            writeOutput(`    ${dim(esc(t.reason))}`);
            if (t.previousError) {
              writeOutput(
                `    ${dim(escapeControlCharactersInText(t.previousError))}`,
              );
            }
          }
        }

        if (e.report.repairReport) {
          renderRepairLog(e.report.repairReport);
        }

        const passCount = Object.values(e.report.registries)
          .filter((r) => r.status === "pass").length;
        const failCount = Object.values(e.report.registries)
          .filter((r) => r.status === "fail").length;
        const missingCount = e.report.missingExtensions
          .filter((m) => !m.installsOnNextUse).length;
        const missingTerm = missingCount > 0
          ? `, ${missingCount} missing pinned extension(s)`
          : "";
        const refusalCount = e.report.lifecycleRefusals?.length ?? 0;
        const refusalTerm = refusalCount > 0
          ? `, ${refusalCount} lifecycle refusal(s)`
          : "";
        writeOutput(
          `\n${passCount} passed, ${failCount} failed${refusalTerm}${missingTerm} — ${
            summaryLine(e.report.overallStatus)
          }`,
        );
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDoctorExtensionsRenderer implements DoctorExtensionsRenderer {
  overallStatus: DoctorOverallStatus = "pass";
  readonly #denoPath: string | undefined;

  constructor(options: DoctorExtensionsRendererOptions) {
    this.#denoPath = options.denoPath;
  }

  handlers(): EventHandlers<DoctorExtensionsEvent> {
    return {
      "kind-started": () => {
        // No-op — JSON consumers get a single final emit.
      },
      "kind-completed": () => {
        // No-op — per-kind progress is swallowed in JSON mode.
      },
      completed: (e) => {
        this.overallStatus = e.report.overallStatus;
        // rebuilt in DOCTOR_REGISTRY_ORDER for stable key ordering; all five
        // keys are always present, a stability promise to consumers
        const registries: Record<DoctorRegistryName, DoctorRegistryResult> =
          {} as Record<DoctorRegistryName, DoctorRegistryResult>;
        for (const name of DOCTOR_REGISTRY_ORDER) {
          registries[name] = e.report.registries[name];
        }
        // existing fields first, so the output stays backward compatible, then
        // the additive fields
        const output: Record<string, unknown> = {
          overallStatus: e.report.overallStatus,
          registries,
          orphanFiles: e.report.orphanFiles,
        };
        if (e.report.aggregateState) {
          output.aggregateState = e.report.aggregateState;
        }
        if (e.report.repairReport) {
          output.repairReport = e.report.repairReport;
        }
        if (e.report.rescanSkipped) {
          output.rescanSkipped = e.report.rescanSkipped;
        }
        output.loaderErrors = e.report.loaderErrors ?? {};
        output.warnings = e.report.warnings;
        output.memberCollisions = e.report.memberCollisions;
        output.keptBundles = e.report.keptBundles ?? [];
        output.lifecycleRefusals = e.report.lifecycleRefusals ?? [];
        if (e.report.lifecycleFindings) {
          output.lifecycleFindings = e.report.lifecycleFindings;
        }
        output.recentTransitions = e.report.recentTransitions.map((t) => ({
          sourcePath: t.source.canonicalPath,
          fromState: t.fromState,
          toState: t.toState,
          reason: t.reason,
          ...(t.previousError ? { previousError: t.previousError } : {}),
        }));
        output.missingExtensions = e.report.missingExtensions;
        if (this.#denoPath) {
          output.denoPath = this.#denoPath;
        }
        console.log(JSON.stringify(output, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDoctorExtensionsRenderer(
  mode: OutputMode,
  options?: DoctorExtensionsRendererOptions,
): DoctorExtensionsRenderer {
  const opts = options ?? {};
  switch (mode) {
    case "json":
      return new JsonDoctorExtensionsRenderer(opts);
    case "log":
      return new LogDoctorExtensionsRenderer(opts);
  }
}
