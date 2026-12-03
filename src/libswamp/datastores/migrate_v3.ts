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

import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export type MigrateV3Action = "rehearse" | "cutover" | "revert";

export interface MigrateV3Counts {
  readonly moved: Readonly<Record<string, number>>;
  readonly excluded: Readonly<Record<string, number>>;
}

export interface MigrateV3RehearseData {
  readonly action: "rehearse";
  readonly runId: string;
  readonly targetPath: string;
  readonly counts: MigrateV3Counts;
  readonly refusals: readonly string[];
  readonly versions: number;
  readonly records: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly walkMs: number;
  readonly buildMs: number;
  readonly verifyMs: number;
}

export interface MigrateV3CutoverData {
  readonly action: "cutover";
  readonly runId: string;
  readonly targetPath: string;
  readonly counts: MigrateV3Counts;
  readonly versions: number;
  readonly records: number;
  readonly changedSinceRehearsal: number;
  readonly freezeMs: number;
}

export interface MigrateV3RevertData {
  readonly action: "revert";
  readonly runId: string;
  readonly restored: number;
  readonly v3SetAside?: string;
}

export type MigrateV3Data =
  | MigrateV3RehearseData
  | MigrateV3CutoverData
  | MigrateV3RevertData;

export type MigrateV3Event =
  | {
    kind: "started";
    action: MigrateV3Action;
    runId: string;
    v2Root: string;
    targetPath?: string;
  }
  | { kind: "completed"; data: MigrateV3Data }
  | { kind: "error"; error: SwampError };

export interface MigrateV3Input {
  readonly action: MigrateV3Action;
  readonly runId: string;
  readonly v2Root: string;
  readonly targetPath?: string;
}

export interface MigrateV3Deps {
  readonly rehearse: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3RehearseData, "action">>;
  readonly cutover: (
    signal: AbortSignal,
  ) => Promise<Omit<MigrateV3CutoverData, "action">>;
  readonly revert: () => Promise<Omit<MigrateV3RevertData, "action">>;
}

export async function* datastoreMigrateV3(
  ctx: LibSwampContext,
  deps: MigrateV3Deps,
  input: MigrateV3Input,
): AsyncIterable<MigrateV3Event> {
  yield* withGeneratorSpan(
    "swamp.datastore.migrate_v3",
    { "swamp.datastore.migrate_v3.action": input.action },
    (async function* () {
      yield {
        kind: "started" as const,
        action: input.action,
        runId: input.runId,
        v2Root: input.v2Root,
        ...(input.targetPath !== undefined
          ? { targetPath: input.targetPath }
          : {}),
      };
      switch (input.action) {
        case "rehearse":
          yield {
            kind: "completed" as const,
            data: {
              action: "rehearse" as const,
              ...(await deps.rehearse(ctx.signal)),
            },
          };
          return;
        case "cutover":
          yield {
            kind: "completed" as const,
            data: {
              action: "cutover" as const,
              ...(await deps.cutover(ctx.signal)),
            },
          };
          return;
        case "revert":
          yield {
            kind: "completed" as const,
            data: { action: "revert" as const, ...(await deps.revert()) },
          };
          return;
      }
    })(),
  );
}
