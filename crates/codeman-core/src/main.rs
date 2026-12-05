//! Codeman Rust core POC sidecar.
//!
//! Batch operations are dispatched as one NDJSON request/response over stdio
//! (`codeman-core job`) or as CLI flags for the benchmark harness. The sidecar
//! exists behind `CODEMAN_RUST_CORE=1`; any failure makes the caller fall back
//! to the existing JavaScript path.

mod ansi;
mod matcher;
mod transcript;
mod walk;

use serde_json::{json, Value};
use std::io::Read;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("job") {
        std::process::exit(run_job());
    }
    match run_cli(&args) {
        Ok(value) => {
            println!("{}", value);
        }
        Err(error) => {
            eprintln!("codeman-core: {error}");
            std::process::exit(2);
        }
    }
}

/// One request in, one response out. A malformed request is an `ok:false`
/// response rather than a crash, so a caller can fall back quietly.
fn run_job() -> i32 {
    let mut input = String::new();
    if let Err(error) = std::io::stdin().read_to_string(&mut input) {
        print_response(&json!({"ok": false, "error": format!("read stdin: {error}")}));
        return 0;
    }
    let request: Value = match serde_json::from_str(input.trim()) {
        Ok(value) => value,
        Err(error) => {
            print_response(&json!({"ok": false, "error": format!("parse request: {error}")}));
            return 0;
        }
    };
    match dispatch(&request) {
        Ok(result) => {
            let mut response = result.as_object().cloned().unwrap_or_default();
            response.insert("ok".to_string(), Value::Bool(true));
            print_response(&Value::Object(response));
        }
        Err(error) => print_response(&json!({"ok": false, "error": error})),
    }
    0
}

fn print_response(value: &Value) {
    println!("{value}");
}

fn run_cli(args: &[String]) -> Result<Value, String> {
    let command = args.first().map(String::as_str).unwrap_or("");
    let repeat = flag_usize(args, "--repeat").unwrap_or(1).max(1);
    let started = std::time::Instant::now();
    let mut result = match command {
        "scan-transcript" => {
            let path = flag(args, "--file").ok_or("scan-transcript requires --file")?;
            let limit = flag_usize(args, "--limit");
            let entries = flag(args, "--mode").as_deref() == Some("entries");
            let mut result = Value::Null;
            for _ in 0..repeat.max(1) {
                result = transcript::scan(&path, limit, entries)
                    .map_err(|error| format!("scan transcript: {error}"))?;
            }
            result
        }
        "walk" => {
            let root = flag(args, "--root").ok_or("walk requires --root")?;
            let query = flag(args, "--query").unwrap_or_default();
            let mut exclude_dirs = walk::DEFAULT_EXCLUDES
                .iter()
                .map(|name| (*name).to_string())
                .collect::<Vec<_>>();
            if let Some(extra) = flag(args, "--exclude") {
                exclude_dirs.extend(
                    extra
                        .split(',')
                        .filter(|part| !part.is_empty())
                        .map(str::to_string),
                );
            }
            let request = walk::WalkRequest {
                root,
                display_root: flag(args, "--display-root"),
                query,
                max_depth: flag_usize(args, "--max-depth").unwrap_or(walk::DEFAULT_MAX_DEPTH),
                max_files: flag_usize(args, "--max-files").unwrap_or(walk::DEFAULT_MAX_FILES),
                max_matches: flag_usize(args, "--max-matches").unwrap_or(walk::DEFAULT_MAX_MATCHES),
                include_hidden: has_flag(args, "--include-hidden"),
                exclude_dirs,
                locale: flag(args, "--locale"),
                hash_only: has_flag(args, "--hash-only"),
                repeat,
            };
            walk::search(&request).map_err(|error| format!("walk: {error}"))?
        }
        "ansi" => {
            let path = flag(args, "--file").ok_or("ansi requires --file")?;
            let tail_lines = flag_usize(args, "--tail-lines").unwrap_or(20).clamp(1, 24);
            ansi::analyze(&path, tail_lines, repeat).map_err(|error| format!("ansi: {error}"))?
        }
        "ping" => json!({"name": "codeman-core", "version": env!("CARGO_PKG_VERSION")}),
        _ => return Err(format!("unknown command: {command}")),
    };
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    if let Some(object) = result.as_object_mut() {
        object.insert("elapsed_ms".to_string(), json!(elapsed_ms));
        object.insert("iterations".to_string(), json!(repeat));
        object.insert("max_rss_kb".to_string(), json!(max_rss_kb()));
    }
    Ok(result)
}

fn dispatch(request: &Value) -> Result<Value, String> {
    let op = str_field(request, "op")?;
    match op {
        "scan_transcript" => {
            let path = str_field(request, "path")?;
            let limit = usize_field(request, "limit");
            let entries = str_field_opt(request, "mode").as_deref() == Some("entries");
            transcript::scan(path, limit, entries)
                .map_err(|error| format!("scan transcript: {error}"))
        }
        "file_search" => {
            let root = str_field(request, "root")?.to_string();
            let query = str_field_opt(request, "query").unwrap_or_default();
            // The caller sends the authoritative set: the route's excludes are
            // the contract. Only a request without the field falls back to the
            // built-in defaults.
            let exclude_dirs = match request.get("exclude_dirs") {
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                _ => walk::DEFAULT_EXCLUDES
                    .iter()
                    .map(|name| (*name).to_string())
                    .collect(),
            };
            walk::search(&walk::WalkRequest {
                root,
                display_root: str_field_opt(request, "display_root"),
                query,
                max_depth: usize_field(request, "max_depth").unwrap_or(walk::DEFAULT_MAX_DEPTH),
                max_files: usize_field(request, "max_files").unwrap_or(walk::DEFAULT_MAX_FILES),
                max_matches: usize_field(request, "max_matches")
                    .unwrap_or(walk::DEFAULT_MAX_MATCHES),
                include_hidden: request
                    .get("include_hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                exclude_dirs,
                locale: str_field_opt(request, "locale"),
                hash_only: request
                    .get("hash_only")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                repeat: 1,
            })
            .map_err(|error| format!("walk: {error}"))
        }
        "ansi" => {
            let path = str_field(request, "path")?;
            let tail_lines = usize_field(request, "tail_lines")
                .unwrap_or(20)
                .clamp(1, 24);
            let repeat = usize_field(request, "repeat").unwrap_or(1).max(1);
            ansi::analyze(path, tail_lines, repeat).map_err(|error| format!("ansi: {error}"))
        }
        "ping" => Ok(json!({"name": "codeman-core", "version": env!("CARGO_PKG_VERSION")})),
        other => Err(format!("unknown op: {other}")),
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == name)
        .and_then(|index| args.get(index + 1))
        .filter(|value| !value.starts_with("--"))
        .cloned()
}

fn flag_usize(args: &[String], name: &str) -> Option<usize> {
    flag(args, name).and_then(|value| value.parse().ok())
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field: {key}"))
}

fn str_field_opt(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn usize_field(value: &Value, key: &str) -> Option<usize> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .map(|number| number as usize)
}

#[cfg(target_os = "linux")]
fn max_rss_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find(|line| line.starts_with("VmHWM:"))
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|value| value.parse().ok())
        })
        .unwrap_or(0)
}

#[cfg(not(target_os = "linux"))]
fn max_rss_kb() -> u64 {
    0
}
