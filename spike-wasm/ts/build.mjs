// Workaround: hoisted preview2-shim 0.30 has no default preopens, so the
// componentize-js splicer (itself a wasm component) can't read the WIT dir.
import { _setPreopens } from "@bytecodealliance/preview2-shim/filesystem";
_setPreopens({ "/": "/" });
const { componentize } = await import("@bytecodealliance/componentize-js");
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const [src, out, ...flags] = process.argv.slice(2);
const t = performance.now();
const { component } = await componentize({
  sourcePath: resolve(src),
  witPath: resolve("wit"),
  worldName: "extension",
  disableFeatures: flags.filter((f) => f.startsWith("-")).map((f) => f.slice(1)),
});
await writeFile(out, component);
console.log(`componentize ${src} -> ${out}: ${(performance.now() - t).toFixed(0)} ms, ${component.length} bytes`);
