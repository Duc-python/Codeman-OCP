//! ANSI strip + pane analysis. Patterns mirror `src/utils/regex-patterns.ts`
//! and `src/config/cli-registry/stock.ts`; the blocked pattern drops its
//! lookahead because the `regex` crate is linear-time and lookaround-free.

use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::io;

const ANSI_PATTERN: &str = r"\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[=>])";
const WORKING_PATTERN: &str = r"…\s*\((?:\d+h\s+)?(?:\d+m\s+)?\d+s\b|esc to interrupt";
// Codex's stock `blockedLine`, with `(?=[a-z←])` rewritten as a consumed
// `[a-z←]` for the Rust regex engine.
const BLOCKED_PATTERN: &str = r"(?:^|\n) {0,4}› \d\. [\s\S]*\n {2}(?:Press enter to confirm|tab (?:to add|or esc to clear) notes|enter continue)(?:[^\n]|\n {2}[a-z←]){0,120}(?:cancel|interrupt|quit|back|answer|all)$";

pub fn analyze(path: &str, tail_lines: usize, repeat: usize) -> io::Result<Value> {
    let bytes = fs::read(path)?;
    let text = String::from_utf8_lossy(&bytes);
    let strip = Regex::new(ANSI_PATTERN).expect("ANSI pattern compiles");
    let working = Regex::new(WORKING_PATTERN).expect("working pattern compiles");
    let blocked = Regex::new(BLOCKED_PATTERN).expect("blocked pattern compiles");

    let mut stripped_bytes = 0usize;
    let mut working_hits = 0usize;
    let mut blocked_hit = false;
    let mut trust_hit = false;

    for _ in 0..repeat.max(1) {
        let stripped = strip.replace_all(&text, "").into_owned();
        stripped_bytes = stripped.len();
        working_hits = working.find_iter(&stripped).count();

        let rows: Vec<&str> = stripped
            .split('\n')
            .map(|row| row.trim_end())
            .filter(|row| !row.is_empty())
            .collect();
        let tail = rows
            .iter()
            .rev()
            .take(tail_lines)
            .rev()
            .copied()
            .collect::<Vec<&str>>()
            .join("\n");
        blocked_hit = blocked.is_match(&tail);

        let lower = stripped.to_lowercase();
        trust_hit = lower.contains("trustthisfolder")
            || lower.contains("trustthefiles")
            || lower.contains("do you trust the files in this folder");
    }

    Ok(json!({
        "bytes": bytes.len(),
        "strippedBytes": stripped_bytes,
        "workingHits": working_hits,
        "blocked": blocked_hit,
        "trust": trust_hit,
        "tailLines": tail_lines
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn sample_file() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "codeman-rust-ansi-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut file = fs::File::create(&path).unwrap();
        write!(
            file,
            "\x1b[31m✻ Working… (12s · esc to interrupt)\x1b[0m\n\x1b[32mplain\x1b[0m\n"
        )
        .unwrap();
        path
    }

    #[test]
    fn strips_ansi_and_finds_working_line() {
        let path = sample_file();
        let result = analyze(path.to_str().unwrap(), 20, 1).unwrap();
        assert_eq!(result["workingHits"], 2);
        assert_eq!(result["blocked"], false);
        assert!(result["strippedBytes"].as_u64().unwrap() < result["bytes"].as_u64().unwrap());
        fs::remove_file(path).ok();
    }
}
