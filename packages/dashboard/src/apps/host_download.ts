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

import type { DownloadFile } from "../../../app-sdk/download.ts";
import {
  type FrameActivationDeps,
  personActedInFrame,
} from "./frame_activation.ts";

/** An activation outlives a click by seconds, so this bounds what one click can start. */
export const MIN_DOWNLOAD_GAP_MS = 1000;

/** The dashboard's downloads as the broker uses them for one app. */
export interface HostDownload {
  /** Whether a person has just acted in this app's frame and no download has just started. */
  mayStart(): boolean;
  /** Throws when the browser refused the file. */
  start(file: DownloadFile, bytes: ArrayBuffer): void;
}

export interface FrameDownloadDeps extends FrameActivationDeps {
  /** Milliseconds on a clock that never goes back. */
  now(): number;
  download(file: DownloadFile, bytes: ArrayBuffer): void;
}

export function frameDownload(deps: FrameDownloadDeps): HostDownload {
  let startedAt = -Infinity;
  return {
    // a browser never gates a download the dashboard scripts, so one without
    // the activation API gets none
    mayStart: () =>
      deps.now() - startedAt >= MIN_DOWNLOAD_GAP_MS &&
      personActedInFrame(deps, false),
    start: (file, bytes) => {
      deps.download(file, bytes);
      startedAt = deps.now();
    },
  };
}
