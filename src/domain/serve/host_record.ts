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

import { z } from "zod";

export const HOST_STARTED_BY = ["detached", "daemon", "foreground"] as const;
export type HostStartedBy = typeof HOST_STARTED_BY[number];
/** set by the unit swamp serve host daemon enable installs; advisory, like the record */
export const HOST_STARTED_BY_VARIABLE = "SWAMP_SERVE_HOST_STARTED_BY";

export const HOST_STATES = [
  "starting",
  "listening",
  "stopping",
  "stopped",
] as const;
export type HostState = typeof HOST_STATES[number];

/** the host runs a workspace only while its owner holds the owner lock, with the owner's environment file */
export const ATTACHED_START_CAPABILITY = "attached-start";

export const HOST_STOP_REASONS = ["stop", "restart"] as const;
export type HostStopReason = typeof HOST_STOP_REASONS[number];

export interface HostRecordFields {
  readonly pid: number;
  /** absent where the process's start time cannot be read */
  readonly processStart?: string;
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly address: string;
  readonly startedBy: HostStartedBy;
  readonly state: HostState;
  /** present exactly when state is stopping or stopped */
  readonly stopReason?: HostStopReason;
}

const stopsWithReason = (state: HostState): boolean =>
  state === "stopping" || state === "stopped";

// unknown keys are dropped, not refused, so a newer host's record still reads
const HostRecordSchema = z.object({
  pid: z.number().int().positive(),
  processStart: z.string().min(1).optional(),
  version: z.string().min(1),
  capabilities: z.array(z.string()),
  address: z.string().min(1),
  startedBy: z.enum(HOST_STARTED_BY),
  state: z.enum(HOST_STATES),
  stopReason: z.enum(HOST_STOP_REASONS).optional(),
}).refine(
  (record) =>
    stopsWithReason(record.state) === (record.stopReason !== undefined),
  { message: "stopReason is given with stopping or stopped, and only then" },
);

export type HostRecordParse =
  | { readonly kind: "parsed"; readonly record: HostRecord }
  | { readonly kind: "invalid"; readonly reason: string };

/** what a client can learn of a process from its pid */
export interface HostProcessProbe {
  readonly present: boolean;
  readonly zombie?: boolean;
  /** absent where it cannot be read */
  readonly startTime?: string;
}

/** stale: the host died, in whatever state its record was left */
export type HostRecordLiveness = "live" | "stopped" | "stale";

/** what a host says of itself in the state folder; .host-lock, not this, decides that one runs */
export class HostRecord {
  private constructor(readonly fields: HostRecordFields) {}

  static starting(
    fields: Omit<HostRecordFields, "state" | "stopReason">,
  ): HostRecord {
    return HostRecord.of({ ...fields, state: "starting" });
  }

  static parse(text: string): HostRecordParse {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { kind: "invalid", reason: `not JSON: ${reason}` };
    }
    const parsed = HostRecordSchema.safeParse(value);
    if (!parsed.success) {
      return {
        kind: "invalid",
        reason: parsed.error.issues.map((issue) =>
          issue.path.length === 0
            ? issue.message
            : `${issue.path.join(".")}: ${issue.message}`
        ).join("; "),
      };
    }
    return {
      kind: "parsed",
      record: new HostRecord(withoutUndefined(parsed.data)),
    };
  }

  private static of(fields: HostRecordFields): HostRecord {
    return new HostRecord(
      withoutUndefined(HostRecordSchema.parse(fields)),
    );
  }

  get state(): HostState {
    return this.fields.state;
  }

  get stopReason(): HostStopReason | undefined {
    return this.fields.stopReason;
  }

  listening(): HostRecord {
    if (this.fields.state !== "starting") {
      throw new Error(
        `A host record in state ${this.fields.state} cannot become listening`,
      );
    }
    return HostRecord.of({ ...this.fields, state: "listening" });
  }

  stopping(reason: HostStopReason): HostRecord {
    if (this.fields.state === "stopped") {
      throw new Error("A stopped host record cannot become stopping");
    }
    return HostRecord.of({
      ...this.fields,
      state: "stopping",
      stopReason: reason,
    });
  }

  stopped(reason: HostStopReason): HostRecord {
    return HostRecord.of({
      ...this.fields,
      state: "stopped",
      stopReason: reason,
    });
  }

  /**
   * a present pid whose start time cannot be compared counts as the host's,
   * as a held lock would; only a gone pid or another start time is stale
   */
  judge(probe: (pid: number) => HostProcessProbe): HostRecordLiveness {
    if (this.fields.state === "stopped") return "stopped";
    const process = probe(this.fields.pid);
    if (!process.present || process.zombie === true) return "stale";
    const recorded = this.fields.processStart;
    if (
      recorded !== undefined && process.startTime !== undefined &&
      recorded !== process.startTime
    ) {
      return "stale";
    }
    return "live";
  }

  toJson(): string {
    return `${JSON.stringify(this.fields, null, 2)}\n`;
  }
}

function withoutUndefined(fields: HostRecordFields): HostRecordFields {
  const { processStart, stopReason, ...rest } = fields;
  return {
    ...rest,
    capabilities: [...fields.capabilities],
    ...(processStart !== undefined ? { processStart } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
}
