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
import { isBoundedRecordGuard } from "../../domain/untrusted_parse.ts";
import { serverRequestSchemas } from "../connection.ts";
import type { CatalogTool } from "./request_catalog.ts";

/** how a client reads a long reply, which an agent's requester never needs */
const TRANSPORT_FIELDS: ReadonlySet<string> = new Set(["inParts"]);

/** the tool's arguments: the request's own payload schema, less what is left out */
export function toolArguments(tool: CatalogTool): z.ZodObject {
  const hidden = new Set<string>([
    ...TRANSPORT_FIELDS,
    ...(tool.leaveOut ?? []),
    ...Object.keys(tool.fixed ?? {}),
  ]);
  const described = (tool.args ?? {}) as Record<string, string | undefined>;
  const required = new Set<string>(tool.required ?? []);
  const fields = Object.entries(payloadShape(tool.request))
    .filter(([name]) => !hidden.has(name))
    .map(([name, schema]) => {
      const text = described[name];
      const given = required.has(name) && schema instanceof z.ZodOptional
        ? schema.unwrap() as z.ZodType
        : schema;
      return [name, text === undefined ? given : given.describe(text)];
    });
  // strict, so the model is told of an argument that would be ignored
  return z.strictObject(Object.fromEntries(fields));
}

export function toolInputSchema(
  schema: z.ZodObject,
): Record<string, unknown> {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    // a bounded record is a size check, then the record the model should see
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      if (!(def.type === "pipe" && "in" in def && "out" in def)) return;
      if (!isBoundedRecordGuard(def.in)) return;
      const { $schema: _inner, ...record } = z.toJSONSchema(
        def.out as z.ZodType,
      );
      Object.assign(jsonSchema, record);
    },
  }) as Record<string, unknown>;
  return json;
}

function payloadShape(request: string): Record<string, z.ZodType> {
  const schema = serverRequestSchemas().find((candidate) =>
    ((candidate as z.ZodObject).shape.type as z.ZodLiteral<string>).value ===
      request
  );
  if (schema === undefined) {
    throw new Error(`No request schema for ${request}`);
  }
  let payload: unknown = (schema as z.ZodObject).shape.payload;
  if (payload instanceof z.ZodOptional) payload = payload.unwrap();
  return payload instanceof z.ZodObject
    ? payload.shape as Record<string, z.ZodType>
    : {};
}
