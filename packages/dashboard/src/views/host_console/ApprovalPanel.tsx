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
  approvalTimeLeft,
  type ConsoleApproval,
  type ConsoleWorkspace,
  type ConsoleWorkspaceDetail,
  currentDetail,
  pendingChange,
  shownState,
} from "../../client/host_console_workspaces.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { CopyButton } from "./CopyButton.tsx";

function Frame({ children }: { children: ReactNode }) {
  return (
    <section
      className="host-console-approval"
      aria-labelledby="host-console-approval-title"
    >
      <h3 id="host-console-approval-title">Needs approval</h3>
      {children}
    </section>
  );
}

function LiveCode(
  { name, approval, left, copy }: {
    name: string;
    approval: ConsoleApproval;
    left: string;
    copy: CopyFn;
  },
) {
  const { code, url, host, link } = approval;
  return (
    <Frame>
      <p>
        <strong className="mono">{name}</strong>{" "}
        needs an OAuth client before it can start. Approve the request that
        shows this code:
      </p>
      <div className="host-console-approval-code">
        <code>{code}</code>
        <CopyButton key={code} text={code} label="Copy code" copy={copy} />
        {link !== null && (
          <a
            className="btn-sm host-console-primary"
            href={link}
            target="_blank"
            rel="noopener noreferrer"
          >
            Approve on {host}
          </a>
        )}
        <span className="host-console-since">{left} left</span>
      </div>
      {link === null && (
        <p>
          The approval page is on{" "}
          <strong className="mono">{host}</strong>, which is not the host's own
          sign-in provider, so it is not a link here. Open it only if you trust
          that site:{" "}
          <span className="mono host-console-approval-url">{url}</span>
        </p>
      )}
      <p className="host-console-approval-note">
        The client is registered on the account signed in to {host}{" "}
        in the browser that approves it, which may not be the account you use
        here.
      </p>
    </Frame>
  );
}

/** a workspace's first-time OAuth setup, for a caller the root lets finish it */
export function ApprovalPanel(
  { workspace, detail, copy, now }: {
    workspace: ConsoleWorkspace;
    detail: ConsoleWorkspaceDetail | null;
    copy: CopyFn;
    /** epoch ms the time left is counted from */
    now: number;
  },
) {
  if (
    pendingChange(workspace) !== null ||
    shownState(workspace) !== "needs_approval"
  ) return null;
  if (workspace.allowed?.approve !== true) {
    return (
      <Frame>
        <p>
          It waits for someone to approve its first-time OAuth setup. Ask one of
          the root's admins to open this page and approve it.
        </p>
      </Frame>
    );
  }
  const approval = currentDetail(workspace, detail)?.approval ?? null;
  if (approval === null) {
    return (
      <Frame>
        <p>Reading its code…</p>
      </Frame>
    );
  }
  const left = approvalTimeLeft(approval, now);
  if (left === null) {
    return (
      <Frame>
        <p>The code has expired. The next one appears here shortly.</p>
      </Frame>
    );
  }
  return (
    <LiveCode
      name={workspace.name}
      approval={approval}
      left={left}
      copy={copy}
    />
  );
}
