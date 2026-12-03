// Minimal host: spawns an extension runner, speaks NDJSON JSON-RPC over stdio,
// services child->host callbacks (log, writeResource, readResource, vault.get).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

export class ExtensionProcess {
  constructor(cmd, args, { env, onLog } = {}) {
    this.t0 = performance.now();
    this.child = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"], env, cwd: process.env.CHILD_CWD });
    this.nextId = 1; this.pending = new Map(); this.buf = "";
    this.resources = new Map(); this.vaultSecrets = new Map([["main/TYPESAFE_API_KEY", "ts-from-vault"]]);
    this.onLog = onLog ?? ((p) => console.error(`  [child ${p.level}] ${p.category}: ${p.message} ${p.properties ? JSON.stringify(p.properties) : ""}`));
    this.child.stdout.on("data", (c) => this.#onData(c));
    this.exited = new Promise((r) => this.child.on("exit", (code, sig) => {
      for (const w of this.pending.values()) w.reject(new Error(`extension process exited (code ${code}, signal ${sig})`));
      this.pending.clear(); r({ code, sig });
    }));
  }
  rss() {
    try { return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${this.child.pid}/status`, "utf8"))[1]); } catch { return NaN; }
  }
  #send(m) { this.child.stdin.write(JSON.stringify(m) + "\n"); }
  call(method, params) {
    const id = this.nextId++;
    this.#send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async #handle(method, p) {
    switch (method) {
      case "writeResource": this.resources.set(p.name, { spec: p.specName, data: p.data }); return { name: p.name, specName: p.specName, version: 1 };
      case "readResource": return this.resources.get(p.name)?.data ?? null;
      case "vault.get": { const v = this.vaultSecrets.get(`${p.vault}/${p.key}`); if (v === undefined) throw new Error(`no secret ${p.key}`); return v; }
      default: throw new Error(`host: no method ${method}`);
    }
  }
  #onData(chunk) {
    this.buf += chunk.toString("utf8");
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.method && m.id === undefined) { if (m.method === "log") this.onLog(m.params); continue; }
      if (m.method) {
        this.#handle(m.method, m.params).then(
          (result) => this.#send({ jsonrpc: "2.0", id: m.id, result }),
          (e) => this.#send({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: e.message } }));
        continue;
      }
      const w = this.pending.get(m.id); this.pending.delete(m.id);
      if (m.error) w?.reject(Object.assign(new Error(m.error.message), { data: m.error.data })); else w?.resolve(m.result);
    }
  }
  async close() { this.child.stdin.end(); return await this.exited; }
}
