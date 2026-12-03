# swamp off-Deno spikes (2026-10-17)

Throwaway spikes behind the doc "Moving swamp off Deno":
https://claude.ai/code/artifact/3e20470a-30d1-401e-824b-2281d4c2e2f9

Dependencies, build outputs and toolchains are not included; reinstall to run.

## spike-bun: extensions as Bun child processes over JSON-RPC
- shim/deno_shim.ts      61-line `Deno` global so unchanged extension source runs
- shim/npm_specifier.ts  Bun resolver plugin for `npm:pkg@ver` (namespace "npm")
- runner/runner.ts       child-side runner; host/rpc_host.mjs host side (NDJSON JSON-RPC 2.0)
- host/e2e.mjs           modes: shim | codemod | bundle | compiled; SANDBOX=net|nonet (bubblewrap)
- host/bench.mjs, host/phases.mjs  latency/RSS measurements; host/mocks.mjs local mocks
- build.ts (Bun.build), codemod.sh (9-line codemod)
- ext/orig, ext/codemod  copies of typesafe-ai and vault/aws-sm
Setup: `npm i bun`, then `bun add zod@4.3.6 @aws-sdk/client-secrets-manager @aws-sdk/credential-providers @opentelemetry/api`
Run: `node host/e2e.mjs shim`; `CHILD_CWD=/ node host/bench.mjs 20`

## spike-wasm: extensions as WASM components on wasmtime
- wit/world.wit          swamp:extension@0.1.0 (host: log, write-resource, vault-get; exports describe, execute)
- host/src/main.rs       wasmtime 49 host: no preopens/env, wasi:http allow-list hook, --vault, --cwasm, --bench
                         NOTE: denials resolve one tick late (StarlingMonkey traps on first-poll errors)
- rust-guest/src/lib.rs  Rust guest (wit-bindgen 0.63, wstd 0.6.8, wasm32-wasip2)
- ts/build.mjs           componentize-js 0.23 build (works around preopen bug via _setPreopens)
- ts/src/guest.ts        adapter mapping `model` onto the WIT exports; ts/src/aws.js AWS SDK probe (browser bundle)
- mock/server.mjs        local mocks
Run: `node mock/server.mjs 8787`; `bin/host ts/dist/typesafe_ai.wasm noul mock/noul.json --allow 127.0.0.1:8787 --vault TYPESAFE_API_KEY=x --cwasm ts/dist/typesafe_ai.cwasm --bench 20`
