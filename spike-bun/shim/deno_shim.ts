// Tiny `Deno` global so Deno-targeted extension source runs unchanged on Bun.
// Only the surface extensions actually touch; everything else throws loudly.
import { readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile, mkdir, stat, rm } from "node:fs/promises";
import { spawn } from "node:child_process";

const notImpl = (name: string) => () => {
  throw new Error(`Deno shim: Deno.${name} is not implemented`);
};

const env = {
  get: (k: string) => process.env[k],
  set: (k: string, v: string) => { process.env[k] = v; },
  has: (k: string) => k in process.env,
  delete: (k: string) => { delete process.env[k]; },
  toObject: () => ({ ...process.env }) as Record<string, string>,
};

class Command {
  constructor(private cmd: string, private opts: { args?: string[]; cwd?: string; env?: Record<string, string>; stdin?: string } = {}) {}
  output(): Promise<{ code: number; success: boolean; stdout: Uint8Array; stderr: Uint8Array }> {
    return new Promise((resolve, reject) => {
      const p = spawn(this.cmd, this.opts.args ?? [], { cwd: this.opts.cwd, env: this.opts.env ? { ...process.env, ...this.opts.env } : process.env });
      const out: Buffer[] = [], err: Buffer[] = [];
      p.stdout.on("data", (b) => out.push(b));
      p.stderr.on("data", (b) => err.push(b));
      p.on("error", reject);
      p.on("close", (code) => resolve({ code: code ?? 1, success: code === 0, stdout: new Uint8Array(Buffer.concat(out)), stderr: new Uint8Array(Buffer.concat(err)) }));
    });
  }
}

class NotFound extends Error { override name = "NotFound"; }

const wrapNotFound = async <T>(f: () => Promise<T>) => {
  try { return await f(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new NotFound((e as Error).message);
    throw e;
  }
};

(globalThis as unknown as { Deno: unknown }).Deno = {
  env,
  args: process.argv.slice(2),
  pid: process.pid,
  build: { os: process.platform === "win32" ? "windows" : process.platform, arch: process.arch === "x64" ? "x86_64" : "aarch64" },
  cwd: () => process.cwd(),
  exit: (c?: number) => process.exit(c),
  readTextFile: (p: string) => wrapNotFound(() => readFile(p, "utf8")),
  readTextFileSync: (p: string) => readFileSync(p, "utf8"),
  readFile: (p: string) => wrapNotFound(async () => new Uint8Array(await readFile(p))),
  writeTextFile: (p: string, d: string) => writeFile(p, d),
  writeTextFileSync: (p: string, d: string) => writeFileSync(p, d),
  mkdir: (p: string, o?: { recursive?: boolean }) => mkdir(p, o).then(() => {}),
  stat: (p: string) => wrapNotFound(async () => { const s = await stat(p); return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size, mtime: s.mtime }; }),
  remove: (p: string, o?: { recursive?: boolean }) => rm(p, { recursive: o?.recursive, force: false }),
  Command,
  errors: { NotFound, PermissionDenied: class PermissionDenied extends Error {} },
  serve: notImpl("serve"),
  openKv: notImpl("openKv"),
};
