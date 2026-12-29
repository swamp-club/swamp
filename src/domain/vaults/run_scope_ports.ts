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

import type { CeilingEntry } from "../access/ceiling.ts";
import type { RunVaultAccess } from "./run_vault_access.ts";

export type CallerReply =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface CallerTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface CallerToolReply {
  readonly ok: boolean;
  /** what a model is given: data from the repo, never instructions */
  readonly text: string;
  readonly truncated: boolean;
}

export interface DataOwner {
  readonly modelId: string;
  readonly modelType: string;
  readonly modelName: string;
}

export interface CallerAccess {
  /** the key its decisions are made under, for the audit log to name it by */
  readonly agent: string;
  /** holds every nested run to the caller's right to run it */
  readonly runScope: RunVaultAccess;
  request(type: string, payload: Record<string, unknown>): Promise<CallerReply>;
  tools(): readonly CallerTool[];
  callTool(name: string, args: unknown): Promise<CallerToolReply>;
  /** what the caller may not read is left out, with nothing said of it */
  query(predicate: string, select?: string): Promise<unknown[]>;
  mayRead(owner: DataOwner): Promise<boolean>;
  ran(
    target: { readonly definition: string; readonly method: string },
    succeeded: boolean,
  ): void;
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

export interface DefinitionContent {
  readonly type: string;
  readonly id: string;
  readonly digest: string;
}

/**
 * serve's own record of the content an admin last saved for a definition. Any
 * other write changes the content, so it no longer matches
 */
export interface DefinitionApprovals {
  approve(content: DefinitionContent): Promise<void>;
  revoke(definition: Omit<DefinitionContent, "digest">): Promise<void>;
  isApproved(content: DefinitionContent): Promise<boolean>;
}
