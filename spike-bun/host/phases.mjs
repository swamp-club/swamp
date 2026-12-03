import { ExtensionProcess } from "./rpc_host.mjs";
import { awsSmMock, typesafeMock } from "./mocks.mjs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const sm = await awsSmMock(); const ts = await typesafeMock();
const env = { PATH: process.env.PATH, HOME: `${root}/fakehome`, AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "x", AWS_REGION: "us-east-1", AWS_ENDPOINT_URL_SECRETS_MANAGER: sm.url, AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/nonexistent", AWS_SHARED_CREDENTIALS_FILE: "/nonexistent" };
const rows = { ts: [], aws: [] };
for (let i = 0; i < 20; i++) for (const k of ["ts", "aws"]) {
  const p = new ExtensionProcess(`${root}/dist/runner-linux-x64`, [], { env, onLog: () => {} });
  let t = performance.now(); await p.call("ping", {}); const spawn = performance.now() - t;
  t = performance.now(); const l = await p.call("load", { path: `${root}/dist/${k === "ts" ? "typesafe_ai" : "aws_sm"}.js` }); const load = performance.now() - t;
  t = performance.now();
  if (k === "ts") await p.call("model.execute", { method: "noul", args: { state: "s", instructions: "q" }, globalArgs: { apiKey: "k", baseUrl: ts.url } });
  else await p.call("vault.op", { name: "v", config: { region: "us-east-1" }, op: "get", params: ["db/password"] });
  const first = performance.now() - t;
  t = performance.now();
  if (k === "ts") await p.call("model.execute", { method: "noul", args: { state: "s", instructions: "q" }, globalArgs: { apiKey: "k", baseUrl: ts.url } });
  else await p.call("vault.op", { name: "v", config: { region: "us-east-1" }, op: "get", params: ["db/password"] });
  const second = performance.now() - t;
  rows[k].push({ spawn, load, importMs: l.importMs, first, second }); await p.close();
}
const med = (a) => a.sort((x, y) => x - y)[10].toFixed(1);
for (const k of ["ts", "aws"]) console.log(k, Object.fromEntries(["spawn", "load", "importMs", "first", "second"].map((f) => [f, med(rows[k].map((r) => r[f]))])));
sm.srv.close(); ts.srv.close();
