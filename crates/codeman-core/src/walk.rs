//! Recursive file walk + query match, reproducing the Files panel search walk
//! in `src/web/routes/file-routes.ts` (BFS, per-directory share, 5,000-node and
//! 1,000-match caps, excluded/hidden folders, directories first).

use crate::matcher::{lower_string, FileQueryMatcher};
use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};
use icu_locale_core::Locale;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub const DEFAULT_MAX_DEPTH: usize = 5;
pub const DEFAULT_MAX_FILES: usize = 5_000;
pub const DEFAULT_MAX_MATCHES: usize = 1_000;
const MAX_WALK_ENTRIES_READ: usize = 250_000;

pub const DEFAULT_EXCLUDES: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    "__pycache__",
    ".cache",
    ".next",
    ".nuxt",
    "coverage",
    ".venv",
    "venv",
    ".tox",
    "target",
    "vendor",
];

#[derive(Debug, Clone)]
pub struct WalkRequest {
    pub root: String,
    pub display_root: Option<String>,
    pub query: String,
    pub max_depth: usize,
    pub max_files: usize,
    pub max_matches: usize,
    pub include_hidden: bool,
    pub exclude_dirs: Vec<String>,
    /// ICU locale for the per-folder name sort, matching the caller's
    /// `Intl.Collator().resolvedOptions().locale`. Defaults to en-US.
    pub locale: Option<String>,
    pub hash_only: bool,
    /// Warm-loop count for the benchmark only. One for the integration.
    pub repeat: usize,
}

#[derive(Debug, Clone, Serialize)]
struct MatchItem {
    name: String,
    path: String,
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    extension: Option<String>,
}

#[derive(Debug)]
struct Entry {
    name: String,
    path: PathBuf,
    is_dir: bool,
}

struct Cursor {
    dir_path: PathBuf,
    depth: usize,
    entries: Option<Vec<Entry>>,
    index: usize,
    more: bool,
    unanswered: bool,
}

pub fn search(request: &WalkRequest) -> Result<Value, String> {
    let matcher = FileQueryMatcher::compile(&request.query);
    let root = PathBuf::from(&request.root);
    let display_root = request
        .display_root
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| root.clone());
    let excludes: HashSet<String> = request.exclude_dirs.iter().cloned().collect();
    let locale: Locale = request
        .locale
        .as_deref()
        .unwrap_or("en-US")
        .parse()
        .map_err(|_| {
            format!(
                "invalid collation locale: {}",
                request.locale.as_deref().unwrap_or("en-US")
            )
        })?;
    let preferences = CollatorPreferences::from(&locale);
    let collator = Collator::try_new(preferences, CollatorOptions::default())
        .map_err(|error| format!("collator unavailable for {locale}: {error}"))?;

    let mut last = json!({
        "matches": [],
        "totalFiles": 0,
        "totalDirectories": 0,
        "entriesRead": 0,
        "truncated": false,
        "matchCount": 0,
        "hash": "0000000000000000"
    });
    for _ in 0..request.repeat.max(1) {
        last = search_once(
            &root,
            &display_root,
            matcher.as_ref(),
            &excludes,
            &collator,
            request,
        );
    }
    Ok(last)
}

fn search_once(
    root: &Path,
    display_root: &Path,
    matcher: Option<&FileQueryMatcher>,
    excludes: &HashSet<String>,
    collator: &CollatorBorrowed<'static>,
    request: &WalkRequest,
) -> Value {
    let mut matches: Vec<MatchItem> = Vec::new();
    let mut total_files = 0usize;
    let mut total_directories = 0usize;
    let mut entries_read = 0usize;
    let mut truncated = false;
    let mut unread = 0usize;

    // No matcher means "no search" in the JS caller; the integration never gets
    // here in that case. An empty match list mirrors that.
    let Some(matcher) = matcher else {
        return json!({
            "matches": [],
            "totalFiles": 0,
            "totalDirectories": 0,
            "entriesRead": 0,
            "truncated": false,
            "matchCount": 0,
            "hash": "0000000000000000"
        });
    };

    let mut queue: VecDeque<Cursor> = VecDeque::new();
    queue.push_back(Cursor {
        dir_path: root.to_path_buf(),
        depth: 1,
        entries: None,
        index: 0,
        more: false,
        unanswered: false,
    });

    while !queue.is_empty()
        && total_files + total_directories < request.max_files
        && matches.len() < request.max_matches
    {
        let directories_in_round = queue.len();
        let remaining = request
            .max_files
            .saturating_sub(total_files + total_directories);
        let share = std::cmp::max(1, remaining / directories_in_round.max(1));

        for _ in 0..directories_in_round {
            if total_files + total_directories >= request.max_files
                || matches.len() >= request.max_matches
            {
                break;
            }
            let Some(mut cursor) = queue.pop_front() else {
                break;
            };
            if cursor.depth > request.max_depth {
                truncated = true;
                continue;
            }
            if cursor.entries.is_none() {
                if entries_read >= MAX_WALK_ENTRIES_READ {
                    unread += 1;
                    continue;
                }
                let budget_left = request
                    .max_files
                    .saturating_sub(total_files + total_directories);
                entries_read += read_walk_folder(
                    &mut cursor,
                    budget_left,
                    request.include_hidden,
                    excludes,
                    collator,
                );
                if cursor.unanswered {
                    unread += 1;
                }
                if cursor.entries.is_none() {
                    continue;
                }
            }

            // Take the entries out while mutating the cursor, then put them back
            // so a partially-read folder can be queued for a later round.
            let entries = cursor.entries.take().expect("entries just checked");
            let end_index = walk_turn_end(&entries, cursor.index, share);
            while cursor.index < end_index
                && total_files + total_directories < request.max_files
                && matches.len() < request.max_matches
            {
                let entry = &entries[cursor.index];
                cursor.index += 1;
                let listed_path = relative_string(root, &entry.path);
                let display_path = relative_string(display_root, &entry.path);
                if entry.is_dir {
                    total_directories += 1;
                    if matcher.is_match(&entry.name, &listed_path) {
                        matches.push(MatchItem {
                            name: entry.name.clone(),
                            path: display_path,
                            kind: "directory",
                            size: None,
                            extension: None,
                        });
                    }
                    queue.push_back(Cursor {
                        dir_path: entry.path.clone(),
                        depth: cursor.depth + 1,
                        entries: None,
                        index: 0,
                        more: false,
                        unanswered: false,
                    });
                } else {
                    total_files += 1;
                    if matcher.is_match(&entry.name, &listed_path) {
                        let size = fs::metadata(&entry.path).ok().map(|meta| meta.len());
                        let extension = entry
                            .name
                            .rsplit_once('.')
                            .map(|(_, suffix)| lower_string(suffix));
                        matches.push(MatchItem {
                            name: entry.name.clone(),
                            path: display_path,
                            kind: "file",
                            size,
                            extension,
                        });
                    }
                }
            }
            let unfinished = cursor.index < entries.len() || cursor.more;
            cursor.entries = Some(entries);
            if unfinished {
                queue.push_back(cursor);
            }
        }
    }
    if !queue.is_empty() || unread > 0 {
        truncated = true;
    }

    let hash = render_hash(&matches);
    if request.hash_only {
        json!({
            "matches": [],
            "totalFiles": total_files,
            "totalDirectories": total_directories,
            "entriesRead": entries_read,
            "truncated": truncated,
            "matchCount": matches.len(),
            "hash": hash
        })
    } else {
        json!({
            "matches": matches,
            "totalFiles": total_files,
            "totalDirectories": total_directories,
            "entriesRead": entries_read,
            "truncated": truncated,
            "matchCount": matches.len(),
            "hash": hash
        })
    }
}

fn read_walk_folder(
    cursor: &mut Cursor,
    budget_left: usize,
    include_hidden: bool,
    excludes: &HashSet<String>,
    collator: &CollatorBorrowed<'static>,
) -> usize {
    // The JS walk probes folders below the root before reading them, so an
    // unresponsive mount is reported instead of silently treated as empty.
    if cursor.depth > 1 {
        match fs::metadata(&cursor.dir_path) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return 0,
            // ENOENT/ENOTDIR mean "absent" in the TS probe; every other error
            // means "unknown" and must keep the folder on the unfinished list.
            Err(error)
                if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
            {
                return 0;
            }
            Err(_) => {
                cursor.unanswered = true;
                return 0;
            }
        }
    }

    let read = match fs::read_dir(&cursor.dir_path) {
        Ok(read) => read,
        Err(_) => return 0,
    };
    let mut raw_count = 0usize;
    let mut listed: Vec<Entry> = Vec::new();
    for item in read {
        raw_count += 1;
        let Ok(item) = item else { continue };
        let name = item.file_name().to_string_lossy().into_owned();
        let is_dir = item.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        if is_dir && excludes.contains(&name) {
            continue;
        }
        listed.push(Entry {
            name,
            path: item.path(),
            is_dir,
        });
    }
    // Directories first, then the same ICU collation Node's `localeCompare`
    // uses. `sort_by` is stable, so names that collate equal keep the
    // filesystem's readdir order, exactly as the JS stable sort does.
    listed.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| collator.compare(&a.name, &b.name))
    });
    cursor.more = listed.len() > budget_left;
    if cursor.more {
        listed.truncate(budget_left);
    }
    cursor.entries = Some(listed);
    raw_count
}

/// How many entries of a folder this turn may consume. Mirrors
/// `walkTurnEnd()`: subfolders found here keep a share for a later round.
fn walk_turn_end(entries: &[Entry], start: usize, share: usize) -> usize {
    let end = std::cmp::min(start.saturating_add(share), entries.len());
    let mut first_file = start;
    while first_file < end && entries[first_file].is_dir {
        first_file += 1;
    }
    first_file + (end - first_file) / (first_file - start + 1)
}

fn relative_string(root: &Path, full: &Path) -> String {
    match full.strip_prefix(root) {
        Ok(rest) => rest.to_string_lossy().into_owned(),
        Err(_) => full.to_string_lossy().into_owned(),
    }
}

fn render_hash(matches: &[MatchItem]) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    for item in matches {
        for byte in item.path.as_bytes() {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= 0;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "codeman-rust-walk-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_file(path: &Path) {
        let mut file = fs::File::create(path).unwrap();
        file.write_all(b"x").unwrap();
    }

    #[test]
    fn finds_nested_matches_and_skips_excluded_dirs() {
        let root = temp_dir("basic");
        fs::create_dir_all(root.join("src/deep/nested")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        write_file(&root.join("README.md"));
        write_file(&root.join("src/widget.ts"));
        write_file(&root.join("src/deep/nested/widget-test.ts"));
        write_file(&root.join("node_modules/pkg/widget.ts"));

        let result = search(&WalkRequest {
            root: root.to_string_lossy().into_owned(),
            display_root: None,
            query: "widget".to_string(),
            max_depth: DEFAULT_MAX_DEPTH,
            max_files: DEFAULT_MAX_FILES,
            max_matches: DEFAULT_MAX_MATCHES,
            include_hidden: false,
            exclude_dirs: DEFAULT_EXCLUDES.iter().map(|s| s.to_string()).collect(),
            locale: None,
            hash_only: false,
            repeat: 1,
        })
        .unwrap();

        let paths: Vec<String> = result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["path"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(paths.len(), 2);
        assert!(paths.iter().any(|path| path.ends_with("src/widget.ts")));
        assert!(paths
            .iter()
            .any(|path| path.ends_with("src/deep/nested/widget-test.ts")));
        assert!(!paths.iter().any(|path| path.contains("node_modules")));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn sorts_folders_first_then_with_locale_collation() {
        let root = temp_dir("collate");
        fs::create_dir_all(root.join("zdir")).unwrap();
        for name in ["B.txt", "a.txt", "A.txt"] {
            write_file(&root.join(name));
        }
        let result = search(&WalkRequest {
            root: root.to_string_lossy().into_owned(),
            display_root: None,
            query: "*".to_string(),
            max_depth: DEFAULT_MAX_DEPTH,
            max_files: DEFAULT_MAX_FILES,
            max_matches: DEFAULT_MAX_MATCHES,
            include_hidden: false,
            exclude_dirs: vec![],
            locale: None,
            hash_only: false,
            repeat: 1,
        })
        .unwrap();
        let names: Vec<&str> = result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["name"].as_str().unwrap())
            .collect();
        // Byte order would put "B.txt" before "a.txt" and "A.txt" before
        // "a.txt"; localeCompare puts the folder first, then a, A, B.
        assert_eq!(names, ["zdir", "a.txt", "A.txt", "B.txt"]);
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn stops_at_match_limit_and_reports_truncated() {
        let root = temp_dir("many");
        for index in 0..1100 {
            write_file(&root.join(format!("hit-{index}.txt")));
        }
        let result = search(&WalkRequest {
            root: root.to_string_lossy().into_owned(),
            display_root: None,
            query: "hit-".to_string(),
            max_depth: DEFAULT_MAX_DEPTH,
            max_files: DEFAULT_MAX_FILES,
            max_matches: 1000,
            include_hidden: false,
            exclude_dirs: vec![],
            locale: None,
            hash_only: false,
            repeat: 1,
        })
        .unwrap();
        assert_eq!(result["matchCount"], 1000);
        assert_eq!(result["truncated"], true);
        fs::remove_dir_all(root).ok();
    }
}
