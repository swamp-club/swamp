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

import type { WorkerDaemonConfig } from "./worker_daemon_config.ts";

export interface WorkerDaemonStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly pid?: number;
  readonly logPath?: string;
  readonly unsupportedReason?: string;
  /** the same daemon is also installed as the other kind; only Windows sets it */
  readonly alsoInstalledAs?: "user" | "system";
}

export type WorkerDaemonRestartOutcome =
  | "restarted"
  | "not_running"
  | "not_installed";

export interface WorkerDaemonScheduler {
  enable(config: WorkerDaemonConfig): Promise<void>;
  disable(): Promise<void>;
  status(): Promise<WorkerDaemonStatus>;
  /** Restarts only a running daemon; a stopped one stays stopped. */
  restart(): Promise<WorkerDaemonRestartOutcome>;
}
