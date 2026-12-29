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

// matches launchd's cap on a stopping serve; a host passes its own timeout
export const WINDOWS_SERVE_STOP_TIMEOUT_SECONDS = 60;

/** how long past its stop timeout disable waits before it ends the task */
export const WINDOWS_STOP_MARGIN_SECONDS = 10;

/** the longest any daemon's spec asks for, used when the spec cannot be read */
export const WINDOWS_FALLBACK_STOP_TIMEOUT_SECONDS = 300;
