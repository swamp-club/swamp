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
import type {
  CallerAccess,
  CallerAccessPort,
  CallerReply,
  CallerTool,
  CallerToolReply,
} from "../vaults/run_scope_ports.ts";
import { currentVaultAccess } from "../vaults/run_vault_access.ts";
import type { RunModelByDefinition, RunModelResult } from "./model.ts";

export interface AsCallerOptions {
  /** what the method may do at most; it never adds to the caller's rights */
  readonly ceiling: readonly CeilingEntry[];
  /** ends what it has started, as well as anything after */
  readonly signal?: AbortSignal;
}

export interface AsCaller {
  /** what the method it runs reads is held to the caller too */
  runModel(options: RunModelByDefinition): Promise<RunModelResult>;
  /** sends one of swamp's read requests, answered as the caller would be */
  request(
    type: string,
    payload?: Record<string, unknown>,
  ): Promise<CallerReply>;
  /** swamp's read requests as tools for a model, the same for the whole run */
  tools(): readonly CallerTool[];
  /** cut to a size a model can take, and without fields that tell it nothing */
  callTool(name: string, args: unknown): Promise<CallerToolReply>;
  /** ends it early, with what it has started; the end of the method ends it too */
  close(): void;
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
