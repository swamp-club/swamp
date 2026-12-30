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

import {
  chooseServerTokenHolder,
  isLiveServerToken,
  type ServerTokenHolder,
  type ServerTokenResolution,
} from "../../domain/access/server_token_holders.ts";
import { ownNamespaceTerm } from "../../domain/data/namespace.ts";
import {
  createDefinitionId,
  type Definition,
} from "../../domain/definitions/definition.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  ServerTokenSchema,
  TOKEN_DATA_NAME,
} from "../../domain/models/access/server_token_model.ts";
import { isUuid } from "../../domain/models/uuid.ts";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { SwampError } from "../errors.ts";

const logger = getSwampLogger(["access", "token"]);

// serve cuts an error it sends a client at 512 characters
const MAX_NAMED_HOLDERS = 3;

type NamedDefinition = Pick<Definition, "id" | "name">;

export interface ServerTokenHolderDeps {
  /** the definition a login with the name reaches */
  findByName: (name: string) => Promise<NamedDefinition | null>;
  findById: (id: string) => Promise<NamedDefinition | null>;
  /** the stored token record, unchecked; null when the definition has none */
  readRecord: (definitionId: string) => Promise<unknown>;
  /** ids the catalog lists records of the name under */
  listDefinitionIds: (name: string) => Promise<string[]>;
  now?: () => number;
}

export type ServerTokenTarget =
  | {
    readonly kind: "found";
    readonly id: string;
    readonly name: string;
    readonly resolution: "current" | "shadowed";
  }
  | {
    readonly kind: "ambiguous";
    readonly name: string;
    readonly holders: readonly ServerTokenHolder[];
  }
  | { readonly kind: "orphaned"; readonly holder: ServerTokenHolder }
  | { readonly kind: "missing" };

export function createServerTokenHolderDeps(
  repoContext: Pick<
    RepositoryContext,
    "definitionRepo" | "unifiedDataRepo" | "dataQueryService"
  >,
): ServerTokenHolderDeps {
  const { definitionRepo, unifiedDataRepo, dataQueryService } = repoContext;
  return {
    findByName: (name) =>
      definitionRepo.findByName(SERVER_TOKEN_MODEL_TYPE, name),
    findById: (id) =>
      definitionRepo.findById(SERVER_TOKEN_MODEL_TYPE, createDefinitionId(id)),
    readRecord: async (definitionId) => {
      const content = await unifiedDataRepo.getContent(
        SERVER_TOKEN_MODEL_TYPE,
        definitionId,
        TOKEN_DATA_NAME,
      );
      if (content === null) return null;
      const text = new TextDecoder().decode(content);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    listDefinitionIds: async (name) => {
      const records = await dataQueryService.query(
        `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && ` +
          `name == "${TOKEN_DATA_NAME}" && ` +
          `modelName == ${JSON.stringify(name)} && ` +
          ownNamespaceTerm(unifiedDataRepo.namespace),
      ) as Array<{ modelId: string }>;
      return records.map((record) => record.modelId);
    },
  };
}

async function readHolder(
  deps: ServerTokenHolderDeps,
  definitionId: string,
  resolution: ServerTokenResolution,
): Promise<ServerTokenHolder | null> {
  const parsed = ServerTokenSchema.safeParse(
    await deps.readRecord(definitionId),
  );
  return parsed.success
    ? { definitionId, token: parsed.data, resolution }
    : null;
}

async function otherHolders(
  deps: ServerTokenHolderDeps,
  name: string,
  currentId: string | undefined,
): Promise<ServerTokenHolder[]> {
  const holders: ServerTokenHolder[] = [];
  let ids: string[];
  // the token login reaches must stay revocable when another cannot be read
  try {
    ids = await deps.listDefinitionIds(name);
  } catch (error) {
    logger.warn(
      "Could not look for other server tokens named {name}: {error}",
      { name, error: error instanceof Error ? error.message : String(error) },
    );
    return holders;
  }
  for (const id of new Set(ids)) {
    if (id === currentId) continue;
    try {
      const definition = await deps.findById(id);
      if (definition !== null && definition.name !== name) continue;
      const holder = await readHolder(
        deps,
        id,
        definition === null ? "orphaned" : "shadowed",
      );
      if (holder !== null) holders.push(holder);
    } catch (error) {
      logger.warn(
        "Could not read server token {name} of definition {id}: {error}",
        {
          name,
          id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
  return holders;
}

/** resolves each listed record once per name; undefined when it cannot be told */
export function createServerTokenResolutionLookup(
  deps: Pick<ServerTokenHolderDeps, "findByName" | "findById">,
): (
  definitionId: string,
  tokenName: string,
) => Promise<ServerTokenResolution | undefined> {
  const currentIds = new Map<string, string | undefined>();
  return async (definitionId, tokenName) => {
    try {
      if (!currentIds.has(tokenName)) {
        currentIds.set(tokenName, (await deps.findByName(tokenName))?.id);
      }
      if (currentIds.get(tokenName) === definitionId) return "current";
      const definition = await deps.findById(definitionId);
      if (definition === null) return "orphaned";
      // a renamed definition is reached by its new name, not by the record's
      return definition.name === tokenName ? "shadowed" : undefined;
    } catch (error) {
      logger.warn(
        "Could not tell whether login reaches server token {name}: {error}",
        {
          name: tokenName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return undefined;
    }
  };
}

/** the token a name or a definition id means; a name is tried first */
export async function resolveServerToken(
  deps: ServerTokenHolderDeps,
  idOrName: string,
): Promise<ServerTokenTarget> {
  const current = await deps.findByName(idOrName);
  if (current === null && isUuid(idOrName)) {
    const definition = await deps.findById(idOrName);
    if (definition === null) {
      const orphan = await readHolder(deps, idOrName, "orphaned");
      return orphan === null
        ? { kind: "missing" }
        : { kind: "orphaned", holder: orphan };
    }
    const reached = await deps.findByName(definition.name);
    return {
      kind: "found",
      id: definition.id,
      name: definition.name,
      resolution: reached?.id === definition.id ? "current" : "shadowed",
    };
  }

  const holders = await otherHolders(deps, idOrName, current?.id);
  let unreadable = false;
  if (current !== null) {
    const record = await deps.readRecord(current.id);
    const parsed = ServerTokenSchema.safeParse(record);
    if (parsed.success) {
      holders.push({
        definitionId: current.id,
        token: parsed.data,
        resolution: "current",
      });
    } else unreadable = record !== null;
  }

  const choice = chooseServerTokenHolder(holders, (deps.now ?? Date.now)());
  switch (choice.kind) {
    case "chosen":
      return {
        kind: "found",
        id: choice.holder.definitionId,
        name: idOrName,
        resolution: choice.holder.resolution === "current"
          ? "current"
          : "shadowed",
      };
    case "ambiguous":
      return { kind: "ambiguous", name: idOrName, holders: choice.holders };
    case "orphaned":
    case "none":
      // the method run reports what is wrong with a record that does not parse
      if (current !== null && unreadable) {
        return {
          kind: "found",
          id: current.id,
          name: current.name,
          resolution: "current",
        };
      }
      return choice.kind === "orphaned" ? choice : { kind: "missing" };
  }
}

/** a live token of the name that login does not reach, which a mint would hide */
export async function findShadowedLiveToken(
  deps: ServerTokenHolderDeps,
  name: string,
): Promise<ServerTokenHolder | undefined> {
  const current = await deps.findByName(name);
  const nowMs = (deps.now ?? Date.now)();
  return (await otherHolders(deps, name, current?.id)).find((holder) =>
    holder.resolution === "shadowed" && isLiveServerToken(holder.token, nowMs)
  );
}

export function serverTokenNotFound(name: string): SwampError {
  return {
    code: "model_not_found",
    message: `Server token '${name}' not found. ` +
      "Use 'swamp access token list' to see existing tokens.",
  };
}

export function serverTokenChangedUnderLock(name: string): SwampError {
  return {
    code: "token_changed",
    message: `Server token '${name}' was changed by another operation while ` +
      "this one waited for its lock; run it again",
  };
}

/** why a target names no single token to act on */
export function serverTokenTargetRefusal(
  target: Exclude<ServerTokenTarget, { kind: "found" }>,
  idOrName: string,
): SwampError {
  switch (target.kind) {
    case "missing":
      return serverTokenNotFound(idOrName);
    case "orphaned":
      return {
        code: "token_orphaned",
        message: `Server token '${target.holder.token.name}' ` +
          `(${target.holder.definitionId}) has a record but no definition, so ` +
          `no one can log in with it and it cannot be changed. ` +
          `Its expiry date is ${target.holder.token.expiresAt}.`,
      };
    case "ambiguous": {
      const shown = target.holders.slice(0, MAX_NAMED_HOLDERS).map((h) =>
        `${h.definitionId} (${h.token.principalId}, expires ${h.token.expiresAt})`
      );
      const more = target.holders.length - shown.length;
      return {
        code: "token_ambiguous",
        message:
          `${target.holders.length} active server tokens are named '${target.name}'. ` +
          `Use an id instead of the name: ${shown.join(", ")}` +
          (more > 0 ? `, and ${more} more` : ""),
      };
    }
  }
}
