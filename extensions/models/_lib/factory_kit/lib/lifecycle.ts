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

import type { ProcessContext } from "./context.ts";
import { FactoryError } from "./errors.ts";

/** A transition that lets a method run without moving the state. */
export interface HousekeepingTransition {
  from: string[];
}

/**
 * The item methods every process must leave runnable in every state. `open` is
 * not one: it is the process's own first transition.
 */
export const ITEM_HOUSEKEEPING = [
  "note",
  "link",
  "set_field",
  "advance",
] as const;

function everyState<M extends string>(
  states: readonly string[],
  methods: readonly M[],
): Record<M, HousekeepingTransition> {
  return Object.fromEntries(
    methods.map((method) => [method, { from: [...states] }]),
  ) as Record<M, HousekeepingTransition>;
}

/**
 * Refuses to go on when no process applies to the item, and returns its state.
 * Without a lifecycle swamp gates nothing, so an item a mistyped `select`
 * missed would run every method unguarded.
 */
export function requireProcess(
  context: ProcessContext & { definition: { name: string } },
): string {
  if (!context.lifecycle) {
    throw new FactoryError(
      "process_missing",
      `No process applies to "${context.definition.name}". Check that a factory's lifecycle selects it by name`,
    );
  }
  return context.lifecycle.state;
}

/**
 * The transitions a process spreads into its own, so ledgers can keep writing
 * to the item. Swamp refuses a changing method no transition names, and
 * `from: "*"` leaves out the final states, so every state is listed.
 */
export function itemHousekeeping(
  states: readonly string[],
): Record<typeof ITEM_HOUSEKEEPING[number], HousekeepingTransition> {
  return everyState(states, ITEM_HOUSEKEEPING);
}

/** The same for a lifecycle attached to a ledger: name its writing methods. */
export function ledgerHousekeeping<M extends string>(
  states: readonly string[],
  methods: readonly M[],
): Record<M, HousekeepingTransition> {
  return everyState(states, methods);
}
