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

/** what a linux-ticks start needs to become a time: the boot time and the tick rate */
export interface LinuxBootClock {
  readonly bootSeconds: number;
  readonly ticksPerSecond: number;
}

const LINUX_TICKS = /^linux-ticks:(\d{1,20})$/;
const DARWIN_MICROS = /^darwin-us:(\d{1,20})$/;
const WINDOWS_FILETIME = /^\d{1,20}$/;

// 100 ns ticks between 1601-01-01 and 1970-01-01
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
const FILETIME_TICKS_PER_MS = 10_000n;

/**
 * when a process started, in epoch ms, from the token its probe wrote; undefined
 * for a shape no probe writes, or a linux start without the clock to read it by
 */
export function processStartedAtMs(
  token: string,
  linuxClock: () => LinuxBootClock | undefined,
): number | undefined {
  const linux = LINUX_TICKS.exec(token);
  if (linux !== null) {
    const clock = linuxClock();
    if (clock === undefined || !(clock.ticksPerSecond > 0)) return undefined;
    const ticks = Number(linux[1]);
    return finite(
      (clock.bootSeconds + ticks / clock.ticksPerSecond) * 1000,
    );
  }
  const darwin = DARWIN_MICROS.exec(token);
  if (darwin !== null) return finite(Number(BigInt(darwin[1]) / 1000n));
  if (WINDOWS_FILETIME.test(token)) {
    const ticks = BigInt(token);
    if (ticks < FILETIME_UNIX_EPOCH) return undefined;
    return finite(
      Number((ticks - FILETIME_UNIX_EPOCH) / FILETIME_TICKS_PER_MS),
    );
  }
  return undefined;
}

function finite(ms: number): number | undefined {
  return Number.isSafeInteger(Math.round(ms)) && ms >= 0
    ? Math.round(ms)
    : undefined;
}
