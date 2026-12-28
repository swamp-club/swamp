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

import { AsyncLocalStorage } from "node:async_hooks";
import type { CeilingEntry } from "../access/ceiling.ts";
import type { DataRecord } from "../data/data_record.ts";
import {
  currentVaultAccess,
  type RunVaultAccess,
} from "../vaults/run_vault_access.ts";
import type { RunModelByDefinition, RunModelResult } from "./model.ts";

export type CallerReply =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface AsCallerOptions {
  /** what the method may do at most; it never adds to the caller's rights */
  readonly ceiling: readonly CeilingEntry[];
}

/** what a method may do as whoever started its run, within its own ceiling */
export interface AsCaller {
  /** runs an existing behavior's method; its reads are the caller's too */
  runModel(options: RunModelByDefinition): Promise<RunModelResult>;
  /** sends one of swamp's read requests, answered as the caller would be */
  request(
    type: string,
    payload?: Record<string, unknown>,
  ): Promise<CallerReply>;
  /** ends it early; the end of the method ends it too */
  close(): void;
}

/** one method's hold on its caller's rights, supplied by the host of the run */
export interface CallerAccess {
  /** the key its decisions are made under, for the audit log to name it by */
  readonly agent: string;
  /** holds every nested run to the caller's right to run it */
  readonly runScope: RunVaultAccess;
  request(type: string, payload: Record<string, unknown>): Promise<CallerReply>;
  /** what the caller may not read is left out, with nothing said of it */
  query(
    predicate: string,
    select?: string,
  ): Promise<DataRecord[] | unknown[]>;
  mayRead(record: DataRecord): Promise<boolean>;
  /** told how each run it started ended */
  ran(target: RunModelByDefinition, result: RunModelResult): void;
  close(): void;
}

export interface ActingBehavior {
  readonly name: string;
  readonly version: number;
}

/** serve and the CLI each provide one, so a method acts alike under either */
export interface CallerAccessPort {
  open(options: {
    readonly behavior: ActingBehavior;
    readonly ceiling: readonly CeilingEntry[];
    readonly signal: AbortSignal;
  }): Promise<CallerAccess>;
}

const ambientPort = new AsyncLocalStorage<CallerAccessPort>();
const confinement = new AsyncLocalStorage<CallerAccess>();

/** for a host with no run scope to carry the port, such as the CLI */
export function runWithCallerAccessPort<T>(
  port: CallerAccessPort,
  fn: () => T,
): T {
  return ambientPort.run(port, fn);
}

export function currentCallerAccessPort(): CallerAccessPort | undefined {
  return currentVaultAccess()?.callerAccess ?? ambientPort.getStore();
}

export function runConfined<T>(access: CallerAccess, fn: () => T): T {
  return confinement.run(access, fn);
}

/** set in a run started through asCaller.runModel, and in every run below it */
export function currentConfinement(): CallerAccess | undefined {
  return confinement.getStore();
}
