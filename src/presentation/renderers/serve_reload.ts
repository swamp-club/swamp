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

import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { ServeReloadResponse } from "../../serve/protocol.ts";
import { settingsReportLines } from "../../serve/serve_reload_summary.ts";

const logger = getSwampLogger(["serve", "reload"]);

export interface ServeReloadRenderer {
  render(result: ServeReloadResponse): void;
}

class LogServeReloadRenderer implements ServeReloadRenderer {
  render(result: ServeReloadResponse): void {
    if (!result.success) {
      logger.error`Extension reload failed`;
      for (const error of result.errors) {
        logger.error`${error}`;
      }
      return;
    }

    logger.info`Reloaded ${result.reloadedCount} extension type(s)`;

    if (result.triggerOverridesChanged && result.triggerOverridesChanged > 0) {
      logger.info(
        "Reloaded {count} trigger override(s) from serve.yaml",
        { count: result.triggerOverridesChanged },
      );
    }

    if (result.webhooksReloaded && result.webhooksReloaded > 0) {
      logger.info(
        "Applied {count} webhook route change(s) from serve.yaml and route files",
        { count: result.webhooksReloaded },
      );
    }

    if (result.auditSinks !== undefined) {
      logger.info("Audit sinks in force: {count}", {
        count: result.auditSinks,
      });
    }

    if (result.eventSources !== undefined) {
      logger.info("Event sources in force: {count}", {
        count: result.eventSources,
      });
    }

    if (result.settings) {
      const lines = settingsReportLines(result.settings);
      for (const line of lines.info) logger.info`${line}`;
      for (const line of lines.warn) logger.warn`${line}`;
    }

    for (const warning of result.warnings ?? []) {
      logger.warn`${warning}`;
    }

    // partial failures: the rest of the reload applied
    for (const error of result.errors) {
      logger.error`${error}`;
    }
  }
}

class JsonServeReloadRenderer implements ServeReloadRenderer {
  render(result: ServeReloadResponse): void {
    writeOutput(JSON.stringify(result, null, 2));
  }
}

export function createServeReloadRenderer(
  mode: OutputMode,
): ServeReloadRenderer {
  switch (mode) {
    case "json":
      return new JsonServeReloadRenderer();
    case "log":
      return new LogServeReloadRenderer();
  }
}
