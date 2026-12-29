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

/**
 * a key becomes one segment of a control-plane key, so it holds no separator or
 * dot and has one spelling on a case-insensitive filesystem
 */
export const WAIT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * no file can have a Windows device name, so such a key could not be kept on a
 * filesystem datastore there
 */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

export function isWaitKey(key: string): boolean {
  return WAIT_KEY_PATTERN.test(key) && !WINDOWS_DEVICE_NAME.test(key);
}

export const SIGNAL_PAYLOAD_MAX_DEPTH = 16;

/** the payload is read by guards, and these names are members of every object */
export const RESERVED_PAYLOAD_KEYS: ReadonlyArray<string> = [
  "__proto__",
  "constructor",
  "prototype",
];
