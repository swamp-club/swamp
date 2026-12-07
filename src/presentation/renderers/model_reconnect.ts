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

import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  ModelReconnectData,
  ModelReconnectEvent,
  ModelReconnectPlan,
} from "../../libswamp/models/reconnect.ts";
import type { SwampError } from "../../libswamp/errors.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNoun,
} from "../command_surface.ts";

function reconnectError(error: SwampError): UserError {
  return carryModelWording(error, new UserError(error.message, error.code));
}

export function logReconnectPlan(
  plan: ModelReconnectPlan,
  surface: CommandSurface,
): void {
  const logger = getSwampLogger(["model", "reconnect"]);
  logger.info(`Reconnect ${surfaceNoun(surface)} {name} ({type})`, {
    name: plan.name,
    type: plan.type,
  });
  if (plan.current) {
    logger.info("  bound now to {id}, which holds {count} data version(s)", {
      id: plan.current.id,
      count: plan.current.dataCount,
    });
  } else {
    logger.info("  not bound to any definition");
  }
  logger.info("  bind to {id}, which holds {count} data version(s)", {
    id: plan.target.id,
    count: plan.target.dataCount,
  });
}

class LogModelReconnectRenderer implements Renderer<ModelReconnectEvent> {
  constructor(
    private readonly surface: CommandSurface,
    private readonly shownPlan: ModelReconnectPlan | undefined,
  ) {}

  handlers(): EventHandlers<ModelReconnectEvent> {
    const logger = getSwampLogger(["model", "reconnect"]);
    return {
      completed: (e) => {
        const data: ModelReconnectData = e.data;
        if (data.alreadyConnected) {
          logger.info("{name} is already bound to {id}; nothing written", {
            name: data.name,
            id: data.target.id,
          });
          return;
        }
        // planned again under the lock: a binding moved since the preview
        // is shown again
        if (
          this.shownPlan === undefined ||
          this.shownPlan.target.id !== data.target.id ||
          this.shownPlan.current?.id !== data.current?.id
        ) {
          logReconnectPlan(data, this.surface);
        }
        if (!data.written) {
          logger.info("Nothing written; run again with --yes to reconnect");
          return;
        }
        logger.info("Reconnected {name} to {id}", {
          name: data.name,
          id: data.target.id,
        });
        if (data.current && data.current.dataCount > 0) {
          logger.info(
            "The data recorded under {id} now has no definition; 'swamp data prune' removes it",
            { id: data.current.id },
          );
        }
      },
      error: (e) => {
        throw reconnectError(e.error);
      },
    };
  }
}

class JsonModelReconnectRenderer implements Renderer<ModelReconnectEvent> {
  handlers(): EventHandlers<ModelReconnectEvent> {
    return {
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw reconnectError(e.error);
      },
    };
  }
}

export function createModelReconnectRenderer(
  mode: OutputMode,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
  shownPlan?: ModelReconnectPlan,
): Renderer<ModelReconnectEvent> {
  switch (mode) {
    case "json":
      return new JsonModelReconnectRenderer();
    case "log":
      return new LogModelReconnectRenderer(surface, shownPlan);
  }
}

export function renderModelReconnectCancelled(mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify({ cancelled: true }, null, 2));
  } else {
    getSwampLogger(["model", "reconnect"]).warn("Reconnect cancelled.");
  }
}
