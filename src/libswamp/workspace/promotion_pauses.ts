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

import { UserError } from "../../domain/errors.ts";
import type {
  PendingPause,
  PromotionRecord,
} from "../../domain/promotion/promotion_record.ts";
import {
  type IncomparableReason,
  type PromotionItemRef,
  type PromotionListing,
  PromotionRefusedError,
  type PromotionServer,
} from "./promotion_server.ts";

/** the record of one workspace on one server */
export interface PromotionRecordWriter {
  update(change: (record: PromotionRecord) => void): Promise<void>;
}

export type PauseOutcome =
  | "paused"
  | "already_paused"
  | "no_schedule"
  /** another workflow has the name now */
  | "replaced"
  /** not known to be paused, so it stays pending */
  | "kept";

export type PauseKeptReason = IncomparableReason | "not_listed" | "refused";

export interface SettledPause {
  readonly workflow: string;
  readonly outcome: PauseOutcome;
  /** null unless kept */
  readonly reason: PauseKeptReason | null;
  /** the serve's code, when it refused a read */
  readonly code: string | null;
}

export type PauseServer = Pick<
  PromotionServer,
  "listWorkflows" | "readSchedule" | "listSchedules" | "pauseSchedule"
>;

/** throws when a schedule that is running cannot be paused, or the connection is lost */
export async function settlePendingPauses(
  server: PauseServer,
  record: PromotionRecordWriter,
  pauses: readonly PendingPause[],
  reason: string,
): Promise<SettledPause[]> {
  if (pauses.length === 0) return [];
  const listing = await unlessRefused(() => server.listWorkflows());
  const settled: SettledPause[] = [];
  for (const pause of pauses) {
    const { workflow } = pause;
    const found = await look(server, listing, pause);
    const kept = found.outcome === "kept";
    if (!kept) {
      if (found.outcome === "paused") {
        await pauseNow(server, found.ref, workflow, reason);
      }
      await record.update((r) => r.settlePendingPause(pause));
    }
    settled.push({
      workflow,
      outcome: found.outcome,
      reason: kept ? found.reason : null,
      code: kept ? found.code : null,
    });
  }
  return settled;
}

type Refused = { readonly refused: string | null };

type Found =
  | { readonly outcome: "already_paused" | "no_schedule" | "replaced" }
  | { readonly outcome: "paused"; readonly ref: PromotionItemRef }
  | {
    readonly outcome: "kept";
    readonly reason: PauseKeptReason;
    readonly code: string | null;
  };

async function look(
  server: PauseServer,
  listing: PromotionListing<PromotionItemRef> | Refused,
  { workflow, serverWorkflowId }: PendingPause,
): Promise<Found> {
  const keep = (reason: PauseKeptReason, code: string | null = null): Found => (
    { outcome: "kept", reason, code }
  );
  if ("refused" in listing) return keep("refused", listing.refused);
  // by id first: a renamed workflow still has the schedule
  const ref = listing.items.find(({ id }) => id === serverWorkflowId);
  if (ref === undefined) {
    const named = listing.items.some(({ name }) => name === workflow);
    // a listing hides what the caller may not read, so absence proves nothing
    return named && !listing.duplicated.has(workflow)
      ? { outcome: "replaced" }
      : keep("not_listed");
  }
  const read = await unlessRefused(() => server.readSchedule(ref));
  if ("refused" in read) return keep("refused", read.refused);
  if (!read.ok) return keep(read.reason);
  if (read.schedule === undefined) return { outcome: "no_schedule" };
  const schedules = await unlessRefused(() => server.listSchedules());
  if ("refused" in schedules) return keep("refused", schedules.refused);
  return schedules.some(({ workflowId, paused }) =>
      workflowId === ref.id && paused
    )
    ? { outcome: "already_paused" }
    : { outcome: "paused", ref };
}

async function unlessRefused<T extends object>(
  read: () => Promise<T>,
): Promise<T | Refused> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof PromotionRefusedError)) throw error;
    return { refused: error.code ?? null };
  }
}

async function pauseNow(
  server: PauseServer,
  ref: PromotionItemRef,
  workflow: string,
  reason: string,
): Promise<void> {
  try {
    await server.pauseSchedule(ref, reason);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    throw new UserError(
      `The schedule of workflow "${workflow}" may be running on the server, since an earlier promote sent it and did not pause it, and it could not be paused now. Nothing was sent. ${error.message}`,
      error.code,
    );
  }
}

/** throws, dropping none, when one is not pending */
export function dropPauses(
  record: PromotionRecord,
  workflows: readonly string[],
): void {
  const pending = new Set(
    record.pendingPauses.map(({ workflow }) => workflow),
  );
  const unknown = workflows.filter((workflow) => !pending.has(workflow));
  if (unknown.length > 0) {
    throw new UserError(
      `No pause is pending for ${
        unknown.map((workflow) => `"${workflow}"`).join(", ")
      }, so nothing was dropped or sent.`,
      "pause_not_pending",
    );
  }
  for (const workflow of workflows) record.dropPendingPause(workflow);
}
