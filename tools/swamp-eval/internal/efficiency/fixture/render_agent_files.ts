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

// Renders the instructions file, settings and bundled skills that `swamp repo
// init --tool claude` would write, from a checkout's source rather than a
// binary: a compiled binary in a throwaway HOME is stopped by the account gate.
// usage: deno run -A --no-lock --config <checkout>/deno.json render_agent_files.ts <checkout> <out>
import { join, toFileUrl } from "@std/path";

const [checkout, out] = Deno.args;
await Deno.mkdir(out, { recursive: true });
// Inside out, so the skills move with a rename on the same filesystem.
const home = await Deno.makeTempDir({ dir: out, prefix: "home-" });
try {
  // The checkout is only known at run time, so these are the slices used.
  type RepoServiceModule = {
    RepoService: new (
      version: string,
      dirs: { homeDir: string; configDir: string },
    ) => { init(path: unknown, options: { tools: string[] }): Promise<unknown> };
  };
  type RepoPathModule = { RepoPath: { create(path: string): unknown } };
  const load = (p: string) => import(toFileUrl(join(checkout, p)).href);
  const { RepoService } = await load(
    "src/domain/repo/repo_service.ts",
  ) as RepoServiceModule;
  const { RepoPath } = await load(
    "src/domain/repo/repo_path.ts",
  ) as RepoPathModule;
  const repo = join(out, "repo");
  await Deno.mkdir(repo, { recursive: true });
  const service = new RepoService("0.0.0", {
    homeDir: home,
    configDir: join(home, ".config", "swamp"),
  });
  await service.init(RepoPath.create(repo), { tools: ["claude"] });
  await Deno.rename(join(home, ".claude", "skills"), join(out, "skills"));
} finally {
  await Deno.remove(home, { recursive: true });
}
