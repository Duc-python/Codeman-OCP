//! JSONL transcript scan: line-by-line serde_json, summary extraction for the
//! benchmark and full entries for `SubagentWatcher.getTranscript()`.

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, VecDeque};
use std::fs::File;
use std::io::{self, BufRead, BufReader};

pub fn scan(path: &str, limit: Option<usize>, want_entries: bool) -> io::Result<Value> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut buffer: Vec<u8> = Vec::with_capacity(64 * 1024);

    let mut bytes = 0u64;
    let mut lines = 0u64;
    let mut parsed = 0u64;
    let mut malformed = 0u64;
    let mut types: BTreeMap<String, u64> = BTreeMap::new();
    let mut roles: BTreeMap<String, u64> = BTreeMap::new();
    let mut tools: BTreeMap<String, u64> = BTreeMap::new();
    let mut first_timestamp: Option<String> = None;
    let mut last_timestamp: Option<String> = None;
    let keep = limit.filter(|value| *value > 0);
    let mut entries: VecDeque<Value> = VecDeque::new();

    loop {
        buffer.clear();
        let read = reader.read_until(b'\n', &mut buffer)?;
        if read == 0 {
            break;
        }
        bytes += read as u64;
        let line = String::from_utf8_lossy(&buffer);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        lines += 1;
        let value: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(_) => {
                malformed += 1;
                continue;
            }
        };
        parsed += 1;

        if let Some(kind) = value.get("type").and_then(Value::as_str) {
            *types.entry(kind.to_string()).or_insert(0) += 1;
        }
        if let Some(role) = value
            .get("message")
            .and_then(|message| message.get("role"))
            .and_then(Value::as_str)
        {
            *roles.entry(role.to_string()).or_insert(0) += 1;
        }
        if let Some(content) = value
            .get("message")
            .and_then(|message| message.get("content"))
            .and_then(Value::as_array)
        {
            for block in content {
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    if let Some(name) = block.get("name").and_then(Value::as_str) {
                        *tools.entry(name.to_string()).or_insert(0) += 1;
                    }
                }
            }
        }
        if let Some(timestamp) = value.get("timestamp").and_then(Value::as_str) {
            if first_timestamp.is_none() {
                first_timestamp = Some(timestamp.to_string());
            }
            last_timestamp = Some(timestamp.to_string());
        }

        if want_entries {
            if let Some(cap) = keep {
                if entries.len() == cap {
                    entries.pop_front();
                }
            }
            entries.push_back(value);
        }
    }

    let mut result = Map::new();
    result.insert("bytes".to_string(), json!(bytes));
    result.insert("lines".to_string(), json!(lines));
    result.insert("parsed".to_string(), json!(parsed));
    result.insert("malformed".to_string(), json!(malformed));
    result.insert("types".to_string(), json!(types));
    result.insert("roles".to_string(), json!(roles));
    result.insert("tools".to_string(), json!(tools));
    result.insert(
        "firstTimestamp".to_string(),
        first_timestamp.map(Value::String).unwrap_or(Value::Null),
    );
    result.insert(
        "lastTimestamp".to_string(),
        last_timestamp.map(Value::String).unwrap_or(Value::Null),
    );
    if want_entries {
        result.insert(
            "entries".to_string(),
            Value::Array(entries.into_iter().collect()),
        );
    }
    Ok(Value::Object(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn sample_file() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "codeman-rust-transcript-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            json!({"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"Read"}]}})
        )
        .unwrap();
        writeln!(file, "not json").unwrap();
        writeln!(
            file,
            "{}",
            json!({"type":"user","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"go"}})
        )
        .unwrap();
        path
    }

    #[test]
    fn summarizes_and_skips_malformed_lines() {
        let path = sample_file();
        let result = scan(path.to_str().unwrap(), None, false).unwrap();
        assert_eq!(result["parsed"], 2);
        assert_eq!(result["malformed"], 1);
        assert_eq!(result["tools"]["Read"], 1);
        assert_eq!(result["roles"]["assistant"], 1);
        assert_eq!(result["firstTimestamp"], "2026-01-01T00:00:00Z");
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn keeps_only_the_last_n_entries() {
        let path = sample_file();
        let result = scan(path.to_str().unwrap(), Some(1), true).unwrap();
        let entries = result["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["type"], "user");
        std::fs::remove_file(path).ok();
    }
}
