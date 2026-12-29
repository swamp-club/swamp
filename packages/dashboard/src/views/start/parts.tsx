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

import { type ReactNode, useCallback, useRef, useState } from "react";
import { RequestError } from "../../client/stream.ts";
import { copyText } from "../../components/clipboard.ts";
import { CheckIcon, CopyIcon } from "../swampify/SwampifyParts.tsx";
import type { StartClient } from "./client.ts";
import {
  failureStreak,
  type LaunchStep,
  startErrorText,
  toLaunchEvent,
  workspaceChooseError,
} from "./helpers.ts";
import type { StartStatus } from "./types.ts";

export interface ScreenProps {
  status: StartStatus;
  client: StartClient;
  onStatus: (status: StartStatus) => void;
}

export function errorMessage(error: unknown, fallback: string): string {
  const friendly = error instanceof RequestError
    ? startErrorText(error.code)
    : null;
  if (friendly) return friendly;
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Runs one status-returning request at a time and keeps its error.
 */
export function useAction(
  onStatus: (status: StartStatus) => void,
  describeError?: (error: unknown) => string,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async (action: () => Promise<StartStatus>): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        onStatus(await action());
        return true;
      } catch (err) {
        setError(
          describeError
            ? describeError(err)
            : errorMessage(err, "Something went wrong. Try again."),
        );
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onStatus, describeError],
  );
  return { busy, error, run, setError };
}

export function ErrorBox({ message }: { message: string | null }) {
  if (!message) return null;
  return <div className="login-error" role="alert">{message}</div>;
}

export function describeChooseError(err: unknown): string {
  return workspaceChooseError(
    err instanceof RequestError ? err.code : undefined,
    err instanceof Error ? err.message : "",
  );
}

/** The workspace screen below its heading: the past-sessions card comes first. */
export function WorkspaceSections(
  { pastSessions, tabs, workspaces, search, after }: {
    pastSessions: ReactNode;
    tabs?: ReactNode;
    workspaces: ReactNode;
    search?: ReactNode;
    after: ReactNode;
  },
) {
  return (
    <>
      {pastSessions}
      {tabs}
      {workspaces}
      {search}
      {after}
    </>
  );
}

export type WorkspaceTab = "workspaces" | "behaviors";

const WORKSPACE_TABS: [WorkspaceTab, string][] = [
  ["workspaces", "Workspaces"],
  ["behaviors", "Search behaviors"],
];

export const workspaceTabId = (tab: WorkspaceTab) => `start-tab-${tab}`;
export const workspacePanelId = (tab: WorkspaceTab) => `start-panel-${tab}`;

/** The workspace list and behavior search, side by side over one card. */
export function WorkspaceTabs(
  { tab, onChange, searchMounted }: {
    tab: WorkspaceTab;
    onChange: (tab: WorkspaceTab) => void;
    /** The search panel mounts on its first visit; until then nothing to name. */
    searchMounted: boolean;
  },
) {
  return (
    <div className="start-tabs" role="tablist" aria-label="Start page view">
      {WORKSPACE_TABS.map(([key, label]) => (
        <button
          key={key}
          type="button"
          role="tab"
          id={workspaceTabId(key)}
          aria-selected={tab === key}
          aria-controls={key === "behaviors" && !searchMounted
            ? undefined
            : workspacePanelId(key)}
          tabIndex={tab === key ? 0 : -1}
          className={`start-tab${tab === key ? " start-tab-active" : ""}`}
          onClick={() => onChange(key)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") {
              return;
            }
            e.preventDefault();
            const next = key === "workspaces" ? "behaviors" : "workspaces";
            onChange(next);
            document.getElementById(workspaceTabId(next))?.focus();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/**
 * Streams `start.launch` (or `start.resume`), tracking the furthest step and
 * any error. `launch` resolves true once the agent launched. `repeated` is
 * set when no window opened again after a launch that also opened none;
 * `failedBefore` says whether the launch shown on arrival was one.
 */
export function useLaunch(
  client: StartClient,
  onStatus: (s: StartStatus) => void,
  request: "start.launch" | "start.resume" = "start.launch",
  failedBefore = false,
) {
  const [reached, setReached] = useState<LaunchStep | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repeated, setRepeated] = useState(false);
  const lastFailed = useRef(failedBefore);

  // `trustConfirmed` carries the user's trust confirmation with a resume;
  // `start.launch` always does, since only the trust screen sends it.
  const launch = useCallback(async (trustConfirmed = false) => {
    setRunning(true);
    setReached(null);
    setError(null);
    let failed = false;
    try {
      const status = await client.stream<StartStatus>(
        request,
        request === "start.launch" || trustConfirmed
          ? { trustConfirmed: true }
          : undefined,
        (raw) => {
          const event = toLaunchEvent(raw);
          if (!event) return;
          if (event.kind === "error") {
            failed = true;
            setError(event.message);
          } else {
            setReached(event.kind);
          }
        },
      );
      const streak = failureStreak(lastFailed.current, status.launch);
      setRepeated(streak.repeated);
      lastFailed.current = streak.failed;
      onStatus(status);
    } catch (err) {
      failed = true;
      setError(errorMessage(err, "Launch failed."));
    } finally {
      setRunning(false);
      if (!failed) setReached(null);
    }
    return !failed;
  }, [client, onStatus, request]);

  return { launch, running, reached, error, repeated };
}

/** The line under the copy-command steps saying what a launch tried. */
export function LaunchFailureNote({ failure }: { failure?: string }) {
  if (!failure) return null;
  return (
    <p className="start-hint start-copy-failure" role="status">
      {failure}
    </p>
  );
}

/**
 * Streams `start.handoff`: saves the open task's brief for the user's own
 * agent and opens nothing. The page shows the prompt; the person copies it.
 */
export function useHandOff(
  client: StartClient,
  onStatus: (s: StartStatus) => void,
) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handOff = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      onStatus(
        await client.stream<StartStatus>("start.handoff", undefined, () => {}),
      );
      return true;
    } catch (err) {
      setError(errorMessage(err, "The brief couldn't be saved."));
      return false;
    } finally {
      setRunning(false);
    }
  }, [client, onStatus]);
  return { handOff, running, error };
}

export const OWN_AGENT_LABEL = "Use my own agent";

/**
 * The prompt for the user's own agent, with a Copy button and the steps to
 * use it, then the way on to the dashboard.
 */
// No `start.copied` here: that tells the server the named agent is running,
// and a prompt pasted into another agent app is not that.
export function OwnAgentPrompt(
  {
    prompt,
    apiKeyFromEnv,
    dashboardHref,
    dashboardName = "the dashboard",
    initiallyCopied = false,
  }: {
    prompt: string;
    apiKeyFromEnv: boolean;
    dashboardHref?: string;
    dashboardName?: string;
    /** Tests start in the copied state. */
    initiallyCopied?: boolean;
  },
) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">(
    initiallyCopied ? "copied" : "idle",
  );
  const copy = async () => {
    setCopied(await copyText(prompt) ? "copied" : "failed");
  };
  return (
    <div className="start-copy start-own-agent">
      <ol className="start-copy-steps">
        <li>Copy the prompt.</li>
        <li>
          Open your agent app, such as Claude Code, Codex or Zed, and paste it.
          It points the agent at the brief, which says what to do.
        </li>
      </ol>
      <div className="start-command-wrap">
        <pre className="start-command-text">{prompt}</pre>
        <button
          type="button"
          className="start-copy-icon"
          aria-label={copied === "copied" ? "Copied" : "Copy prompt"}
          title={copied === "copied" ? "Copied" : "Copy prompt"}
          onClick={() => void copy()}
        >
          {copied === "copied" ? <CheckIcon /> : <CopyIcon />}
        </button>
      </div>
      {copied === "failed" && (
        <p className="start-hint">
          Couldn't copy automatically. Select the prompt and copy it.
        </p>
      )}
      {apiKeyFromEnv && (
        <p className="start-hint">
          You signed in with{" "}
          <code>SWAMP_API_KEY</code>. Your agent needs it too: make sure it can
          see it, or sign in with <code>swamp auth login</code>.
        </p>
      )}
      {dashboardHref && (
        <div className="start-next">
          <ol className="start-copy-steps" start={3}>
            <li>Once your agent is running, head over to {dashboardName}.</li>
          </ol>
          <a
            className="start-primary start-dashboard-link"
            href={dashboardHref}
          >
            Open {dashboardName}
          </a>
        </div>
      )}
    </div>
  );
}
