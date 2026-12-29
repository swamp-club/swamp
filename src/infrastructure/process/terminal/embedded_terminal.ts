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

import { dirname, join } from "@std/path";
import { ensureDir } from "@std/fs";
import { atomicWriteTextFile } from "../../persistence/atomic_write.ts";
import {
  refuseSymlinks,
  startDir,
} from "../../persistence/start_session_file_repository.ts";
import type { HarnessLaunchSpec } from "../../../domain/start/harness.ts";
import {
  copyCommand,
  posixQuote,
  renderPosixLauncher,
} from "../../../domain/start/launcher_script.ts";
import type {
  LaunchOutcome,
  TerminalLauncher,
} from "../../../domain/start/terminal_launcher.ts";
import {
  createSafeMethodEnv,
  NESTED_SWAMP_ENV_VARS,
} from "../../../domain/remote/environment_snapshot.ts";
import { LAUNCHER_EXPORTED_VARS } from "./terminal_launcher.ts";

const SCROLLBACK_BYTES = 512 * 1024;
// a device path such as /dev/ttys004; anything longer is not one
const TTY_PATH_MAX_BYTES = 256;
const TTY_WAIT_MS = 10_000;
const TTY_POLL_MS = 10;
const MIN_ROWS = 2;
// how long a busy agent has to notice a size before the next one replaces it
const REPAINT_PAUSE_MS = 250;

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

const INITIAL_SIZE: TerminalSize = { cols: 120, rows: 40 };

// The outer terminal's identity would make the agent assume features of a
// terminal it is not drawing into.
const OUTER_TERMINAL_VARS = [
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "ITERM_PROFILE",
  "KITTY_WINDOW_ID",
  "KITTY_PID",
  "GHOSTTY_RESOURCES_DIR",
  "GHOSTTY_BIN_DIR",
  "WEZTERM_PANE",
  "WEZTERM_EXECUTABLE",
  "VTE_VERSION",
  "COLORFGBG",
  "TMUX",
  "TMUX_PANE",
  "STY",
];

export function embeddedTerminalCommand(
  input: {
    scriptPath: string;
    ttyFile: string;
    userShell: string;
    env: Record<string, string>;
  },
  os: string = Deno.build.os,
): { args: string[]; env: Record<string, string> } {
  const inner = [
    `stty rows ${INITIAL_SIZE.rows} cols ${INITIAL_SIZE.cols} 2>/dev/null`,
    // after the starting size: a resize waits for this file, so the starting
    // size can never overwrite one
    `tty > ${posixQuote(input.ttyFile)}`,
    `export SHELL=${posixQuote(input.userShell)}`,
    // A login, interactive shell loads the user's profile, as a new
    // Terminal.app window does, before the launcher runs.
    `exec ${posixQuote(input.userShell)} -l -i -c ${
      posixQuote(`exec /bin/sh ${posixQuote(input.scriptPath)}`)
    }`,
  ].join("; ");
  const args = os === "darwin"
    ? ["-q", "/dev/null", "/bin/sh", "-c", inner]
    : ["-q", "-f", "-e", "-c", inner, "/dev/null"];
  const env = createSafeMethodEnv(input.env, LAUNCHER_EXPORTED_VARS);
  for (const name of OUTER_TERMINAL_VARS) delete env[name];
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.LANG = env.LANG || "en_US.UTF-8";
  // util-linux script runs its -c command with $SHELL; the inner command
  // is sh syntax and re-exports the user's shell itself.
  env.SHELL = "/bin/sh";
  return { args, env };
}

/**
 * the device `tty` wrote, read only from a regular file and never past a
 * device path's length; null until the session has written it
 */
export async function readTtyPath(file: string): Promise<string | null> {
  try {
    if (!(await Deno.lstat(file)).isFile) return null;
    using handle = await Deno.open(file, { read: true });
    const buffer = new Uint8Array(TTY_PATH_MAX_BYTES);
    const read = await handle.read(buffer);
    if (read === null) return null;
    const path = new TextDecoder().decode(buffer.subarray(0, read)).trim();
    return /^\/dev\/[A-Za-z0-9._/-]+$/.test(path) ? path : null;
  } catch {
    return null;
  }
}

/** output kept for a page that attaches later, bounded by bytes */
export class Scrollback {
  #chunks: Uint8Array[] = [];
  #size = 0;
  #trimmed = false;

  constructor(private readonly limit: number = SCROLLBACK_BYTES) {}

  push(chunk: Uint8Array): void {
    this.#chunks.push(chunk);
    this.#size += chunk.byteLength;
    // the newest chunk stays even when it alone is over the limit
    while (this.#size > this.limit && this.#chunks.length > 1) {
      this.#size -= this.#chunks.shift()!.byteLength;
      this.#trimmed = true;
    }
  }

  /** whether output was dropped, so a replay may not draw the whole screen */
  get trimmed(): boolean {
    return this.#trimmed;
  }

  get chunks(): readonly Uint8Array[] {
    return this.#chunks;
  }
}

export interface EmbeddedTerminalViewer {
  /** the size to draw at from here on: the agent's, whatever the page fits */
  size(size: TerminalSize): void;
  data(bytes: Uint8Array): void;
  exit(code: number): void;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * one agent process in a pseudo-terminal, made by the system `script` tool
 * so no native code is needed; output is kept so a page that attaches later
 * sees the screen so far
 */
export class EmbeddedTerminalSession {
  readonly #child: Deno.ChildProcess;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #viewers = new Set<EmbeddedTerminalViewer>();
  // in a private temporary folder, never the workspace: an imported repo
  // could plant a link there that `tty >` would follow
  readonly #ttyDir: string;
  readonly #ttyFile: string;
  readonly #scrollback = new Scrollback();
  #exitCode: number | null = null;
  #tty: string | null = null;
  readonly done: Promise<void>;

  constructor(
    readonly workspacePath: string,
    scriptPath: string,
    onExit: () => void,
  ) {
    this.#ttyDir = Deno.makeTempDirSync({ prefix: "swamp-pty-" });
    this.#ttyFile = join(this.#ttyDir, "tty");
    const { args, env } = embeddedTerminalCommand({
      scriptPath,
      ttyFile: this.#ttyFile,
      userShell: Deno.env.get("SHELL") || "/bin/sh",
      env: Deno.env.toObject(),
    });

    try {
      this.#child = new Deno.Command("script", {
        args,
        cwd: workspacePath,
        env,
        clearEnv: true,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    } catch (error) {
      Deno.removeSync(this.#ttyDir, { recursive: true });
      throw error;
    }
    this.#writer = this.#child.stdin.getWriter();

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) this.#emit(chunk);
    };
    // only the process's own exit ends the session: a failed output stream
    // must not leave a running agent that kill() thinks is gone
    const child = this.#child;
    const ttyDir = this.#ttyDir;
    this.done = (async () => {
      await Promise.allSettled([pump(child.stdout), pump(child.stderr)]);
      let code = 1;
      try {
        code = (await child.status).code;
      } catch {
        // no status to report: counted as a failure
      }
      this.#exitCode = code;
      for (const viewer of this.#viewers) viewer.exit(code);
      await Deno.remove(ttyDir, { recursive: true }).catch(() => {});
      onExit();
    })();
  }

  get live(): boolean {
    return this.#exitCode === null;
  }

  #emit(chunk: Uint8Array): void {
    this.#scrollback.push(chunk);
    for (const viewer of this.#viewers) viewer.data(chunk);
  }

  attach(viewer: EmbeddedTerminalViewer): () => void {
    viewer.size(this.#size);
    if (this.#scrollback.trimmed) this.#repaintDue = true;
    for (const chunk of this.#scrollback.chunks) viewer.data(chunk);
    if (this.#exitCode !== null) viewer.exit(this.#exitCode);
    this.#viewers.add(viewer);
    return () => this.#viewers.delete(viewer);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.live) return;
    await this.#writer.write(bytes);
  }

  // one stty at a time: a burst of resize frames sets the latest size once
  #resizing = false;
  #wanted: TerminalSize | null = null;
  #size = INITIAL_SIZE;
  // a page attached to a trimmed history, whose screen only the agent can redraw
  #repaintDue = false;

  async resize(cols: number, rows: number): Promise<void> {
    if (!this.live) return;
    this.#wanted = { cols, rows };
    if (this.#resizing) return;
    this.#resizing = true;
    try {
      const tty = await this.#ttyReady();
      while (tty !== null && this.#wanted !== null && this.live) {
        const next: TerminalSize = this.#wanted;
        this.#wanted = null;
        await this.#setSize(tty, next);
      }
    } finally {
      this.#wanted = null;
      this.#resizing = false;
    }
  }

  async #ttyReady(): Promise<string | null> {
    const deadline = Date.now() + TTY_WAIT_MS;
    while (this.live) {
      this.#tty ??= await readTtyPath(this.#ttyFile);
      if (this.#tty !== null || Date.now() >= deadline) break;
      await pause(TTY_POLL_MS);
    }
    return this.#tty;
  }

  async #setSize(tty: string, next: TerminalSize): Promise<void> {
    const before = this.#size;
    if (this.#repaintDue) {
      this.#repaintDue = false;
      // an unchanged size sends the agent no signal, so change it and back
      if (next.cols === before.cols && next.rows === before.rows) {
        const rows = next.rows > MIN_ROWS ? next.rows - 1 : next.rows + 1;
        await EmbeddedTerminalSession.#runStty(tty, { cols: next.cols, rows });
        await pause(REPAINT_PAUSE_MS);
      }
    }
    // told before the agent is, so its redraw arrives at the new size
    this.#tellSize(next);
    let set = false;
    try {
      set = await EmbeddedTerminalSession.#runStty(tty, next);
    } finally {
      if (!set) this.#tellSize(before);
    }
  }

  /** sets a terminal's size, which signals the agent in it to redraw */
  static async #runStty(tty: string, size: TerminalSize): Promise<boolean> {
    const { success } = await new Deno.Command("stty", {
      args: [
        Deno.build.os === "darwin" ? "-f" : "-F",
        tty,
        "rows",
        String(size.rows),
        "cols",
        String(size.cols),
      ],
      stdout: "null",
      stderr: "null",
    }).output();
    return success;
  }

  #tellSize(size: TerminalSize): void {
    this.#size = size;
    for (const viewer of this.#viewers) viewer.size(size);
  }

  kill(): void {
    if (!this.live) return;
    try {
      this.#child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
}

export class EmbeddedTerminals {
  readonly #sessions = new Map<string, EmbeddedTerminalSession>();
  // replaced sessions still exiting, so closeAll waits for them too
  readonly #retiring = new Set<EmbeddedTerminalSession>();
  readonly #listeners = new Set<() => void>();
  #latest: string | null = null;

  start(workspacePath: string, scriptPath: string): EmbeddedTerminalSession {
    const replaced = this.#sessions.get(workspacePath);
    for (const old of this.#retiring) {
      if (!old.live) this.#retiring.delete(old);
    }
    if (replaced?.live) {
      this.#retiring.add(replaced);
      replaced.kill();
    }
    const session = new EmbeddedTerminalSession(
      workspacePath,
      scriptPath,
      () => this.#changed(),
    );
    this.#sessions.set(workspacePath, session);
    this.#latest = workspacePath;
    this.#changed();
    return session;
  }

  get(workspacePath: string | null): EmbeddedTerminalSession | undefined {
    const path = workspacePath ?? this.#latest;
    return path === null ? undefined : this.#sessions.get(path);
  }

  hasLive(): boolean {
    for (const session of this.#sessions.values()) {
      if (session.live) return true;
    }
    return false;
  }

  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  async closeAll(): Promise<void> {
    const sessions = [...this.#sessions.values(), ...this.#retiring];
    for (const session of sessions) session.kill();
    await Promise.allSettled(sessions.map((s) => s.done));
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

export class EmbeddedTerminalLauncher implements TerminalLauncher {
  readonly inPage = true;

  constructor(
    private readonly terminals: EmbeddedTerminals,
    private readonly execPath: string = Deno.execPath(),
  ) {}

  async open(
    spec: HarnessLaunchSpec,
    workspacePath: string,
  ): Promise<LaunchOutcome> {
    const command = copyCommand(spec, workspacePath, Deno.build.os);
    const exports: Record<string, string> = {};
    for (const name of LAUNCHER_EXPORTED_VARS) {
      const value = Deno.env.get(name);
      if (value) exports[name] = value;
    }
    const scriptPath = join(startDir(workspacePath), "launch.command");
    await refuseSymlinks([dirname(dirname(scriptPath)), dirname(scriptPath)]);
    await ensureDir(dirname(scriptPath));
    await atomicWriteTextFile(
      scriptPath,
      renderPosixLauncher(spec, {
        workspacePath,
        swampBinDir: dirname(this.execPath),
        exports,
        unset: NESTED_SWAMP_ENV_VARS,
      }),
      { mode: 0o700 },
    );
    await Deno.chmod(scriptPath, 0o700);
    this.terminals.start(workspacePath, scriptPath);
    return { method: "embedded_terminal", opened: true, command };
  }
}
