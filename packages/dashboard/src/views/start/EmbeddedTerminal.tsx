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

import { pickMessage } from "./shell_word.ts";
import { shellWord, workflowRerun } from "./shell_word.ts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import type { StartClient } from "./client.ts";
import {
  type ActiveRun,
  agentActivity,
  QUIET_AFTER_MS,
} from "./agent_activity.ts";
import { isAskingQuestion } from "./agent_question.ts";
import {
  furthestRunning,
  laterStep,
  type LookStep,
  lookSteps,
} from "./look_steps.ts";
import type { StartStatus, SwampifyProgress } from "./types.ts";
import { readSizeFrame, TerminalSizer } from "./terminal_size.ts";
import { TrustPrompt } from "./trust_prompt.ts";
import { copyText } from "../../components/clipboard.ts";

type TerminalState = "connecting" | "running" | "exited" | "lost";

/** output this soon after a key press is its echo */
const ECHO_WINDOW_MS = 500;
const ACTIVITY_POLL_MS = 5000;

/** the agent's terminal, running on this machine and drawn in the page */
export function EmbeddedTerminal(
  {
    client,
    name,
    onFirstInput,
    onTrustPrompt,
    onExit,
    typeRef,
    trustRef,
    runs,
  }: {
    client: StartClient;
    name: string;
    /** swamp's runs in progress, read for the whole launched screen */
    runs: ActiveRuns;
    /** called once, on the first keystroke sent to the agent */
    onFirstInput?: () => void;
    /** called when the agent's process ends */
    onExit?: () => void;
    /** called as the agent's folder trust prompt appears and goes */
    onTrustPrompt?: (asking: boolean) => void;
    /** set while connected: types a message to the agent and submits it */
    typeRef?: { current: ((text: string) => void) | null };
    /** set while connected: answers Yes to the trust prompt, if it is open */
    trustRef?: { current: (() => void) | null };
  },
) {
  const firstInput = useRef(onFirstInput);
  firstInput.current = onFirstInput;
  const trustPrompt = useRef(onTrustPrompt);
  trustPrompt.current = onTrustPrompt;
  const exited = useRef(onExit);
  exited.current = onExit;
  const screen = useRef<HTMLDivElement | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<TerminalState>("connecting");
  const [exitCode, setExitCode] = useState<number | null>(null);
  // when the agent last wrote, when this stretch of its work began, and
  // whether its screen shows a question
  const activity = useRef({
    lastOutputAt: 0,
    workingSince: 0,
    inputAt: 0,
    asking: false,
  });
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (state !== "running") return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [state]);

  useEffect(() => {
    const el = host.current;
    const box = screen.current;
    if (!el || !box) return;
    let disposed = false;
    let cleanup = () => {};
    // xterm measures the cell from the font it draws with; measuring before
    // the web font loads misaligns every box-drawing character
    const fonts = Promise.all([
      document.fonts.load('13px "JetBrains Mono"'),
      document.fonts.load('bold 13px "JetBrains Mono"'),
    ]).catch(() => []);
    void fonts.then(() => {
      if (disposed) return;
      cleanup = attach(el, box);
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [client]);

  function attach(el: HTMLDivElement, box: HTMLDivElement): () => void {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 5000,
      allowProposedApi: true,
      theme: {
        background: "#0b0f0d",
        foreground: "#e8efea",
        cursor: "#3ddc97",
        selectionBackground: "#1c3a2c",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    term.focus();

    const socket = client.openTerminalSocket();
    socket.binaryType = "arraybuffer";
    const send = (frame: unknown) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(frame));
      }
    };
    // the rows on screen, read once per change for everything that needs them
    let drawn: string[] | null = null;
    const rowsOnScreen = () => drawn ??= visibleRows(term);
    const sizer = new TerminalSizer({
      fits: () => {
        // a scrollbar shown for another page's size must not shrink the fit
        box.style.overflow = "hidden";
        try {
          return fit.proposeDimensions();
        } finally {
          box.style.overflow = "";
        }
      },
      ask: ({ cols, rows }) => send({ type: "resize", cols, rows }),
      // queued behind the output drawn at the old size: xterm resizes at once
      draw: ({ cols, rows }) =>
        term.write("", () => {
          term.resize(cols, rows);
          drawn = null;
        }),
    });

    const trust = new TrustPrompt({
      read: rowsOnScreen,
      send: (keys) => {
        activity.current.inputAt = Date.now();
        send({ type: "input", data: keys });
      },
      onAsking: (asking) => trustPrompt.current?.(asking),
    });
    // the history before it may pass through questions long answered
    let replayed = false;
    const lookForQuestion = () => {
      if (!replayed) return;
      const seen = activity.current;
      const asking = isAskingQuestion(rowsOnScreen());
      if (seen.asking && !asking) {
        // answered: the wait was not the agent's work
        seen.workingSince = seen.lastOutputAt = Date.now();
      }
      seen.asking = asking;
    };
    const parsed = term.onWriteParsed(() => {
      drawn = null;
      trust.screenChanged();
      lookForQuestion();
    });

    socket.onopen = () => {
      const opened = Date.now();
      activity.current = {
        lastOutputAt: opened,
        workingSince: opened,
        inputAt: 0,
        asking: false,
      };
      setNow(opened);
      setState("running");
      sizer.connected();
    };
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(event.data);
        term.write(bytes);
        const at = Date.now();
        const seen = activity.current;
        // the echo of what the user types is not the agent at work
        if (at - seen.inputAt > ECHO_WINDOW_MS) {
          if (at - seen.lastOutputAt >= QUIET_AFTER_MS) seen.workingSince = at;
          seen.lastOutputAt = at;
        }
        return;
      }
      try {
        const frame = JSON.parse(String(event.data));
        const size = readSizeFrame(frame);
        if (size !== null) sizer.told(size);
        if (frame?.type === "replayed") {
          // runs once the history before it is drawn
          term.write("", () => {
            drawn = null;
            replayed = true;
            trust.replayed();
            lookForQuestion();
          });
        }
        if (frame?.type === "exit") {
          trust.close();
          setExitCode(typeof frame.code === "number" ? frame.code : null);
          setState("exited");
          exited.current?.();
        }
      } catch {
        // not a control frame
      }
    };
    socket.onclose = () => {
      trust.close();
      setState((s) => (s === "exited" ? s : "lost"));
    };

    const input = term.onData((data) => {
      activity.current.inputAt = Date.now();
      send({ type: "input", data });
    });
    if (typeRef) {
      typeRef.current = (text) => {
        activity.current.inputAt = Date.now();
        send({ type: "input", data: text });
        // a separate Enter, so the agent does not take it as part of a paste
        setTimeout(() => send({ type: "input", data: "\r" }), 200);
        term.focus();
      };
    }
    if (trustRef) {
      trustRef.current = () => {
        trust.trust();
        term.focus();
      };
    }
    // onData also carries xterm's own replies to the agent's terminal
    // queries, so only a real key press counts as the user answering
    let typed = false;
    const keyed = term.onKey(() => {
      trust.userTyped();
      if (typed) return;
      typed = true;
      firstInput.current?.();
    });
    const binary = term.onBinary((data) => send({ type: "input", data }));
    const observer = new ResizeObserver(() => sizer.boxChanged());
    observer.observe(box, { box: "border-box" });
    const focused = () => sizer.focused();
    el.addEventListener("focusin", focused);

    return () => {
      if (typeRef) typeRef.current = null;
      if (trustRef) trustRef.current = null;
      trust.close();
      parsed.dispose();
      observer.disconnect();
      input.dispose();
      keyed.dispose();
      binary.dispose();
      el.removeEventListener("focusin", focused);
      socket.close();
      term.dispose();
    };
  }

  const busy = state === "running"
    ? agentActivity({
      name,
      now,
      asking: activity.current.asking,
      lastOutputAt: activity.current.lastOutputAt,
      workingSince: activity.current.workingSince,
      runs: runs.runs,
      runsReadAt: runs.readAt,
    })
    : null;
  return (
    <div className="start-embedded-term">
      <div className="start-embedded-term-bar">
        <span
          className={`start-embedded-term-dot is-${state}${
            busy ? ` is-act-${busy.kind}` : ""
          }`}
          aria-hidden="true"
        />
        <span role="status">
          {state === "connecting" && `Connecting to ${name}…`}
          {busy && busy.label}
          {state === "exited" &&
            `${name} exited${exitCode !== null ? ` (code ${exitCode})` : ""}`}
          {state === "lost" && "Lost the connection to swamp start"}
        </span>
        {busy && (busy.kind === "working" || busy.kind === "running") && (
          <span className="start-embedded-term-elapsed" aria-hidden="true">
            {busy.elapsed}
            {busy.kind === "running" && busy.usual && ` · ${busy.usual}`}
          </span>
        )}
      </div>
      <div className="start-embedded-term-screen" ref={screen}>
        <div className="start-embedded-term-host" ref={host} />
      </div>
    </div>
  );
}

/** the screen's rows as drawn, whatever the user has scrolled to */
function visibleRows(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  for (let y = buffer.baseY; y < buffer.baseY + term.rows; y++) {
    const line = buffer.getLine(y);
    if (line === undefined) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && rows.length > 0) rows[rows.length - 1] += text;
    else rows.push(text);
  }
  return rows;
}

/** The launched screen when the agent runs in the page: the terminal first. */
export function EmbeddedLaunched(
  { status, client, onStatus, name, dashboardHref, chips, relaunch }: {
    chips: ReactNode;
    status: StartStatus;
    client: StartClient;
    onStatus: (s: StartStatus) => void;
    name: string;
    dashboardHref?: string | null;
    dashboardName: string;
    relaunch: () => Promise<unknown>;
    running: boolean;
  },
) {
  const [busy, setBusy] = useState(false);
  const [stopped, setStopped] = useState(false);
  // a new session gets a new terminal, attached afresh
  const [generation, setGeneration] = useState(0);
  const activity = useActiveRuns(client);
  const startAgain = async () => {
    setBusy(true);
    try {
      await relaunch();
      setStopped(false);
      setAsking(false);
      setAnswered(false);
      setGeneration((g) => g + 1);
    } finally {
      setBusy(false);
    }
  };
  // Shown only while the agent is actually asking: a folder it already
  // trusts never asks again, so a reopened session shows no note.
  const [asking, setAsking] = useState(false);
  const [answered, setAnswered] = useState(false);
  const hideNote = () => setAnswered(true);
  const showNote = asking && !answered;
  const typeRef = useRef<((text: string) => void) | null>(null);
  const trustRef = useRef<(() => void) | null>(null);
  const newTask = async () => {
    setBusy(true);
    try {
      onStatus(await client.request<StartStatus>("start.new_task"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="term-page start-card">
      {chips}
      <div className="term-head">
        <div className="term-head-text">
          <h2 tabIndex={-1}>
            {name} in {status.workspaceName}
          </h2>
          <p>
            Runs on this machine with your own sign-ins. Talk to it below; what
            it builds stays in your repo.
          </p>
        </div>
        <button
          type="button"
          className="start-secondary"
          disabled={busy}
          onClick={() => void newTask()}
        >
          New task
        </button>
      </div>
      {showNote && (
        <div className="term-note">
          <p>
            <b>{name} is asking to trust this folder.</b>{" "}
            Trust it here, or click the terminal, press ↓ to choose{" "}
            <b>Yes, I trust this folder</b>, then Enter. The option it starts
            on, "No, exit", closes it.
          </p>
          <button
            type="button"
            className="start-secondary"
            onClick={() => trustRef.current?.()}
          >
            Trust this folder
          </button>
          <button
            type="button"
            className="term-note-close"
            aria-label="Dismiss"
            onClick={hideNote}
          >
            ×
          </button>
        </div>
      )}
      {stopped && (
        <div className="term-note term-stopped">
          <p>
            <b>{name} has stopped.</b>{" "}
            Start it again to carry on in this workspace.
          </p>
          <button
            type="button"
            className="start-primary"
            disabled={busy}
            onClick={() => void startAgain()}
          >
            {busy ? "Starting…" : `Start ${name} again`}
          </button>
        </div>
      )}
      <div className="term-grid">
        <EmbeddedTerminal
          key={generation}
          onExit={() => setStopped(true)}
          client={client}
          name={name}
          onFirstInput={hideNote}
          onTrustPrompt={setAsking}
          typeRef={typeRef}
          trustRef={trustRef}
          runs={activity}
        />
        <KeptPanel
          client={client}
          initial={status}
          dashboardHref={dashboardHref}
          tell={(text) => typeRef.current?.(text)}
          runs={activity}
        />
      </div>
    </div>
  );
}

const KEPT_POLL_MS = 4000;

export interface ActiveRuns {
  readonly runs: readonly ActiveRun[];
  /** when they were read, on this clock */
  readonly readAt: number;
}

/**
 * swamp's runs in progress in the workspace, read once for the bar and the
 * panel; a server without the request, or a failed read, reads as none
 */
function useActiveRuns(client: StartClient): ActiveRuns {
  const [runs, setRuns] = useState<ActiveRuns>({ runs: [], readAt: 0 });
  useEffect(() => {
    let live = true;
    // a late reply to an earlier poll never replaces a newer one
    let asked = 0;
    let shown = 0;
    const read = () => {
      const ask = ++asked;
      const take = (found: readonly ActiveRun[]) => {
        if (!live || ask < shown) return;
        shown = ask;
        setRuns({ runs: found, readAt: Date.now() });
      };
      client.request<{ runs?: ActiveRun[] }>("start.activity")
        .then((reply) => take(reply?.runs ?? []))
        .catch(() => take([]));
    };
    read();
    const poll = setInterval(read, ACTIVITY_POLL_MS);
    return () => {
      live = false;
      clearInterval(poll);
    };
  }, [client]);
  return runs;
}

function agoLabel(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h ago` : new Date(iso).toLocaleDateString();
}

function tildePath(path: string): string {
  const home = path.match(/^\/(Users|home)\/[^/]+/);
  return home ? "~" + path.slice(home[0].length) : path;
}

function CopyLine({ text, shown }: { text: string; shown: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="kept-cmd">
      <code>{shown}</code>
      <button
        type="button"
        className="kept-copy"
        onClick={() => {
          void copyText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/**
 * What swamp keeps from the agent's work, as it appears: the behaviors and
 * workflows saved in the repo, each with the command that reruns it without
 * the agent.
 */
function KeptPanel(
  { client, initial, dashboardHref, tell, runs }: {
    client: StartClient;
    initial: StartStatus;
    dashboardHref?: string | null;
    tell: (text: string) => void;
    runs: ActiveRuns;
  },
) {
  const [contents, setContents] = useState(initial.contents);
  const [swampify, setSwampify] = useState(initial.swampify);
  const looking = initial.task?.kind === "swampify" ||
    swampify !== undefined;
  useEffect(() => {
    let active = true;
    const timer = setInterval(() => {
      client.request<StartStatus>("start.status")
        .then((s) => {
          if (!active || !s) return;
          if (s.contents) setContents(s.contents);
          setSwampify(s.swampify);
        })
        .catch(() => {});
    }, KEPT_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [client]);

  const repo = initial.workspacePath ?? "";
  const shownRepo = tildePath(repo);
  // the swampify machinery is how things are found, not something you built
  const behaviors = (contents?.modelList ?? []).filter((b) =>
    !SWAMPIFY_MACHINERY.some((prefix) => b.type.startsWith(prefix))
  );
  const comparisonFor = (kind: string, target: string) =>
    swampify?.comparisons.find((c) =>
      c.target.kind === kind && c.target.name === target
    );
  const workflows = contents?.workflowList ?? [];
  const built = behaviors.length + workflows.length > 0;

  return (
    <aside className="term-side">
      {looking && built && <h3>What you have now</h3>}
      {!looking && <h3>{built ? "What you have now" : "What you'll have"}</h3>}
      {!built && !looking && (
        <p className="kept-empty">
          What the agent builds appears here, ready to run again without it.
        </p>
      )}
      {behaviors.length > 0 && (
        <ul className="kept-list">
          {behaviors.map((b) => {
            const method = b.lastRun?.method ?? b.methods?.[0];
            const cmd = method && !b.stepOf
              ? `swamp behavior run ${b.name} ${method}`
              : null;
            if (b.stepOf) {
              return (
                <li key={b.name} className="kept-step">
                  <b>{b.name}</b>
                  <span>
                    A behavior ({b.type}), run as a step of the{" "}
                    <code>{b.stepOf}</code> workflow
                  </span>
                </li>
              );
            }
            return (
              <li key={b.name}>
                <b>{b.name}</b>
                <span>A behavior ({b.type}), saved in your repo</span>
                <span className="kept-label">
                  {b.lastRun
                    ? `Last run: ${b.lastRun.method} · ${b.lastRun.status} · ${
                      agoLabel(b.lastRun.at)
                    }`
                    : "Not run yet: your agent runs it first"}
                </span>
                {comparisonFor("behavior", b.name) && (
                  <Savings comparison={comparisonFor("behavior", b.name)!} />
                )}
                {cmd && (
                  <>
                    <span className="kept-label">
                      Run it again yourself, no agent needed:
                    </span>
                    <CopyLine
                      text={`swamp behavior run ${shellWord(b.name)} ${
                        shellWord(method!)
                      } --repo-dir ${shellWord(repo)}`}
                      shown={cmd}
                    />
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {workflows.length > 0 && (
        <ul className="kept-list">
          {workflows.map((w) => (
            <li key={w}>
              <b>{w}</b>
              <span>A workflow: behaviors chained together</span>
              {comparisonFor("workflow", w) && (
                <Savings comparison={comparisonFor("workflow", w)!} />
              )}
              <span className="kept-label">
                Run it again yourself, no agent needed:
              </span>
              <CopyLine
                {...workflowRerun(w, contents?.workflowInputs?.[w] ?? [], repo)}
              />
            </li>
          ))}
        </ul>
      )}
      {looking && (
        <LookPanel
          progress={swampify}
          tell={tell}
          built={built}
          runs={runs}
        />
      )}
      {built && !looking && (
        <ul className="kept-facts">
          <li>
            <b>Every run is recorded</b>
            <span>
              What ran, when and what it found. {dashboardHref
                ? <a href={dashboardHref}>See runs on the dashboard</a>
                : <code>swamp dashboard</code>}
            </span>
          </li>
          <li>
            <b>Secrets stay in a vault</b>
            <span>
              Keys go in with <code>swamp vault put</code>, not into files.
            </span>
          </li>
        </ul>
      )}
      {built && repo && <p className="kept-repo">In {shownRepo}</p>}
    </aside>
  );
}

const SWAMPIFY_MACHINERY = ["@swamp/agent-sessions", "@swamp/agent-runner"];

function tokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function Savings(
  { comparison }: { comparison: SwampifyProgress["comparisons"][number] },
) {
  const { low, high } = comparison.breakEven;
  return (
    <dl className="look-savings">
      {comparison.rawTokensEach !== null && (
        <>
          <dt>Asking the agent</dt>
          <dd>
            ~{tokens(comparison.rawTokensEach)} tokens each time
            {comparison.occurrences > 0 &&
              ` (${comparison.occurrences} times before)`}
          </dd>
        </>
      )}
      <dt>With swamp</dt>
      <dd>
        {comparison.swampTokens === 0
          ? "No model tokens: it runs the steps directly"
          : `~${tokens(comparison.swampTokens)} tokens a run`}
      </dd>
      <dt>Pays back</dt>
      <dd>
        {low === null
          ? "not on tokens alone"
          : low === high || high === null
          ? `after ${low} ${low === 1 ? "run" : "runs"}`
          : `after ${low}–${high} runs`}
      </dd>
    </dl>
  );
}

/** what the agent has found in your sessions, as it finds it */
function LookPanel(
  { progress, tell, built, runs }: {
    progress: SwampifyProgress | undefined;
    tell: (text: string) => void;
    built: boolean;
    runs: ActiveRuns;
  },
) {
  const [open, setOpen] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const offer = progress?.offer ?? null;
  // once a step has been seen running, a later read can only move it on
  const [furthest, setFurthest] = useState<LookStep["id"] | null>(null);
  useEffect(() => {
    setFurthest((seen) => laterStep(seen, furthestRunning(runs.runs)));
  }, [runs]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (offer) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [offer]);
  const steps = offer ? [] : lookSteps({
    assessed: progress?.assessed?.candidates ?? null,
    offered: false,
    runs: runs.runs,
    now,
    runsReadAt: runs.readAt,
    furthest,
  });
  const picked = offer?.pickedOptionId ?? asked;
  const rest = offer?.options.filter((o) => o.id !== picked) ?? [];
  const head = built && offer?.state === "built"
    ? `${rest.length} more found in your sessions`
    : "What you keep asking your agent to do";
  return (
    <div className="look-panel">
      <h3>{head}</h3>
      {!offer && (
        <>
          <ol className="look-steps">
            {steps.map((step) => (
              <li key={step.id} className={`is-${step.state}`}>
                <span className="look-step-mark" aria-hidden="true" />
                <span className="look-step-text">
                  <span className="look-step-label">
                    {step.label}
                    <span className="visually-hidden">
                      {step.state === "done"
                        ? " (done)"
                        : step.state === "now"
                        ? " (in progress)"
                        : ""}
                    </span>
                  </span>
                  {(step.elapsed || step.usual) && (
                    <span className="look-step-time">
                      {[step.elapsed, step.usual].filter(Boolean).join(" · ")}
                    </span>
                  )}
                  {step.detail && (
                    <span className="look-step-detail">{step.detail}</span>
                  )}
                </span>
              </li>
            ))}
          </ol>
          <p className="kept-empty">
            This takes a few minutes; what it finds appears here.
          </p>
        </>
      )}
      {offer && offer.state === "declined" && (
        <p className="kept-empty">
          You turned these down. Ask the agent to look again over a longer
          window.
        </p>
      )}
      {offer && (
        <ul className="look-list">
          {(built && offer.state === "built" ? rest : offer.options).map(
            (o) => {
              const isPicked = o.id === picked;
              return (
                <li key={o.id} className={isPicked ? "is-picked" : ""}>
                  <b>{o.name}</b>
                  <span className="look-meta">
                    {o.occurrences > 0 && `${o.occurrences} times`}
                    {o.tokensEach !== null &&
                      ` · ~${tokens(o.tokensEach)} tokens each time`}
                    {` · becomes a ${o.becomes}`}
                  </span>
                  <span className="look-why">{o.why}</span>
                  {open === o.id && o.excerpts.length > 0 && (
                    <ul className="look-excerpts">
                      {o.excerpts.map((e, i) => <li key={i}>“{e}”</li>)}
                    </ul>
                  )}
                  <span className="look-acts">
                    {isPicked
                      ? (
                        <span className="look-state">
                          {offer.state === "built" ? "Built" : "Building…"}
                        </span>
                      )
                      : (
                        <button
                          type="button"
                          className="start-primary look-pick"
                          disabled={picked !== null && picked !== undefined &&
                            offer.state === "picked"}
                          onClick={() => {
                            setAsked(o.id);
                            tell(pickMessage(o.name));
                          }}
                        >
                          {offer.state === "built" ? "Build this next" : "Pick"}
                        </button>
                      )}
                    {o.excerpts.length > 0 && (
                      <button
                        type="button"
                        className="start-link"
                        aria-expanded={open === o.id}
                        onClick={() => setOpen(open === o.id ? null : o.id)}
                      >
                        {open === o.id ? "Hide examples" : "Examples"}
                      </button>
                    )}
                  </span>
                </li>
              );
            },
          )}
        </ul>
      )}
    </div>
  );
}
