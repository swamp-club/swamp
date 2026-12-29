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

import { z } from "zod";
import { hasControlCharacter } from "../control_characters.ts";

/** the SEP-2640 skill description limit, so a skill can be derived as written */
export const GUIDANCE_DESCRIPTION_MAX_LENGTH = 1024;

/** leaves room under clients' tool-output limits for the definition beside it */
export const GUIDANCE_BODY_MAX_BYTES = 32 * 1024;

const encoder = new TextEncoder();

export const WorkflowGuidanceSchema = z.object({
  description: z.string()
    .refine((text) => text.trim().length > 0, {
      message: "guidance.description must not be empty.",
    })
    .refine((text) => text.length <= GUIDANCE_DESCRIPTION_MAX_LENGTH, {
      message:
        `guidance.description must be at most ${GUIDANCE_DESCRIPTION_MAX_LENGTH} characters.`,
    })
    .refine((text) => !hasControlCharacter(text), {
      message:
        "guidance.description must be one line, with no line breaks or control characters.",
    }),
  body: z.string()
    .refine((text) => text.trim().length > 0, {
      message: "guidance.body must not be empty.",
    })
    .refine((text) => encoder.encode(text).length <= GUIDANCE_BODY_MAX_BYTES, {
      message: `guidance.body must be at most ${
        GUIDANCE_BODY_MAX_BYTES / 1024
      } KiB.`,
    }),
}).strict();

export type WorkflowGuidance = z.infer<typeof WorkflowGuidanceSchema>;
