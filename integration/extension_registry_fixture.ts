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

import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { createTarGz } from "../src/infrastructure/archive/tar_archive.ts";

/** a pulled extension with one model, as the registry serves it */
export async function buildExtensionArchive(
  name: string,
  version: string,
  dependencies: readonly string[] = [],
  /** shipped as workflows/w.yaml */
  workflow?: string,
  skill?: string,
): Promise<Uint8Array> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_ext_arc_" });
  try {
    const extDir = join(dir, "extension");
    await ensureDir(join(extDir, "models"));
    if (workflow !== undefined) {
      await ensureDir(join(extDir, "workflows"));
      await Deno.writeTextFile(join(extDir, "workflows", "w.yaml"), workflow);
    }
    if (skill !== undefined) {
      await ensureDir(join(extDir, "skills", skill));
      await Deno.writeTextFile(
        join(extDir, "skills", skill, "SKILL.md"),
        `---\nname: ${skill}\ndescription: test skill\n---\n`,
      );
    }
    await Deno.writeTextFile(
      join(extDir, "manifest.yaml"),
      `manifestVersion: 1\nname: "${name}"\nversion: "${version}"\n` +
        `models:\n  - m.ts\n` +
        (workflow !== undefined ? `workflows:\n  - w.yaml\n` : "") +
        (skill !== undefined ? `skills:\n  - ${skill}\n` : "") +
        (dependencies.length > 0
          ? `dependencies:\n${
            dependencies.map((dep) => `  - "${dep}"\n`).join("")
          }`
          : ""),
    );
    await Deno.writeTextFile(
      join(extDir, "models", "m.ts"),
      `export const model = { type: "${name}/m", version: "${version}", methods: {} };\n`,
    );
    await createTarGz(extDir, join(dir, "a.tar.gz"));
    return await Deno.readFile(join(dir, "a.tar.gz"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

export interface RegistryOptions {
  readonly name: string;
  /** by version */
  readonly archives: ReadonlyMap<string, Uint8Array>;
  readonly latest: { readonly version: string };
  readonly registry: string;
  readonly archiveHost: string;
}

/** answers the registry's requests for one extension, and refuses every other */
export function registryHandler(
  { name, archives, latest, registry, archiveHost }: RegistryOptions,
): (request: Request) => Response {
  const encoded = encodeURIComponent(name);
  return (request) => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    if (url.origin === archiveHost && path.startsWith(`/${name}/`)) {
      const archive = archives.get(path.slice(name.length + 2));
      if (archive) return new Response(new Uint8Array(archive));
    }
    if (url.origin === registry) {
      if (
        path === `/api/v1/extensions/${name}` ||
        url.pathname === `/api/v1/extensions/${encoded}`
      ) {
        return Response.json({
          id: "ext-1",
          name,
          namespace: name.split("/")[0],
          description: "registry fixture",
          repository: null,
          homepageUrl: null,
          license: null,
          platforms: [],
          labels: [],
          contentTypes: ["models"],
          contentNames: [],
          latestVersion: latest.version,
          author: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          yankedAt: null,
          yankReason: null,
          deprecatedAt: null,
          deprecatedByUserId: null,
          deprecationReason: null,
          supersededBy: null,
          repositoryVerified: null,
          repositoryVerifiedAt: null,
          repositoryVerifiedUrl: null,
          pullCount: 0,
        });
      }
      const download = path.match(/^\/api\/v1\/extensions\/.+@(.+)\/download$/);
      if (download) {
        return new Response(null, {
          status: 302,
          headers: { location: `${archiveHost}/${encoded}/${download[1]}` },
        });
      }
      if (path.endsWith("/versions")) {
        return new Response(null, { status: 404 });
      }
      if (path.endsWith("/checksum")) {
        return new Response(null, { status: 404 });
      }
      if (path.endsWith("/latest")) {
        return Response.json({ version: latest.version });
      }
    }
    throw new Error(
      `unexpected network request: ${request.method} ${request.url}`,
    );
  };
}
