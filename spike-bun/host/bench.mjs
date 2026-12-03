// Cold spawn -> first RPC (ping), and cold spawn -> load -> first method call, median of N.
import { ExtensionProcess } from "./rpc_host.mjs";
import { typesafeMock, awsSmMock } from "./mocks.mjs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const N = Number(process.argv[2] ?? 20);
const bun = `${root}/node_modules/.bin/bun`;
const ts = await typesafeMock(); const sm = await awsSmMock();
const env = { PATH: process.env.PATH, HOME: `${root}/fakehome`, AWS_ACCESS_KEY_ID: "AKIDSPIKE", AWS_SECRET_ACCESS_KEY: "x", AWS_REGION: "us-east-1",
  AWS_ENDPOINT_URL_SECRETS_MANAGER: sm.url, AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: `${root}/fakehome/nope`, AWS_SHARED_CREDENTIALS_FILE: `${root}/fakehome/nope` };
const runners = {
  "bun+shim (source .ts)": [bun, ["--preload", `${root}/shim/preload.ts`, `${root}/runner/runner.ts`], "src"],
  "bun runner.ts (bundle)": [bun, [`${root}/runner/runner.ts`], "dist"],
  "compiled runner (bundle)": [`${root}/dist/runner-linux-x64`, [], "dist"],
};
const paths = {
  src: { ts: `${root}/ext/orig/typesafe-ai/extensions/models/typesafe_ai.ts`, aws: `${root}/ext/orig/aws-sm/extensions/vaults/aws_sm.ts` },
  dist: { ts: `${root}/dist/typesafe_ai.js`, aws: `${root}/dist/aws_sm.js` },
};
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p90 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length * 0.9)]; };
const quiet = { onLog: () => {} };
for (const [label, [cmd, args, kind]] of Object.entries(runners)) {
  const ping = [], tsRun = [], awsRun = [], rssIdle = [], rssTs = [], rssAws = [];
  for (let i = 0; i < N; i++) {
    let t = performance.now(); let p = new ExtensionProcess(cmd, args, { env, ...quiet });
    await p.call("ping", {}); ping.push(performance.now() - t); rssIdle.push(p.rss()); await p.close();

    t = performance.now(); p = new ExtensionProcess(cmd, args, { env, ...quiet });
    await p.call("load", { path: paths[kind].ts });
    await p.call("model.execute", { method: "noul", args: { state: "s", instructions: "q" }, globalArgs: { apiKey: "k", baseUrl: ts.url } });
    tsRun.push(performance.now() - t); rssTs.push(p.rss()); await p.close();

    t = performance.now(); p = new ExtensionProcess(cmd, args, { env, ...quiet });
    await p.call("load", { path: paths[kind].aws });
    await p.call("vault.op", { name: "v", config: { region: "us-east-1" }, op: "get", params: ["db/password"] });
    awsRun.push(performance.now() - t); rssAws.push(p.rss()); await p.close();
  }
  // warm round trip on an already-running process
  const p = new ExtensionProcess(cmd, args, { env, ...quiet }); await p.call("ping", {});
  const warm = []; for (let i = 0; i < 200; i++) { const t = performance.now(); await p.call("ping", {}); warm.push(performance.now() - t); }
  await p.close();
  const f = (a) => `${med(a).toFixed(1)} ms (p90 ${p90(a).toFixed(1)})`;
  console.log(`\n== ${label}  (N=${N})`);
  console.log(`  spawn -> first ping RTT         : ${f(ping)}`);
  console.log(`  spawn -> load+typesafe noul     : ${f(tsRun)}`);
  console.log(`  spawn -> load+aws-sm get        : ${f(awsRun)}`);
  console.log(`  warm ping RTT (200)             : ${(med(warm) * 1000).toFixed(0)} us`);
  console.log(`  RSS idle/typesafe/aws (median)  : ${(med(rssIdle) / 1024).toFixed(1)} / ${(med(rssTs) / 1024).toFixed(1)} / ${(med(rssAws) / 1024).toFixed(1)} MiB`);
}
// Baseline: node process doing nothing (spawn->exit), for scale
ts.srv.close(); sm.srv.close();
