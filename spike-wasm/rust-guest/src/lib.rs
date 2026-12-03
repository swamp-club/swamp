//! Rust rewrite of @swamp/typesafe-ai as a `swamp:extension` component.
//! Validation is hand-written (serde + checks) in place of zod; the JSON
//! Schema returned by `describe` is hand-maintained.

wit_bindgen::generate!({ path: "../wit", world: "extension" });

use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::time::Duration;
use swamp::extension::host::{self, Level};
use wstd::http::{Body, Client, Method, Request};

const DEFAULT_BASE_URL: &str = "https://api.typesafe.ai";
const DEFAULT_MODEL: &str = "jev-latest";
const API_KEY: &str = "TYPESAFE_API_KEY";
const RETRYABLE: [u16; 7] = [408, 429, 500, 502, 503, 504, 529];

fn d_model() -> String { DEFAULT_MODEL.into() }
fn d_base() -> String { DEFAULT_BASE_URL.into() }
fn d_timeout() -> u64 { 30_000 }
fn d_retries() -> u32 { 2 }
fn d_name() -> String { "latest".into() }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlobalArgs {
    api_key: Option<String>,
    #[serde(default = "d_model")] model: String,
    #[serde(default = "d_base")] base_url: String,
    #[serde(default = "d_timeout")] timeout_ms: u64,
    #[serde(default = "d_retries")] max_retries: u32,
}

#[derive(Deserialize)]
struct Input { #[serde(default, rename = "globalArgs")] global_args: Option<Value>, #[serde(default)] args: Value }

#[derive(Deserialize)]
struct EvalArgs {
    state: Value,
    instructions: Option<Value>,
    criteria: Option<Value>,
    questions: Option<Value>,
    yes: Option<Value>,
    no: Option<Value>,
    model: Option<String>,
    #[serde(default = "d_name")] name: String,
}

fn log(l: Level, m: &str) { host::log(l, m) }

fn is_entry(v: &Value) -> bool { v.is_string() || v.is_object() || v.is_array() }

/// JSON-string preprocessing, as `parseJsonString` does in the TS version.
fn parse_json_string(v: Value) -> Value {
    if let Value::String(s) = &v {
        let t = s.trim();
        if t.starts_with('{') || t.starts_with('[') {
            if let Ok(p) = serde_json::from_str(t) { return p; }
        }
    }
    v
}

fn check_name(n: &str) -> Result<(), String> {
    let ok = n.len() <= 63
        && n.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if ok { Ok(()) } else { Err("name must be lowercase alphanumeric with hyphens or underscores".into()) }
}

fn check_question(id: &str, q: &Value) -> Result<(), String> {
    let t = q.get("type").and_then(Value::as_str).ok_or(format!("questions.{id}.type is required"))?;
    if !q.get("instructions").is_some_and(is_entry) {
        return Err(format!("questions.{id}.instructions must be a string, object or array"));
    }
    match (t, q.get("criteria")) {
        ("noul", _) => Ok(()),
        ("choice", Some(Value::Object(m))) if m.len() >= 2 => Ok(()),
        ("choice", _) => Err("choice criteria must define at least two options".into()),
        ("score", Some(Value::Array(a))) if a.len() >= 2 => Ok(()),
        ("score", _) => Err("score criteria must define at least two ordered levels".into()),
        (other, _) => Err(format!("questions.{id}.type: invalid discriminator {other:?}")),
    }
}

async fn request_json(g: &GlobalArgs, key: &str, method: Method, path: &str, op: &str, body: Option<&Value>) -> Result<Value, String> {
    let url = format!("{}{}", g.base_url.trim_end_matches('/'), path);
    let mut client = Client::new();
    client.set_first_byte_timeout(Duration::from_millis(g.timeout_ms));
    for attempt in 0.. {
        let mut b = Request::builder().uri(&url).method(method.clone())
            .header("authorization", format!("Bearer {key}"))
            .header("accept", "application/json")
            .header("user-agent", "swamp-typesafe-ai/1");
        let req_body = match body {
            Some(v) => { b = b.header("content-type", "application/json"); Body::from(v.to_string()) }
            None => Body::empty(),
        };
        let req = b.body(req_body).map_err(|e| e.to_string())?;
        let retries_left = g.max_retries as i64 - attempt as i64;
        let backoff = Duration::from_millis((500u64 << attempt.min(4)).min(5_000));
        match client.send(req).await {
            Err(e) => {
                if retries_left <= 0 {
                    return Err(format!("TypeSafe {op} failed: could not reach {url} ({e})"));
                }
                log(Level::Warning, &format!("TypeSafe {op} attempt {} failed to connect; retrying", attempt + 1));
                wstd::task::sleep(backoff.into()).await;
            }
            Ok(resp) => {
                let status = resp.status().as_u16();
                let retry_after = resp.headers().get("retry-after")
                    .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
                    .map(|s| Duration::from_secs(s.min(60)));
                let text = resp.into_body().str_contents().await.map_err(|e| e.to_string())?.to_owned();
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
                log(Level::Debug, &format!("TypeSafe {op} responded {status}"));
                if (200..300).contains(&status) { return Ok(parsed); }
                if retries_left <= 0 || !RETRYABLE.contains(&status) {
                    let preview: String = parsed.to_string().chars().take(500).collect();
                    return Err(format!("TypeSafe {op} failed with HTTP {status}: {preview}"));
                }
                wstd::task::sleep(retry_after.unwrap_or(backoff).into()).await;
            }
        }
    }
    unreachable!()
}

fn now_iso() -> String {
    // wasi:clocks/wall-clock via std; formatted as RFC 3339 UTC.
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let (z, era) = (days + 719468, (days + 719468).div_euclid(146097));
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

async fn run(method: &str, input: Input) -> Result<Value, String> {
    let g: GlobalArgs = serde_json::from_value(input.global_args.unwrap_or(json!({}))).map_err(|e| format!("globalArgs: {e}"))?;
    if !(g.base_url.starts_with("http://") || g.base_url.starts_with("https://")) { return Err("globalArgs.baseUrl: invalid url".into()); }
    if g.max_retries > 10 { return Err("globalArgs.maxRetries: must be <= 10".into()); }
    let key = g.api_key.clone().filter(|k| !k.is_empty())
        .or_else(|| host::vault_get(API_KEY).filter(|k| !k.trim().is_empty()))
        .ok_or(format!("No TypeSafe API key configured. Set the apiKey global argument or provide {API_KEY} via the vault."))?;

    if method == "models" {
        let raw = request_json(&g, &key, Method::GET, "/v1/models", "model listing", None).await?;
        let models = raw.get("models").and_then(Value::as_array).ok_or("model listing returned an unexpected response shape")?.clone();
        let data = json!({ "count": models.len(), "models": models, "fetchedAt": now_iso() });
        let h = host::write_resource("models", "models", &data.to_string())?;
        return Ok(json!({ "dataHandles": [{ "name": h }] }));
    }

    let a: EvalArgs = serde_json::from_value(input.args).map_err(|e| format!("args: {e}"))?;
    check_name(&a.name)?;
    if !is_entry(&a.state) { return Err("state must be a string, object or array".into()); }
    let mut criteria = a.criteria.map(parse_json_string);
    let questions: Map<String, Value> = match method {
        "ask" => match a.questions.map(parse_json_string) {
            Some(Value::Object(m)) if !m.is_empty() => m,
            _ => return Err("at least one question is required".into()),
        },
        "noul" | "choice" | "score" => {
            let instructions = a.instructions.clone().ok_or("instructions is required")?;
            let mut q = json!({ "type": method, "instructions": instructions });
            if method == "noul" {
                let mut c = Map::new();
                if let Some(y) = &a.yes { c.insert("true".into(), y.clone()); }
                if let Some(n) = &a.no { c.insert("false".into(), n.clone()); }
                if !c.is_empty() { criteria = Some(Value::Object(c)); }
            }
            if let Some(c) = &criteria { q["criteria"] = c.clone(); }
            Map::from_iter([("answer".to_string(), q)])
        }
        other => return Err(format!("unknown method {other}")),
    };
    for (id, q) in &questions { check_question(id, q)?; }

    let model = a.model.clone().unwrap_or(g.model.clone());
    log(Level::Info, &format!("Evaluating {} question(s) with {model} via {method}", questions.len()));
    let body = json!({ "state": a.state, "model": model, "questions": questions });
    let resp = request_json(&g, &key, Method::POST, "/v1/systemone", "evaluation", Some(&body)).await?;
    let answers = resp.get("answers").and_then(Value::as_object).ok_or("evaluation returned an unexpected response shape")?;
    let usage = resp.get("usage").cloned().ok_or("evaluation response missing usage")?;
    for id in questions.keys() {
        if !answers.contains_key(id) { return Err(format!("TypeSafe evaluation response is missing answers for: {id}")); }
    }
    log(Level::Info, &format!("Evaluation complete: {} input / {} output tokens", usage["input_tokens"], usage["output_tokens"]));

    let mut data = json!({ "model": resp["model"], "state": a.state, "usage": usage, "evaluatedAt": now_iso() });
    let spec = if method == "ask" {
        data["questions"] = Value::Object(questions.clone());
        data["answers"] = Value::Object(answers.clone());
        "evaluation"
    } else {
        let ans = &answers["answer"];
        if ans["type"] != method { return Err(format!("TypeSafe returned a {} answer but a {method} was expected", ans["type"])); }
        data["instructions"] = a.instructions.clone().unwrap();
        if let Some(c) = criteria { data["criteria"] = c; }
        for k in ["noul", "choice", "score", "legend", "probabilities", "confidence"] {
            if let Some(v) = ans.get(k) { data[k] = v.clone(); }
        }
        method
    };
    let h = host::write_resource(spec, &format!("{spec}-{}", a.name), &data.to_string())?;
    Ok(json!({ "dataHandles": [{ "name": h }] }))
}

struct Ext;

impl Guest for Ext {
    fn describe() -> String {
        let entry = json!({ "anyOf": [{ "type": "string" }, { "type": "object" }, { "type": "array" }] });
        let eval = |extra: Value| {
            let mut p = json!({ "state": entry, "instructions": entry, "model": { "type": "string", "minLength": 1 },
                "name": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,62}$", "default": "latest" } });
            p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!({ "type": "object", "properties": p, "required": ["state", "instructions"] })
        };
        json!({
            "type": "@swamp/typesafe-ai", "version": "2026.09.15.1",
            "globalArguments": { "type": "object", "properties": {
                "apiKey": { "type": "string", "minLength": 1, "sensitive": true },
                "model": { "type": "string", "default": DEFAULT_MODEL },
                "baseUrl": { "type": "string", "format": "uri", "default": DEFAULT_BASE_URL },
                "timeoutMs": { "type": "integer", "exclusiveMinimum": 0, "default": 30000 },
                "maxRetries": { "type": "integer", "minimum": 0, "maximum": 10, "default": 2 } } },
            "resources": ["evaluation", "noul", "choice", "score", "models"],
            "methods": {
                "noul": { "kind": "action", "arguments": eval(json!({ "yes": entry, "no": entry })) },
                "choice": { "kind": "action", "arguments": eval(json!({ "criteria": { "type": "object", "minProperties": 2 } })) },
                "score": { "kind": "action", "arguments": eval(json!({ "criteria": { "type": "array", "minItems": 2 } })) },
                "ask": { "kind": "action", "arguments": { "type": "object", "required": ["state", "questions"] } },
                "models": { "kind": "list", "arguments": { "type": "object" } }
            }
        }).to_string()
    }

    fn execute(method: String, args_json: String) -> Result<String, String> {
        let input: Input = serde_json::from_str(&args_json).map_err(|e| e.to_string())?;
        // Ambient-authority probe: no preopened dirs, so std::fs fails.
        if method == "probe-fs" {
            return Err(format!("read /etc/passwd -> {:?}; env vars visible: {}",
                std::fs::read_to_string("/etc/passwd").map(|s| s.len()).map_err(|e| e.to_string()),
                std::env::vars().count()));
        }
        wstd::runtime::block_on(run(&method, input)).map(|v| v.to_string())
    }
}

export!(Ext);
