// The Deno shim is part of the runner so bundled/compiled extensions still see `Deno`.
import "../shim/deno_shim.ts";
// Extension runner: one process per extension. Newline-delimited JSON-RPC 2.0
// on stdin/stdout. stdout is the protocol channel, so console.log is diverted.
console.log = console.error;
console.info = console.error;

type Json = unknown;
type Msg = { jsonrpc: "2.0"; id?: number; method?: string; params?: Json; result?: Json; error?: { code: number; message: string; data?: Json } };

let nextId = 1;
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
const aborts = new Map<number, AbortController>();

function send(m: Msg) { process.stdout.write(JSON.stringify(m) + "\n"); }
function call(method: string, params: Json): Promise<Json> {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
function notify(method: string, params: Json) { send({ jsonrpc: "2.0", method, params }); }

// deno-lint-ignore no-explicit-any
let mod: any;
// deno-lint-ignore no-explicit-any
const vaults = new Map<string, any>();

function makeLogger(cat: string) {
  const lvl = (level: string) => (message: string, properties?: Record<string, unknown>) =>
    notify("log", { level, category: cat, message, properties });
  return { debug: lvl("debug"), info: lvl("info"), warning: lvl("warning"), warn: lvl("warning"), error: lvl("error") };
}

const handlers: Record<string, (p: any, id: number) => Promise<Json>> = {
  async load(p) {
    const t0 = performance.now();
    mod = await import(p.path);
    const def = mod.model ?? mod.vault;
    return {
      kind: mod.model ? "model" : "vault",
      type: def.type,
      methods: mod.model ? Object.keys(def.methods) : ["get", "put", "list", "delete"],
      importMs: +(performance.now() - t0).toFixed(1),
    };
  },
  async ping() { return { pong: true }; },
  async "model.execute"(p, id) {
    const def = mod.model;
    const m = def.methods[p.method];
    if (!m) throw new Error(`unknown method ${p.method}`);
    const args = m.arguments.parse(p.args);
    const globalArgs = def.globalArguments.parse(p.globalArgs ?? {});
    const ac = new AbortController();
    aborts.set(id, ac);
    try {
      // Serializable MethodContext: every host capability is an RPC.
      const context = {
        globalArgs,
        logger: makeLogger(`${def.type}.${p.method}`),
        signal: ac.signal,
        writeResource: (specName: string, name: string, data: Record<string, unknown>) => {
          const spec = def.resources?.[specName];
          if (spec?.schema) spec.schema.parse(data); // validate in-child, before crossing the boundary
          return call("writeResource", { specName, name, data }) as Promise<{ name: string }>;
        },
        readResource: (name: string) => call("readResource", { name }),
        vault: { get: (vault: string, key: string) => call("vault.get", { vault, key }) },
      };
      return await m.execute(args, context);
    } finally { aborts.delete(id); }
  },
  async "vault.op"(p) {
    let v = vaults.get(p.name);
    if (!v) { v = mod.vault.createProvider(p.name, p.config); vaults.set(p.name, v); }
    return await v[p.op](...(p.params ?? []));
  },
};

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Msg;
    if (msg.method === "$/cancel") { aborts.get((msg.params as { id: number }).id)?.abort(); continue; }
    if (msg.method && msg.id !== undefined) {
      const h = handlers[msg.method];
      const id = msg.id;
      (h ? h(msg.params, id) : Promise.reject(new Error(`no method ${msg.method}`))).then(
        (result) => send({ jsonrpc: "2.0", id, result: result ?? null }),
        (e: Error) => send({ jsonrpc: "2.0", id, error: { code: -32000, message: e.message, data: { name: e.name, stack: e.stack } } }),
      );
    } else if (msg.id !== undefined) {
      const w = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) w?.reject(Object.assign(new Error(msg.error.message), msg.error.data ?? {}));
      else w?.resolve(msg.result);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
