//! Spike host for `swamp:extension` components.
//!
//! Capabilities granted to the guest: stderr only, no preopened dirs, no env,
//! no sockets; wasi:http outbound only to `--allow host:port` authorities;
//! `host` imports for log / write-resource / vault-get.
//!
//! usage: host <component.wasm> <describe|method> [args.json]
//!        [--allow host:port]... [--vault K=V]... [--bench N] [--cwasm path]
//!        [--preopen dir]  (opt-in fs, to contrast with the default denial)

use anyhow::{Context, Result};
use std::collections::HashMap;
use std::time::Instant;
use wasmtime::component::{Component, HasSelf, Linker, ResourceTable};
use wasmtime::{Config, Engine, Store};
use wasmtime_wasi::{FsPerms, WasiCtx, WasiCtxView, WasiView};
use wasmtime_wasi_http::{WasiBody, WasiHttpCtx, WasiHttpCtxView, WasiHttpHooks, WasiHttpView};

wasmtime::component::bindgen!({
    path: "../wit",
    world: "extension",
    exports: { default: async },
});

use swamp::extension::host::{Host, Level};

struct AllowList(Vec<String>);

impl WasiHttpHooks for AllowList {
    fn send_request(
        &mut self,
        request: http::Request<WasiBody>,
        options: Option<wasmtime_wasi_http::RequestOptions>,
        fut: Box<dyn Future<Output = Result<(), wasmtime_wasi_http::Error>> + Send>,
    ) -> Box<
        dyn Future<
                Output = Result<
                    (
                        http::Response<WasiBody>,
                        Box<dyn Future<Output = Result<(), wasmtime_wasi_http::Error>> + Send>,
                    ),
                    wasmtime_wasi_http::Error,
                >,
            > + Send,
    > {
        _ = fut;
        let authority = request.uri().authority().map(|a| a.to_string()).unwrap_or_default();
        let allowed = self.0.iter().any(|a| *a == authority);
        Box::new(async move {
            use http_body_util::BodyExt;
            if !allowed {
                eprintln!("[host] DENIED outbound HTTP to {authority}");
                // StarlingMonkey 0.23 traps if the future-incoming-response is already an error
                // when first polled; resolving it a tick later yields a normal fetch TypeError.
                if std::env::var("DENY_NO_YIELD").is_err() { tokio::time::sleep(std::time::Duration::from_millis(1)).await; }
                // Either variant works once delayed (see above); DestinationIpProhibited is the
                // default, DENY_AS_HTTP_DENIED=1 selects the spec-named HTTP-request-denied.
                return Err(if std::env::var("DENY_AS_HTTP_DENIED").is_ok() { wasmtime_wasi_http::Error::HttpRequestDenied } else { wasmtime_wasi_http::Error::DestinationIpProhibited });
            }
            let (res, io) = wasmtime_wasi_http::default_send_request(request, options).await?;
            Ok((
                res.map(BodyExt::boxed_unsync),
                Box::new(io) as Box<dyn Future<Output = _> + Send>,
            ))
        })
    }
}

struct State {
    wasi: WasiCtx,
    http: WasiHttpCtx,
    hooks: AllowList,
    table: ResourceTable,
    vault: HashMap<String, String>,
    resources: Vec<(String, String, String)>,
    quiet: bool,
}

impl WasiView for State {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
    }
}
impl WasiHttpView for State {
    fn http(&mut self) -> WasiHttpCtxView<'_> {
        WasiHttpCtxView { ctx: &mut self.http, table: &mut self.table, hooks: &mut self.hooks }
    }
}
impl Host for State {
    fn log(&mut self, level: Level, msg: String) {
        if !self.quiet {
            eprintln!("[guest {level:?}] {msg}");
        }
    }
    fn write_resource(&mut self, spec: String, name: String, json: String) -> Result<String, String> {
        serde_json::from_str::<serde_json::Value>(&json).map_err(|e| format!("invalid json: {e}"))?;
        self.resources.push((spec, name.clone(), json));
        Ok(name)
    }
    fn vault_get(&mut self, key: String) -> Option<String> {
        self.vault.get(&key).cloned()
    }
}

struct Opts {
    allow: Vec<String>,
    vault: HashMap<String, String>,
    preopen: Option<String>,
}

fn new_store(engine: &Engine, o: &Opts, quiet: bool) -> Result<Store<State>> {
    let mut b = WasiCtx::builder();
    b.inherit_stderr(); // no stdin/stdout, env, args, network, or dirs by default
    if let Some(dir) = &o.preopen {
        b.preopened_dir(dir, "/data", FsPerms::ReadWrite)?;
    }
    Ok(Store::new(
        engine,
        State {
            wasi: b.build(),
            http: WasiHttpCtx::new(),
            hooks: AllowList(o.allow.clone()),
            table: ResourceTable::new(),
            vault: o.vault.clone(),
            resources: vec![],
            quiet,
        },
    ))
}

async fn call(
    engine: &Engine,
    linker: &Linker<State>,
    comp: &Component,
    o: &Opts,
    method: &str,
    args: &str,
    quiet: bool,
) -> Result<(Result<String, String>, Vec<(String, String, String)>)> {
    let mut store = new_store(engine, o, quiet)?;
    let ext = Extension::instantiate_async(&mut store, comp, linker).await?;
    let r = if method == "describe" {
        Ok(ext.call_describe(&mut store).await?)
    } else {
        ext.call_execute(&mut store, method, args).await?
    };
    Ok((r, std::mem::take(&mut store.data_mut().resources)))
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn rss_kb(field: &str) -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .unwrap_or_default()
        .lines()
        .find(|l| l.starts_with(field))
        .and_then(|l| l.split_whitespace().nth(1)?.parse().ok())
        .unwrap_or(0)
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    let mut o = Opts { allow: vec![], vault: HashMap::new(), preopen: None };
    let mut bench = 0usize;
    let mut cwasm: Option<String> = None;
    let mut pos = vec![];
    while !argv.is_empty() {
        let a = argv.remove(0);
        match a.as_str() {
            "--allow" => o.allow.push(argv.remove(0)),
            "--vault" => {
                let kv = argv.remove(0);
                let (k, v) = kv.split_once('=').context("--vault K=V")?;
                o.vault.insert(k.into(), v.into());
            }
            "--bench" => bench = argv.remove(0).parse()?,
            "--cwasm" => cwasm = Some(argv.remove(0)),
            "--preopen" => o.preopen = Some(argv.remove(0)),
            _ => pos.push(a),
        }
    }
    let wasm = &pos[0];
    let method = pos.get(1).map(String::as_str).unwrap_or("describe");
    let args = match pos.get(2) {
        Some(p) => std::fs::read_to_string(p)?,
        None => "{}".into(),
    };

    let mut cfg = Config::new();
    cfg.async_support(true);
    let engine = Engine::new(&cfg)?;

    let t = Instant::now();
    let comp = match &cwasm {
        Some(p) if std::path::Path::new(p).exists() => unsafe { Component::deserialize_file(&engine, p)? },
        _ => {
            let c = Component::from_file(&engine, wasm)?;
            if let Some(p) = &cwasm {
                std::fs::write(p, c.serialize()?)?;
            }
            c
        }
    };
    let load_ms = t.elapsed().as_secs_f64() * 1e3;
    eprintln!("[host] component load ({}): {load_ms:.1} ms", if cwasm.is_some() { "cwasm cache" } else { "JIT compile" });

    let mut linker: Linker<State> = Linker::new(&engine);
    wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
    wasmtime_wasi_http::p2::add_only_http_to_linker_async(&mut linker)?;
    Extension::add_to_linker::<_, HasSelf<_>>(&mut linker, |s| s)?;

    let t = Instant::now();
    let (r, res) = call(&engine, &linker, &comp, &o, method, &args, false).await?;
    eprintln!("[host] first instantiate+call: {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
    match &r {
        Ok(s) => println!("OK {s}"),
        Err(e) => println!("ERR {e}"),
    }
    for (spec, name, json) in &res {
        println!("RESOURCE {spec}/{name}: {json}");
    }

    if bench > 0 {
        let mut times = vec![];
        for _ in 0..bench {
            let t = Instant::now();
            let _ = call(&engine, &linker, &comp, &o, method, &args, true).await?;
            times.push(t.elapsed().as_secs_f64() * 1e3);
        }
        eprintln!(
            "[host] bench n={bench} fresh-store instantiate+call median {:.2} ms (min {:.2}, max {:.2})",
            median(times.clone()),
            times.iter().cloned().fold(f64::MAX, f64::min),
            times.iter().cloned().fold(0.0, f64::max)
        );
    }
    eprintln!("[host] RSS now {} KB, peak {} KB", rss_kb("VmRSS:"), rss_kb("VmHWM:"));
    Ok(())
}
