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

const MIB = 1024 * 1024;

// V8's heap_size_limit counts the young generation, which old modules never use
export const YOUNG_GENERATION_ALLOWANCE_BYTES = 96 * MIB;

export const WARNING_FRACTION = 0.75;
export const CRITICAL_FRACTION = 0.85;
export const URGENT_FRACTION = 0.92;

export type HeapPressureLevel = "normal" | "warning" | "critical" | "urgent";

const LEVELS: readonly HeapPressureLevel[] = [
  "normal",
  "warning",
  "critical",
  "urgent",
];

export function lowerHeapPressure(
  a: HeapPressureLevel,
  b: HeapPressureLevel,
): HeapPressureLevel {
  return LEVELS[Math.min(LEVELS.indexOf(a), LEVELS.indexOf(b))];
}

export function oldGenerationLimitBytes(heapSizeLimitBytes: number): number {
  return Math.max(
    heapSizeLimitBytes - YOUNG_GENERATION_ALLOWANCE_BYTES,
    heapSizeLimitBytes / 2,
  );
}

export function classifyHeapPressure(
  heapBytes: number,
  limitBytes: number,
): HeapPressureLevel {
  const fraction = heapBytes / limitBytes;
  if (fraction >= URGENT_FRACTION) return "urgent";
  if (fraction >= CRITICAL_FRACTION) return "critical";
  if (fraction >= WARNING_FRACTION) return "warning";
  return "normal";
}
