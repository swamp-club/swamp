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
    <div className="host-console-banner" role="status">
      The host's workspaces could not be read just now, so this is the last list
      read. The console tries again every few seconds.
    </div>
  );
}

export function EmptyWorkspaces({ copy }: { copy: CopyFn }) {
  return (
    <div className="panel host-console-empty">
      <EmptyState title="No workspaces yet">
        Run <span className="mono">swamp serve</span>{" "}
        in a repo to serve it here, at{" "}
        <span className="mono">/w/&lt;name&gt;</span>. It runs while that
        terminal stays open. Or create an empty one with New workspace.
      </EmptyState>
      <CopyableSnippet code="swamp serve" label="Command" copy={copy} />
    </div>
  );
}

/** the words match heldByLabel and the Keep running action */
export function HeldByLegend() {
  return (
    <p className="host-console-note">
      Terminal: started by{" "}
      <span className="mono">swamp serve</span>; it stops when that terminal
      exits. Stopped by its terminal: its{" "}
      <span className="mono">swamp serve</span>{" "}
      was stopped with Ctrl-C. Terminal closed: its terminal exited, so the host
      stopped it. Background: runs until suspended. Not running: suspended,
      being removed, or not yet started by the host. Unknown: the host could not
      read its wanted or status file. Keep running turns a terminal workspace
      into a background one.
    </p>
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
