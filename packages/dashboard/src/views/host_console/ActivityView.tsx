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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useCallback, useEffect, useState } from "react";
import { classifyAuditError } from "../../client/audit_state.ts";
import {
  type ConsoleActivity,
  readConsoleActivity,
} from "../../client/host_console_activity.ts";
import { requestErrorInfo } from "../../client/stream.ts";
import { EmptyState } from "../../components/EmptyState.tsx";
import { formatCount, formatShortDateTime } from "../../lib/format.ts";
import { EventRow } from "../ActivityEventRow.tsx";
import { AUDIT_COLUMNS, AuditDeniedState } from "../AuditStates.tsx";

export type ActivityRead =
  | { readonly kind: "loading" }
  | { readonly kind: "denied"; readonly message: string | null }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "read"; readonly activity: ConsoleActivity };

type Request = (
  type: string,
  payload?: Record<string, unknown>,
) => Promise<unknown>;

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== ""
    ? error.message
    : "The request failed.";
}

export function activityReadOfError(error: unknown): ActivityRead {
  return classifyAuditError(requestErrorInfo(error)?.code) === "denied"
    ? { kind: "denied", message: messageOf(error) }
    : { kind: "failed", message: messageOf(error) };
}

function Feed({ activity }: { activity: ConsoleActivity }) {
  if (activity.events.length === 0 && activity.truncated) {
    return (
      <EmptyState title="No workspace changes or sign-ins in the part of the last 24 hours the root read">
        The root's audit log holds more events than it reads for one request, so
        earlier changes may not be shown.
      </EmptyState>
    );
  }
  if (activity.events.length === 0) {
    return (
      <EmptyState title="No workspace changes or sign-ins in the last 24 hours">
        A root that keeps no audit log records nothing to show here. Set one in
        host-root's own .swamp/serve.yaml.
      </EmptyState>
    );
  }
  return (
    <>
      {activity.truncated
        ? (
          <p className="host-console-note">
            Showing the newest {formatCount(activity.events.length)}{" "}
            events; this window holds more.
          </p>
        )
        : activity.total > activity.events.length && (
          <p className="host-console-note">
            Showing the newest {formatCount(activity.events.length)} of{" "}
            {formatCount(activity.total)} events in this window.
          </p>
        )}
      <div className="act-feed host-console-feed">
        <div className="act-row-grid act-feed-head" aria-hidden="true">
          {AUDIT_COLUMNS.map((c, i) => <span key={i}>{c}</span>)}
        </div>
        <div className="act-feed-body">
          {activity.events.map((event) => (
            <EventRow key={event.id} event={event} />
          ))}
        </div>
      </div>
    </>
  );
}

export function ActivityView(
  { read, onRefresh }: { read: ActivityRead; onRefresh: () => void },
) {
  return (
    <>
      <div className="page-header">
        <h1>Activity</h1>
        <button
          type="button"
          className="btn-sm"
          onClick={onRefresh}
          disabled={read.kind === "loading"}
        >
          Refresh
        </button>
      </div>
      <p className="host-console-note">
        Workspace changes and sign-ins on this host's root
        {read.kind === "read"
          ? ` since ${formatShortDateTime(read.activity.since)}`
          : " in the last 24 hours"}. A terminal's swamp serve --via-host starts
        its workspace without a request to the root, so that start is not here.
      </p>
      {read.kind === "loading"
        ? <div className="loading">Loading</div>
        : read.kind === "denied"
        ? <AuditDeniedState message={read.message} />
        : read.kind === "failed"
        ? (
          <p className="host-console-gone">
            The activity could not be read just now: {read.message}
          </p>
        )
        : <Feed activity={read.activity} />}
    </>
  );
}

/** reads the root's audit log when it opens and on Refresh; it does not poll */
export function ActivityPage({ request }: { request: Request }) {
  const [read, setRead] = useState<ActivityRead>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let current = true;
    setRead({ kind: "loading" });
    readConsoleActivity(request, Date.now()).then(
      (activity) => {
        if (current) setRead({ kind: "read", activity });
      },
      (error) => {
        if (current) setRead(activityReadOfError(error));
      },
    );
    return () => {
      current = false;
    };
  }, [request, generation]);
  const onRefresh = useCallback(() => setGeneration((n) => n + 1), []);
  return <ActivityView read={read} onRefresh={onRefresh} />;
}
