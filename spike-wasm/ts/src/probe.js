// Ambient-authority probe + baseline-size component (no zod).
import { log } from "swamp:extension/host@0.1.0";
export function describe() {
  return JSON.stringify({
    Deno: typeof Deno, process: typeof process, require: typeof require,
    fetch: typeof fetch, crypto: typeof crypto?.subtle, WebAssembly: typeof WebAssembly,
    AbortSignal_timeout: typeof AbortSignal?.timeout, AbortSignal_any: typeof AbortSignal?.any,
    TextEncoder: typeof TextEncoder, URL: typeof URL, structuredClone: typeof structuredClone,
  });
}
export async function execute(method, argsJson) {
  const { url } = JSON.parse(argsJson);
  try {
    const r = await fetch(url);
    return `fetched ${url}: ${r.status}`;
  } catch (e) {
    log("warning", `fetch ${url} failed: ${e}`);
    throw `${e.name}: ${e.message}`;
  }
}
