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

import {
  keyOfV2DataName,
  type V2CachedOnlyVersion,
  type V2DataNameKey,
  type V2IndexDamagePlan,
  type V2IndexDamageRepair,
  v2SalvageDestination,
} from "../../domain/datastore/v2_index_damage.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

export interface V2SalvagedVersion extends V2DataNameKey {
  version: number;
  destination: string;
}

export interface V2IndexDamageRepairResult {
  repairs: V2IndexDamageRepair[];
  versionsRemoved: number;
  /** copied aside with a manifest before removal, metadata unknown */
  salvaged: V2SalvagedVersion[];
  markersMoved: number;
  unrepairable: V2DataNameKey[];
  cachedOnly: V2CachedOnlyVersion[];
}

export type RepairV2IndexDamageEvent =
  | { kind: "scanning" }
  | {
    kind: "preview";
    repairs: V2IndexDamageRepair[];
    unrepairable: V2DataNameKey[];
    cachedOnly: V2CachedOnlyVersion[];
  }
  /** nothing left to repair: only versions to restore from the cache, and names doctor cannot repair */
  | {
    kind: "restore_needed";
    unrepairable: V2DataNameKey[];
    cachedOnly: V2CachedOnlyVersion[];
  }
  | { kind: "step"; description: string }
  | { kind: "completed"; result: V2IndexDamageRepairResult }
  | { kind: "not_needed" }
  /** the datastore cannot be checked, which does not fail the run */
  | { kind: "skipped"; reason: string }
  | { kind: "error"; error: SwampError };

export interface V2IndexDamageRepairOps {
  scan: () => Promise<V2IndexDamagePlan>;
  /** resolves to the version the marker names afterwards, null when it names none */
  repair: (repair: V2IndexDamageRepair) => Promise<number | null>;
}

export interface RepairV2IndexDamageDeps {
  /** why this datastore cannot be checked, when it cannot */
  unsupported?: string;
  /** where salvaged versions go, when salvage was asked for */
  salvageDir?: string;
  scan: () => Promise<V2IndexDamagePlan>;
  /** why nothing may be written now (a running serve, unpushed writes, a migration or move), else undefined */
  writeRefusal: () => Promise<string | undefined>;
  /** releases the locks and pushes in a finally, as the unreadable-versions repair does */
  underModelLocks: <T>(
    models: ReadonlyArray<{ modelType: string; modelId: string }>,
    fn: (ops: V2IndexDamageRepairOps) => Promise<T>,
  ) => Promise<T>;
}

/** unlisted objects are left as orphans */
export async function* repairV2IndexDamage(
  _ctx: LibSwampContext,
  deps: RepairV2IndexDamageDeps,
  options: { confirm: boolean },
): AsyncGenerator<RepairV2IndexDamageEvent> {
  yield* withGeneratorSpan(
    "swamp.doctor.datastores.repair.v2_index_damage",
    {},
    (async function* () {
      if (deps.unsupported !== undefined) {
        yield { kind: "skipped", reason: deps.unsupported };
        return;
      }
      yield { kind: "scanning" };
      let planned: V2IndexDamagePlan;
      try {
        planned = await deps.scan();
      } catch (err) {
        // nothing was written, and the later repair stages must still run
        yield {
          kind: "skipped",
          reason: `the v2 index could not be read (${
            err instanceof Error ? err.message : String(err)
          })`,
        };
        return;
      }
      const cachedOnly = [...(planned.cachedOnly ?? [])];
      if (
        planned.repairs.length === 0 && planned.unrepairable.length === 0 &&
        cachedOnly.length === 0
      ) {
        yield { kind: "not_needed" };
        return;
      }
      if (planned.repairs.length === 0 && cachedOnly.length > 0) {
        yield {
          kind: "restore_needed",
          unrepairable: [...planned.unrepairable],
          cachedOnly,
        };
        return;
      }
      if (!options.confirm || planned.repairs.length === 0) {
        yield {
          kind: "preview",
          repairs: [...planned.repairs],
          unrepairable: [...planned.unrepairable],
          cachedOnly,
        };
        return;
      }
      const refusal = await deps.writeRefusal();
      if (refusal !== undefined) {
        yield {
          kind: "error",
          error: { code: "v2_index_damage_repair_refused", message: refusal },
        };
        return;
      }
      yield {
        kind: "step",
        description:
          `Repairing ${planned.repairs.length} data name(s) the v2 index lists out of step`,
      };
      const models = [
        ...new Map(
          planned.repairs.map((r) => [
            `${r.modelType}\0${r.modelId}`,
            { modelType: r.modelType, modelId: r.modelId },
          ]),
        ).values(),
      ];
      let versionsRemoved = 0;
      const salvaged: V2SalvagedVersion[] = [];
      try {
        const { done, unchanged } = await deps.underModelLocks(
          models,
          async (ops) => {
            // re-planned under the locks: no new names or removals; the latest target comes from the fresh scan
            const now = new Map(
              (await ops.scan()).repairs.map((r) => [keyOfV2DataName(r), r]),
            );
            const done: V2IndexDamageRepair[] = [];
            const unchanged: V2DataNameKey[] = [];
            for (const previewed of planned.repairs) {
              const current = now.get(keyOfV2DataName(previewed));
              if (current === undefined) continue;
              const listed = new Set(previewed.removeVersions);
              const { salvageVersions = [], ...rest } = current;
              const salvage = salvageVersions.filter((s) =>
                listed.has(s.version)
              );
              const repair: V2IndexDamageRepair = {
                ...rest,
                removeVersions: rest.removeVersions.filter((v) =>
                  listed.has(v)
                ),
                ...(salvage.length > 0 ? { salvageVersions: salvage } : {}),
              };
              if (
                repair.removeVersions.length === 0 &&
                repair.latestFrom === repair.becomesLatest
              ) continue;
              // counted first: a repair that fails may have removed them already
              versionsRemoved += repair.removeVersions.length;
              if (salvage.length > 0 && deps.salvageDir === undefined) {
                throw new Error(
                  "Internal error: a repair names versions to salvage, but no salvage directory was given",
                );
              }
              for (const s of salvage) {
                salvaged.push({
                  modelType: repair.modelType,
                  modelId: repair.modelId,
                  dataName: repair.dataName,
                  version: s.version,
                  destination: v2SalvageDestination(
                    deps.salvageDir!,
                    repair,
                    s.version,
                  ),
                });
              }
              const latest = await ops.repair(repair);
              if (latest === repair.becomesLatest) done.push(repair);
              else {
                unchanged.push({
                  modelType: repair.modelType,
                  modelId: repair.modelId,
                  dataName: repair.dataName,
                });
              }
            }
            return { done, unchanged };
          },
        );
        yield {
          kind: "completed",
          result: {
            repairs: done,
            versionsRemoved,
            salvaged,
            markersMoved: done.filter((r) => r.latestFrom !== r.becomesLatest)
              .length,
            unrepairable: [...planned.unrepairable, ...unchanged],
            cachedOnly,
          },
        };
      } catch (err) {
        yield {
          kind: "error",
          error: failure(err, versionsRemoved, salvaged.length),
        };
      }
    })(),
  );
}

function failure(
  err: unknown,
  versionsRemoved: number,
  versionsSalvaged: number,
): SwampError {
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: "v2_index_damage_repair_failed",
    message: `Could not repair the v2 index damage: ${message}. Up to ` +
      `${versionsRemoved} unreadable version(s) were removed before the ` +
      `failure${
        versionsSalvaged > 0
          ? `, each of up to ${versionsSalvaged} salvaged one only after its copy was written`
          : ""
      }. Run 'swamp doctor datastores --repair' again to preview ` +
      `what is left.`,
    cause: err instanceof Error ? err : undefined,
  };
}
