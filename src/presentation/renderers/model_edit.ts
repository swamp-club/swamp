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
import type { ModelEditEvent } from "../../libswamp/models/edit.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import {
  escapeLogTemplate,
  getSwampLogger,
} from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";

class LogModelEditRenderer implements Renderer<ModelEditEvent> {
  handlers(): EventHandlers<ModelEditEvent> {
    const logger = getSwampLogger(["model", "edit"]);
    return {
      resolving: () => {},
      launching: (e) => {
        if (e.data.waitsForExit) {
          logger.info(
            "Launching {editor} for {path}; waiting for it to close",
            { editor: e.data.editor, path: e.data.path },
          );
          return;
        }
        logger.info("Launching {editor} for {path}", {
          editor: e.data.editor,
          path: e.data.path,
        });
      },
      completed: (e) => {
        const data = e.data;
        if (data.status === "opened") {
          logger.info(
            "Opening {editType} file in {editor}: {name} ({type}) at {path}",
            {
              editType: data.editType,
              editor: data.editor,
              name: data.name,
              type: data.type,
              path: data.path,
            },
          );
        } else if (data.status === "unchanged") {
          logger.info(
            "No changes to {editType} {name} ({type}); nothing was saved",
            { editType: data.editType, name: data.name, type: data.type },
          );
        } else if (data.editor) {
          logger.info(
            "Saved {editType} from {editor}: {name} ({type}) at {path}",
            {
              editType: data.editType,
              editor: data.editor,
              name: data.name,
              type: data.type,
              path: data.path,
            },
          );
        } else {
          logger.info(
            "Updated {editType} from stdin: {name} ({type}) at {path}",
            {
              editType: data.editType,
              name: data.name,
              type: data.type,
              path: data.path,
            },
          );
        }
        for (const warning of data.warnings ?? []) {
          logger.warn(escapeLogTemplate(escapeControlCharacters(warning)));
        }
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

class JsonModelEditRenderer implements Renderer<ModelEditEvent> {
  handlers(): EventHandlers<ModelEditEvent> {
    return {
      resolving: () => {},
      launching: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

export function createModelEditRenderer(
  mode: OutputMode,
): Renderer<ModelEditEvent> {
  switch (mode) {
    case "json":
      return new JsonModelEditRenderer();
    case "log":
      return new LogModelEditRenderer();
  }
}
