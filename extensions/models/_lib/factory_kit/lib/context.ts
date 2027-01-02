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

/** The parts of swamp's method context the kit uses. */

export interface CelProgram {
  (variables: Record<string, unknown>): unknown;
  readonly ast: unknown;
}

export interface CelContext {
  createCelEnvironment(): { parse(expression: string): CelProgram };
}

export interface ResourceHandle {
  name: string;
  /** Which version of the record was written. */
  version?: number;
  attributes?: Record<string, unknown>;
}

export type RunModelResult =
  | { ok: true; resources: ResourceHandle[] }
  | { ok: false; error: { message: string } };

export interface ItemContext {
  runModel?(options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }): Promise<RunModelResult>;
}

export interface ProcessContext {
  /** Set by swamp when a lifecycle applies to the behavior. */
  readonly lifecycle?: { readonly state: string };
}

/** The behavior whose method started this run, as swamp recorded it. */
export interface CalledBy {
  readonly modelType: string;
  readonly modelName: string;
}

export interface CallerContext {
  /** Absent when a person, an agent or a workflow step started the run. */
  readonly calledBy?: CalledBy;
}

export interface InitiatorContext {
  initiatedBy?: string;
}

export interface SecretsContext {
  /** Knows every value that this run read from a vault, and writes *** for it. */
  readonly redactor?: { redact(text: string): string };
}

export interface ReadContext extends SecretsContext {
  readResource(name: string): Promise<Record<string, unknown> | null>;
}

export interface WriteContext {
  writeResource(
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<ResourceHandle>;
  /** Removes every version of a record of this behavior's own. */
  deleteResource?(name: string): Promise<void>;
  readonly logger?: { warning(message: string): void };
}

/** A record of another behavior, as swamp stored it. */
export interface DataRecord {
  name: string;
  version: number;
  modelType: string;
  createdAt: string | Date;
  workflowRunId?: string;
  /** The behavior that saved it. */
  modelName?: string;
  /** Its id, which stays when it is renamed. */
  modelId?: string;
  namespace?: string;
  attributes: Record<string, unknown>;
}

export interface RecordsContext {
  /** The latest version of each of a behavior's records; empty for none. */
  readModelData?(behavior: string): Promise<DataRecord[]>;
  /** Records of any version, when the query names one. */
  queryData?(predicate: string): Promise<unknown[]>;
  /** This repository's own part of a datastore it may share. */
  readonly dataRepository?: { readonly namespace: string };
  /** Refuses in a method that runs with the rights of whoever asked. */
  readonly definitionRepository?: {
    findByNameGlobal(
      name: string,
    ): Promise<{ definition: { id?: string; name?: string } } | null>;
  };
}

export interface LedgerContext
  extends CelContext, ItemContext, InitiatorContext, ReadContext, WriteContext {
  globalArgs: Record<string, unknown>;
  definition: { id?: string; name: string };
  /** Records of any version, when the query names one. */
  queryData?(predicate: string): Promise<unknown[]>;
}
