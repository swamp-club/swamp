// Maps Deno-style `npm:pkg@1.2.3/sub` specifiers to bare `pkg/sub`, resolved
// from node_modules. Used both as a runtime plugin (preload) and a Bun.build plugin.
import type { BunPlugin } from "bun";

export function stripNpm(spec: string): string {
  let s = spec.slice(4);
  const scoped = s.startsWith("@");
  const parts = s.split("/");
  const nameParts = scoped ? parts.slice(0, 2) : parts.slice(0, 1);
  const rest = scoped ? parts.slice(2) : parts.slice(1);
  const last = nameParts.length - 1;
  nameParts[last] = nameParts[last].replace(/@[^@]*$/, "");
  return [...nameParts, ...rest].join("/");
}

export const npmSpecifierPlugin: BunPlugin = {
  name: "deno-npm-specifiers",
  setup(build) {
    // Bun parses `npm:zod@4` as namespace "npm" + path "zod@4"; handle both forms.
    const handler = (args: { path: string; namespace?: string; resolveDir?: string; importer: string }) => {
      const bare = stripNpm(args.path.startsWith("npm:") ? args.path : `npm:${args.path}`);
      if (build.config?.external?.includes(bare)) return { path: bare, external: true };
      return { path: Bun.resolveSync(bare, args.resolveDir ?? args.importer) };
    };
    build.onResolve({ filter: /.*/, namespace: "npm" }, handler);
    build.onResolve({ filter: /^npm:/ }, handler);
  },
};
