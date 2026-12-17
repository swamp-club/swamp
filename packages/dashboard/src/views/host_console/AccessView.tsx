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
import {
  type ConsoleAccess,
  type ConsoleGrant,
  parseConsoleAccess,
} from "../../client/host_console_access.ts";
import { EmptyState } from "../../components/EmptyState.tsx";
import type { CopyFn } from "../AuditStates.tsx";
import { CopyButton } from "./CopyButton.tsx";

export type AccessRead =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "read"; readonly access: ConsoleAccess };

/** fixed text: nothing from a reply reaches a command the operator copies */
export const ACCESS_COMMANDS: readonly {
  readonly command: string;
  readonly what: string;
}[] = [
  { command: "swamp access grant list", what: "List every grant on the root" },
  {
    command: "swamp access grant create --help",
    what: "Grant actions on workspace:<name>, a prefix ending in *, or *",
  },
  {
    command: "swamp access grant revoke --help",
    what: "Revoke a grant by its ID",
  },
];

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== ""
    ? error.message
    : "The request failed.";
}

function GrantTable(
  { grants, label }: { grants: readonly ConsoleGrant[]; label: string },
) {
  return (
    <div className="table-wrap">
      <table className="data-table host-console-table" aria-label={label}>
        <thead>
          <tr>
            <th>Subject</th>
            <th>Effect</th>
            <th>Actions</th>
            <th>Only when</th>
            <th>Grant</th>
          </tr>
        </thead>
        <tbody>
          {grants.map((grant) => (
            <tr key={grant.id}>
              <td>
                <span className="mono">{grant.subject}</span>
                {grant.subjectName !== null && (
                  <span className="host-console-reason">
                    {grant.subjectName}
                  </span>
                )}
              </td>
              <td>
                {grant.effect === "deny"
                  ? <strong className="host-console-deny">Deny</strong>
                  : "Allow"}
              </td>
              <td className="mono">{grant.actions.join(", ")}</td>
              <td>
                {grant.condition !== null && (
                  <code className="mono">{grant.condition}</code>
                )}
                {grant.methods.length > 0 && (
                  <span className="host-console-reason">
                    Methods: {grant.methods.join(", ")}
                  </span>
                )}
                {grant.condition === null && grant.methods.length === 0 &&
                  "Always"}
              </td>
              <td className="mono host-console-reason">{grant.id}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Grants({ access }: { access: ConsoleAccess }) {
  return (
    <>
      <section className="panel host-console-host" aria-label="Root admins">
        <div className="panel-header">
          <div className="panel-title">Root admins</div>
        </div>
        <p className="host-console-note">
          Admin on access:* passes every workspace check with no workspace
          grant, and only root admins suspend or resume a workspace that is
          someone's own repo.
        </p>
        {access.rootAdmins.length === 0
          ? (
            <p className="host-console-note">
              No grant of admin on access:*.
            </p>
          )
          : <GrantTable grants={access.rootAdmins} label="Root admins" />}
      </section>
      {access.workspaces.length === 0
        ? <EmptyState title="No grants on workspaces" />
        : access.workspaces.map(({ pattern, grants }) => (
          <section
            key={pattern}
            className="panel host-console-host"
            aria-label={`workspace:${pattern}`}
          >
            <div className="panel-header">
              <div className="panel-title mono">workspace:{pattern}</div>
            </div>
            <GrantTable grants={grants} label={`workspace:${pattern}`} />
          </section>
        ))}
    </>
  );
}

export function AccessView(
  { read, copy, onRefresh }: {
    read: AccessRead;
    copy: CopyFn;
    onRefresh: () => void;
  },
) {
  return (
    <>
      <div className="page-header">
        <h1>Access</h1>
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
        The root's grants that reach its workspaces. This lists grants; it does
        not work out who is finally allowed, since a deny or a condition can
        change that.
      </p>
      {read.kind === "loading"
        ? <div className="loading">Loading</div>
        : read.kind === "failed"
        ? (
          <p className="host-console-gone">
            The grants could not be read just now: {read.message}
          </p>
        )
        : <Grants access={read.access} />}
      <section className="panel host-console-host" aria-label="Commands">
        <div className="panel-header">
          <div className="panel-title">Change grants</div>
        </div>
        <p className="host-console-note">
          This page does not change grants. Run these in host-root, the root's
          own repo, on the host's machine.
        </p>
        <ul className="host-console-commands">
          {ACCESS_COMMANDS.map(({ command, what }) => (
            <li key={command}>
              <code className="mono">{command}</code>
              <span className="host-console-reason">{what}</span>
              <CopyButton text={command} label="Copy" copy={copy} />
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** reads access.grant.list when it opens and on Refresh; it does not poll */
export function AccessPage(
  { request, copy }: {
    request: (type: string) => Promise<unknown>;
    copy: CopyFn;
  },
) {
  const [read, setRead] = useState<AccessRead>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let current = true;
    setRead({ kind: "loading" });
    request("access.grant.list").then(
      (payload) => {
        if (!current) return;
        const access = parseConsoleAccess(payload);
        setRead(
          access === null
            ? { kind: "failed", message: "The reply held no grant list." }
            : { kind: "read", access },
        );
      },
      (error) => {
        if (current) setRead({ kind: "failed", message: messageOf(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [request, generation]);
  const onRefresh = useCallback(() => setGeneration((n) => n + 1), []);
  return <AccessView read={read} copy={copy} onRefresh={onRefresh} />;
}
