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

import { join } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import {
  type LocalServeMark,
  localServeMark,
} from "../../domain/serve/local_serve.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import {
  messageOf,
  readCapped,
  removeIfPresent,
} from "./hosted_workspace_file_repository.ts";

const MARK_FILE_SUFFIX = ".local.yaml";
const MAX_MARK_FILE_BYTES = 8 * 1024;

const isoTime = z.union([z.string().min(1), z.date()]).transform((value) =>
  value instanceof Date ? value.toISOString() : value
);

// a field a newer swamp wrote is ignored, so its mark still routes
const MarkSchema = z.object({
  folder: z.string().min(1),
  installedService: z.boolean(),
  signIn: z.object({
    username: z.string().min(1),
    createdAt: isoTime,
    expiresAt: isoTime,
  }).strict()
    .optional(),
});

export type LocalServeMarkRead =
  | { readonly kind: "found"; readonly mark: LocalServeMark }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

export function localServeMarkPath(stateDir: string, name: string): string {
  return join(stateDir, `${parseWorkspaceName(name)}${MARK_FILE_SUFFIX}`);
}

/** a missing or unreadable state folder has none */
export async function hasLocalServeMarks(stateDir: string): Promise<boolean> {
  try {
    for await (const entry of Deno.readDir(stateDir)) {
      if (entry.name.endsWith(MARK_FILE_SUFFIX)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** one mark per workspace that swamp serve local up started, in the host's state folder */
export class LocalServeMarkFileRepository {
  constructor(private readonly stateDir: string) {}

  async find(name: string): Promise<LocalServeMarkRead> {
    const path = localServeMarkPath(this.stateDir, name);
    const unreadable = (reason: string): LocalServeMarkRead => ({
      kind: "unreadable",
      reason: `${path} cannot be read: ${reason}`,
    });
    let text: string | null;
    try {
      text = await readCapped(path, MAX_MARK_FILE_BYTES);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
      return unreadable(messageOf(error));
    }
    if (text === "not a file") return unreadable("it is not a regular file");
    if (text === null) {
      return unreadable(`it is larger than ${MAX_MARK_FILE_BYTES} bytes`);
    }
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch {
      return unreadable("it is not valid YAML");
    }
    const parsed = MarkSchema.safeParse(raw);
    if (!parsed.success) return unreadable(parsed.error.issues[0].message);
    return { kind: "found", mark: localServeMark({ name, ...parsed.data }) };
  }

  async save(mark: LocalServeMark): Promise<void> {
    const { name, ...content } = localServeMark(mark);
    await atomicWriteTextFile(
      localServeMarkPath(this.stateDir, name),
      stringifyYaml(content),
      { mode: 0o600 },
    );
  }

  async remove(name: string): Promise<void> {
    await removeIfPresent(localServeMarkPath(this.stateDir, name));
  }
}
