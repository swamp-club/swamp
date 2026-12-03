// usage: node host/e2e.mjs <mode>   mode = shim | codemod | bundle | compiled
import { ExtensionProcess } from "./rpc_host.mjs";
import { typesafeMock, awsSmMock, requests } from "./mocks.mjs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const mode = process.argv[2] ?? "shim";
const bun = `${root}/node_modules/.bin/bun`;
const exts = {
  shim:     { ts: `${root}/ext/orig/typesafe-ai/extensions/models/typesafe_ai.ts`, aws: `${root}/ext/orig/aws-sm/extensions/vaults/aws_sm.ts`, probe: `${root}/ext/probe/probe.ts` },
  codemod:  { ts: `${root}/ext/codemod/typesafe-ai/extensions/models/typesafe_ai.ts`, aws: `${root}/ext/codemod/aws-sm/extensions/vaults/aws_sm.ts`, probe: `${root}/ext/codemod/probe/probe.ts` },
  bundle:   { ts: `${root}/dist/typesafe_ai.js`, aws: `${root}/dist/aws_sm.js`, probe: `${root}/dist/probe.js` },
  compiled: { ts: `${root}/dist/typesafe_ai.js`, aws: `${root}/dist/aws_sm.js`, probe: `${root}/dist/probe.js` },
}[mode];
// SANDBOX=net|nonet wraps the compiled runner in bubblewrap: read-only /usr + the dist dir only.
const sandbox = process.env.SANDBOX;
const bwrap = (cmd, args) => ["bwrap", ["--die-with-parent", "--unshare-all", ...(sandbox === "net" ? ["--share-net"] : []),
  "--ro-bind", "/usr", "/usr", "--ro-bind", "/nix/store", "/nix/store", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
  "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf", "--ro-bind", "/etc/ssl", "/etc/ssl",
  "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", `${root}/dist`, `${root}/dist`, "--chdir", "/", cmd, ...args]];
const runnerCmd = () => sandbox ? bwrap(`${root}/dist/runner-linux-x64`, []) : mode === "compiled" ? [`${root}/dist/runner-linux-x64`, []]
  : mode === "shim" ? [bun, ["--preload", `${root}/shim/preload.ts`, `${root}/runner/runner.ts`]]
  : [bun, [`${root}/runner/runner.ts`]];

const ts = await typesafeMock();
const sm = await awsSmMock();
const baseEnv = {
  PATH: process.env.PATH, HOME: `${root}/fakehome`,
  AWS_ACCESS_KEY_ID: "AKIDSPIKE", AWS_SECRET_ACCESS_KEY: "spike-secret", AWS_REGION: "us-east-1",
  AWS_ENDPOINT_URL_SECRETS_MANAGER: sm.url, AWS_EC2_METADATA_DISABLED: "true",
  AWS_CONFIG_FILE: `${root}/fakehome/nope`, AWS_SHARED_CREDENTIALS_FILE: `${root}/fakehome/nope`,
};

// --- typesafe-ai: noul ---
{
  const [cmd, args] = runnerCmd();
  const p = new ExtensionProcess(cmd, args, { env: baseEnv });
  console.log("load:", await p.call("load", { path: exts.ts }));
  // apiKey comes from the host vault via RPC; the model receives it as a resolved global arg
  // (mirroring how swamp resolves ${{ vault.get(...) }} host-side before execute).
  const apiKey = p.vaultSecrets.get("main/TYPESAFE_API_KEY");
  const r = await p.call("model.execute", {
    method: "noul",
    args: { state: { ticket: "Customer says the app crashed twice" }, instructions: "Is the customer angry?" },
    globalArgs: { apiKey, baseUrl: ts.url, model: "jev" },
  });
  console.log("typesafe noul result:", JSON.stringify(r));
  // Second extension process sharing this host's resource store would need a shared store;
  // here we reuse the same process to exercise vault.get + readResource callbacks.
  console.log("probe load:", (await p.call("load", { path: exts.probe })).type);
  console.log("probe result:", JSON.stringify(await p.call("model.execute", { method: "roundtrip", args: {} })));
  console.log("host resources:", JSON.stringify([...p.resources]));
  console.log("child RSS kB:", p.rss());
  await p.close();
}
// --- aws-sm vault: get / put / list ---
{
  const [cmd, args] = runnerCmd();
  const p = new ExtensionProcess(cmd, args, { env: baseEnv });
  console.log("load:", await p.call("load", { path: exts.aws }));
  const cfg = { name: "prod", config: { region: "us-east-1" } };
  console.log("get db/password ->", await p.call("vault.op", { ...cfg, op: "get", params: ["db/password"] }));
  await p.call("vault.op", { ...cfg, op: "put", params: ["db/password", "s3cret"] });
  console.log("after put ->", await p.call("vault.op", { ...cfg, op: "get", params: ["db/password"] }));
  console.log("list ->", await p.call("vault.op", { ...cfg, op: "list" }));
  try { await p.call("vault.op", { ...cfg, op: "get", params: ["missing"] }); } catch (e) { console.log("missing ->", e.message.split("\n")[0]); }
  console.log("child RSS kB:", p.rss());
  await p.close();
}
console.log("mock saw:", JSON.stringify(requests));
ts.srv.close(); sm.srv.close();
