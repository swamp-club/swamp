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

import type { ModelType, ModelTypeInput } from "../models/model_type.ts";
import type { UnreadableConfigFile } from "../unreadable_config_file.ts";
import type { Definition, DefinitionId } from "./definition.ts";

/**
 * finds definitions declaring an id or name without reading every definition
 * on each request; answers as findAllIncludingAutoGlobal filtered by that id
 * or name would when the view began
 */
export interface DefinitionOwnerIndex {
  begin(signal?: AbortSignal): Promise<DefinitionOwnerView>;
}

// not an executable definition, so an index may keep it between requests
export interface DefinitionOwner {
  definition: Pick<Definition, "id" | "name" | "tags">;
  type: ModelType;
}

export interface DefinitionOwnerView {
  /**
   * Every definition declaring `id`, each as its file declares it now, primary
   * definitions first, in the order a scan of every definition reads them.
   */
  findAllById(id: DefinitionId): Promise<DefinitionOwnerMatch[]>;
  /** Every definition declaring `name`, ordered as findAllById orders them. */
  findAllByName(name: string): Promise<DefinitionOwnerMatch[]>;
}

export interface DefinitionOwnerMatch extends DefinitionOwner {
  // false for an auto-definition
  primary: boolean;
}

export interface SaveDefinitionOptions {
  /**
   * a new name that cannot be committed at once, other than one that is taken,
   * commits with the open unit: for a record its writer cannot go on without
   */
  readonly orStage?: boolean;
  /**
   * the name a rename moves it from, whose file goes even when the new name's
   * already holds this content, as a rename that was cut off leaves it
   */
  readonly renamedFrom?: string;
}

export interface DefinitionRepository {
  findById(type: ModelTypeInput, id: DefinitionId): Promise<Definition | null>;

  findAll(type: ModelTypeInput): Promise<Definition[]>;

  findByName(type: ModelTypeInput, name: string): Promise<Definition | null>;

  findByNameGlobal(
    name: string,
  ): Promise<{ definition: Definition; type: ModelType } | null>;

  findAllGlobal(): Promise<{ definition: Definition; type: ModelType }[]>;

  /**
   * optional: lets a caller about to look up many names by findByNameGlobal
   * pay one walk for them
   */
  primeNameHints?(names: readonly string[]): Promise<void>;

  /**
   * optional: without it, a lookup by id only searches the registered types and
   * the primary definitions
   */
  findByIdGlobal?(
    id: DefinitionId,
  ): Promise<{ definition: Definition; type: ModelType } | null>;

  /**
   * ids are not guaranteed unique (a copied file keeps its id), so a caller
   * authorizing what is stored under an id must see all of them; without this,
   * callers fall back to findAllGlobal
   */
  findAllByIdGlobal?(
    id: DefinitionId,
  ): Promise<{ definition: Definition; type: ModelType }[]>;

  /**
   * one scan for a caller that needs findAllByIdGlobal for many ids: it groups
   * this by id instead of scanning once per id. Primary definitions come
   * first; auto-definitions are marked.
   */
  findAllIncludingAutoGlobal?(): Promise<
    { definition: Definition; type: ModelType; auto?: true }[]
  >;

  /**
   * every file that may hold a definition no lookup can return; optional: a
   * repository without files has none
   */
  findUnreadableDefinitions?(): Promise<UnreadableConfigFile[]>;

  /**
   * reads from where the repository last saw it, without scanning; null when
   * there is no hint or the file does not declare the id
   */
  findByIdCached?(
    id: DefinitionId,
  ): Promise<{ definition: Definition; type: ModelType } | null>;

  // undefined when the repository keeps no index; the index holds every
  // definition, so null is a final miss
  findByIdFromIndex?(
    id: DefinitionId,
  ): Promise<{ definition: Definition; type: ModelType } | null | undefined>;

  // misses a file rewritten in place to declare the name until its directory
  // changes
  findByNameGlobalFromIndex?(
    name: string,
  ): Promise<{ definition: Definition; type: ModelType } | null>;

  /**
   * runs fn while no other process creates a definition under this name; fn
   * looks the name up again before it creates one
   */
  withCreateLock?<T>(name: string, fn: () => Promise<T>): Promise<T>;

  /**
   * saves a definition a run by type has just created where every clone
   * sharing the datastore finds it, as a CLI run by type does
   */
  saveCreated?(type: ModelType, definition: Definition): Promise<void>;

  /** why nothing may run under the definition with this id */
  runRefusal?(id: string): Error | undefined;

  /**
   * a name the definition does not have yet is committed before its file is
   * written: DefinitionNameTakenError when another definition holds it, and no
   * file changes
   */
  save(
    type: ModelType,
    definition: Definition,
    options?: SaveDefinitionOptions,
  ): Promise<void>;

  /**
   * only files declaring id are removed; deleting a definition that does not
   * exist is a no-op
   */
  delete(type: ModelType, id: DefinitionId, name?: string): Promise<void>;

  nextId(): DefinitionId;

  getPath(type: ModelType, id: DefinitionId): string;
}
