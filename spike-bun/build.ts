// Bundle extensions with Bun.build from the UNCHANGED Deno sources (npm: plugin).
import { npmSpecifierPlugin } from "./shim/npm_specifier.ts";
const root = import.meta.dir;
const entries = {
  typesafe_ai: `${root}/ext/orig/typesafe-ai/extensions/models/typesafe_ai.ts`,
  aws_sm: `${root}/ext/orig/aws-sm/extensions/vaults/aws_sm.ts`,
  probe: `${root}/ext/probe/probe.ts`,
};
for (const variant of ["inline", "zod-external", "inline-min"] as const) {
  for (const [name, entry] of Object.entries(entries)) {
    const t0 = performance.now();
    const r = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      format: "esm",
      minify: variant === "inline-min",
      external: variant === "zod-external" ? ["zod"] : [],
      plugins: [npmSpecifierPlugin],
      outdir: variant === "inline" ? `${root}/dist` : `${root}/dist/${variant}`,
      naming: `${name}.js`,
    });
    const ms = performance.now() - t0;
    if (!r.success) { console.error(name, variant, r.logs); continue; }
    const size = r.outputs[0].size;
    console.log(`${variant.padEnd(13)} ${name.padEnd(12)} ${(size / 1024).toFixed(1).padStart(8)} KiB  ${ms.toFixed(0).padStart(5)} ms`);
  }
}
