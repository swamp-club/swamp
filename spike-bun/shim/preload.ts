import { plugin } from "bun";
import { npmSpecifierPlugin } from "./npm_specifier.ts";
import "./deno_shim.ts";
plugin(npmSpecifierPlugin);
