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
import type { ReactNode } from "react";
import {
  type ConsoleHeldBy,
  heldByLabel,
} from "../../client/host_console_workspaces.ts";
import { EmptyState } from "../../components/EmptyState.tsx";
import { CopyableSnippet, type CopyFn } from "../AuditStates.tsx";

/** A root in auth mode none lets anyone who can reach it manage its workspaces. */
export function AuthNoneBanner() {
  return (
    <div className="host-console-banner" role="note">
      Anyone on this machine can manage these workspaces. Set an auth mode in
      the <span className="mono">host-root</span> repo's{" "}
      <span className="mono">.swamp/serve.yaml</span>.
    </div>
  );
}

export function ListStale() {
  return (
    <div className="host-console-banner host-console-stale" role="status">
      The host's workspaces could not be read just now, so this is the last list
      read. The console tries again every few seconds.
    </div>
  );
}

export function EmptyWorkspaces({ copy }: { copy: CopyFn }) {
  return (
    <div className="panel host-console-empty">
      <EmptyState title="No workspaces yet">
        Run <span className="mono">swamp serve --via-host</span>{" "}
        in a repo to serve it here, at{" "}
        <span className="mono">/w/&lt;name&gt;</span>. It runs while that
        terminal stays open. Or create an empty one with New workspace.
      </EmptyState>
      <CopyableSnippet
        code="swamp serve --via-host"
        label="Command"
        copy={copy}
      />
    </div>
  );
}

// keyed by the type, so a new Held by value fails the type check until it has a line
const HELD_BY_MEANINGS: Record<ConsoleHeldBy, ReactNode> = {
  terminal: (
    <>
      started by{" "}
      <span className="mono">swamp serve --via-host</span>; it stops when that
      terminal exits.
    </>
  ),
  stopped_by_terminal: (
    <>
      its <span className="mono">swamp serve --via-host</span>{" "}
      was stopped with Ctrl-C.
    </>
  ),
  terminal_closed: "its terminal exited, so the host stopped it.",
  background: "runs until suspended.",
  not_running: "suspended, being removed, or not yet started by the host.",
};

const UNKNOWN_MEANING = "the host could not read its wanted or status file.";

export function HeldByLegend() {
  const lines: [ConsoleHeldBy | null, ReactNode][] = [
    ...(Object.entries(HELD_BY_MEANINGS) as [ConsoleHeldBy, ReactNode][]),
    [null, UNKNOWN_MEANING],
  ];
  return (
    <ul>
      {lines.map(([heldBy, meaning]) => (
        <li key={heldBy ?? "unknown"}>
          <strong>{`${heldByLabel(heldBy)}:`}</strong> {meaning}
        </li>
      ))}
      <li>
        <strong>Stopping:</strong>{" "}
        being suspended or removed, and its serve has not exited yet.
      </li>
      <li>Keep running turns a terminal workspace into a background one.</li>
    </ul>
  );
}

export function ListUnreadable() {
  return (
    <div className="panel host-console-empty" role="alert">
      <EmptyState title="The host's workspaces could not be read">
        The console tries again every few seconds.
      </EmptyState>
    </div>
  );
}
